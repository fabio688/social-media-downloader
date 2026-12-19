// Finds the moments where nobody says a meaningful word: noises, breaths, laughter, music,
// mumbling. Works on a word-timed transcript plus the loudness of each frame.
// Pure code, no DOM: runs in the browser and under node --test.
import { normalizeToken, unreliableRanges } from '../shared/transcript.js';
import { isFillerWord, isFunctionWord } from './fillers.js';

// Whisper stretches a word over the noise that follows it. Nobody takes longer than this to say
// a word, so what comes after is not part of it. Generous: long words are rarely cut short.
const MAX_WORD_BASE_S = 0.3;
const MAX_WORD_PER_LETTER_S = 0.08;
// Word timings are off by about a tenth of a second, so cuts in loud parts keep this distance
// from words even when the chosen margin is smaller, and shorter gaps are not trusted.
const MIN_WORD_MARGIN_S = 0.12;
const MIN_BLIND_MARGIN_S = 0.25;
const MIN_GAP_S = 0.4;
// A gap with less sound than this is a silence: the pause detection already deals with it.
const MIN_SOUND_S = 0.15;
const MIN_CUT_SECONDS = 0.05;
// The model can place a word up to half a second away from where it is heard. Sound that touches
// a word and stops within this time is the word itself; if it goes on for longer, it is noise.
const MAX_WORD_OVERHANG_S = 0.5;
// The voice drops for an instant between syllables: only a longer dip ends the sound.
const MIN_DIP_S = 0.05;
// Sentences Whisper makes up when it hears noise or music (it learned them from subtitles).
const INVENTED_SENTENCES = [
  /sottotitoli (?:creati|a cura|e revisione)/, /amara\s?org/, /qtss/, /^(?:grazie(?: a tutti| mille)?(?: per (?:la visione|aver guardato[\p{L} ]*))? ?)+$/u,
  /^iscrivetevi al canale/, /^(?:musica|applausi|risate|silenzio)$/,
];

/** Marks words inside [brackets], (parentheses) or *stars*, and music notes: sounds, not speech. */
function annotationFlags(words) {
  let closing = '';
  return words.map(({ text }) => {
    const token = String(text ?? '').trim();
    if (closing) {
      if (token.includes(closing)) closing = '';
      return true;
    }
    const opening = /^[[(*]/.exec(token)?.[0];
    if (!opening) return /[♪♫]/.test(token);
    const expected = { '[': ']', '(': ')', '*': '*' }[opening];
    if (!token.slice(1).includes(expected)) closing = expected;
    return true;
  });
}

function longestPlausible(text) {
  return MAX_WORD_BASE_S + MAX_WORD_PER_LETTER_S * normalizeToken(text).length;
}

/**
 * True when the model wrote something with a meaning: not only noises, hesitations or lone
 * little words ("e", "in"), which is what it writes when it is made to listen to a noise.
 */
export function saysSomething(words) {
  const annotations = annotationFlags(words);
  return words.some(({ text }, i) => !annotations[i] && normalizeToken(text) && !isFillerWord(text) && !isFunctionWord(text));
}

/**
 * The stretches of the recording taken by real words. Hesitations, annotations and punctuation
 * are left out; where the model got stuck repeating itself the whole stretch counts as speech,
 * so nothing is cut on the strength of a broken transcript.
 * @param {Array<{text:string,start:number,end:number}>} words
 * @returns {Array<{start:number,end:number}>} sorted by start
 */
export function speechRanges(words, duration) {
  const valid = words.filter((word) => Number.isFinite(word.start) && word.start < duration);
  const annotations = annotationFlags(valid);
  const spoken = valid
    .filter((word, i) => !annotations[i] && normalizeToken(word.text) && !isFillerWord(word.text))
    .map((word) => ({ start: word.start, end: Math.min(duration, Math.max(word.start, word.end), word.start + longestPlausible(word.text)) }));
  return [...spoken, ...unreliableRanges(valid)].sort((a, b) => a.start - b.start);
}

/** Stretches of at least `minGap` seconds outside `ranges`, including both ends of the file. */
export function gapsBetween(ranges, { duration, minGap }) {
  const gaps = [];
  let cursor = 0;
  for (const range of [...ranges, { start: duration, end: duration }]) {
    if (range.start - cursor >= minGap) gaps.push({ start: cursor, end: range.start });
    cursor = Math.max(cursor, range.end);
  }
  return gaps;
}

/** Seconds of sound in a range. Without a threshold (constant background) everything is sound. */
export function soundSeconds(range, { levels, threshold, frameSeconds }) {
  if (threshold === null || threshold === undefined) return range.end - range.start;
  const last = Math.min(levels.length, Math.floor(range.end / frameSeconds));
  let frames = 0;
  for (let i = Math.max(0, Math.ceil(range.start / frameSeconds)); i < last; i += 1) if (levels[i] >= threshold) frames += 1;
  return frames * frameSeconds;
}

/**
 * Where the sound touching a word really stops, walking from `from` towards `to` (either way).
 * Returns `from` itself when it goes on for longer than a word could.
 */
function soundEdge(from, to, { levels, threshold, frameSeconds }) {
  const step = to > from ? 1 : -1;
  const dipFrames = Math.round(MIN_DIP_S / frameSeconds);
  const first = Math.floor(from / frameSeconds) + (step < 0 ? -1 : 0);
  const reach = Math.round(Math.min(MAX_WORD_OVERHANG_S, Math.abs(to - from)) / frameSeconds);
  let quiet = 0;
  for (let n = 0; n <= reach + dipFrames; n += 1) {
    const level = levels[first + step * n];
    quiet = level === undefined || level < threshold ? quiet + 1 : 0;
    if (quiet >= dipFrames) return from + step * Math.max(0, n - dipFrames + 1) * frameSeconds;
  }
  return from;
}

/**
 * Cuts for the stretches where something is heard but no word is said. Silent stretches are left
 * to the pause detection. Nothing is cut when the transcript has no real word at all.
 */
export function findWordlessCuts(words, { levels, threshold, minSilence, padding, duration, frameSeconds = 0.01 }) {
  if (!speechRanges(words, duration).length) return [];
  const hasThreshold = threshold !== null && threshold !== undefined;
  // Over constant music the voice has no visible edges: a wider margin makes up for it.
  const margin = Math.max(padding, hasThreshold ? MIN_WORD_MARGIN_S : MIN_BLIND_MARGIN_S);
  const sound = { levels, threshold, frameSeconds };
  const minGap = Math.max(minSilence, MIN_GAP_S);
  return gapsBetween(speechRanges(words, duration), { duration, minGap })
    .map((gap) => (hasThreshold ? {
      start: gap.start <= 0 ? 0 : soundEdge(gap.start, gap.end, sound),
      end: gap.end >= duration ? duration : soundEdge(gap.end, gap.start, sound),
    } : gap))
    .filter((gap) => gap.end - gap.start >= minGap)
    .map((gap) => ({ start: gap.start <= 0 ? 0 : gap.start + margin, end: gap.end >= duration ? duration : gap.end - margin }))
    .filter((cut) => cut.end - cut.start >= MIN_CUT_SECONDS && soundSeconds(cut, sound) >= MIN_SOUND_S);
}

/** True when these words are one of the sentences Whisper makes up on noise. */
export function isInvented(words) {
  const sentence = words.map((word) => normalizeToken(word.text)).filter(Boolean).join(' ');
  return INVENTED_SENTENCES.some((pattern) => pattern.test(sentence));
}
