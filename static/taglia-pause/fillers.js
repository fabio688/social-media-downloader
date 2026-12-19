// Finds hesitations ("ehm", "uhm", "mmm", a drawn-out "e e e") in a word-timed transcript and
// turns them into cuts. Also finds false starts ("il il il montaggio", "mon- montaggio").
// Pure code, no DOM: runs in the browser and under node --test.
import { normalizeToken, unreliableRanges } from '../shared/transcript.js';

// Whisper only writes hesitations down when the prompt already contains some (otherwise it
// turns them into real words such as "è" or "un"). Tested on Italian speech with the base model.
export const HESITATION_PROMPT = 'Ehm, allora, uhm, cioè, ehm, mmm, eh, insomma.';

// ehm, ehmm, em, eh, ehh, uhm, um, uh, mm, mmm, hmm, ah, ahm. Not "ha", "e", "è" or "un".
const FILLER_PATTERN = /^(?:[eèé]+h+m*|[eèé]+m+|u+h*m+|u+h+|m{2,}|h+m+|a+h+m*)$/;
// "e e e" never happens in normal Italian: a run of these is someone holding the sound.
const HESITATION_VOWELS = new Set(['e', 'è', 'é']);
const MIN_VOWEL_RUN = 2;
// Little words nobody repeats on purpose: "il il" is a false start, while "molto molto", "no no"
// or "piano piano" are said to mean something and stay.
const FUNCTION_WORDS = new Set(('il lo la i gli le un uno una di a da in con su per tra fra del dello della dei degli delle '
  + 'al allo alla ai agli alle dal dalla dai nel nella nei nelle sul sulla sui che chi cui ma se o e è non io tu lui lei noi voi loro mi ti ci vi '
  + 'questo questa questi queste quello quella sono ho hai ha abbiamo quindi perché quando come anche').split(' '));
const MAX_REPEATED_WORDS = 3;
// Words further apart than this are not one hesitation run.
const MAX_RUN_GAP_S = 0.6;
// A cut may grow this much past the hesitation towards the neighbouring words; any longer
// silence beyond it is left to the pause detection.
const MAX_EXTENSION_S = 1;
const MIN_CUT_SECONDS = 0.05;
// Frames this close to the quietest one count as the same dip between word and hesitation.
const QUIET_TOLERANCE_DB = 3;
// Two cuts closer than this become one, so the video does not jump twice in a row.
const MERGE_GAP_S = 0.05;

export function isFunctionWord(text) {
  return FUNCTION_WORDS.has(normalizeToken(text));
}

export function isFillerWord(text) {
  return FILLER_PATTERN.test(normalizeToken(text));
}

function overlaps(range, ranges) {
  return ranges.some((other) => range.start < other.end && range.end > other.start);
}

function tokenKind(word) {
  const token = normalizeToken(word.text);
  if (FILLER_PATTERN.test(token)) return 'filler';
  return HESITATION_VOWELS.has(token) ? 'vowel' : 'word';
}

/**
 * Groups of consecutive hesitation words, as indices into `words`: any run of filler sounds,
 * and runs of MIN_VOWEL_RUN or more of the same "e"/"è" (a single one is a real word and stays).
 * Runs that touch each other are joined, so "e e ehm" is cut in one piece.
 */
function hesitationRuns(words) {
  const kinds = words.map(tokenKind);
  const runs = [];
  let i = 0;
  while (i < words.length) {
    const kind = kinds[i];
    let last = i;
    // A vowel run must repeat the same vowel: in "e è" the "è" is usually a real verb.
    const sameKind = (j) => kinds[j] === kind
      && (kind === 'filler' || normalizeToken(words[j].text) === normalizeToken(words[i].text));
    while (kind !== 'word' && last + 1 < words.length && sameKind(last + 1)
      && words[last + 1].start - words[last].end <= MAX_RUN_GAP_S) last += 1;
    const isHesitation = kind === 'filler' || (kind === 'vowel' && last - i + 1 >= MIN_VOWEL_RUN);
    if (isHesitation) {
      const previous = runs[runs.length - 1];
      if (previous && previous.last === i - 1) runs[runs.length - 1] = { first: previous.first, last };
      else runs.push({ first: i, last });
    }
    i = last + 1;
  }
  return runs;
}

/**
 * Words said and then said again: one to three function words repeated straight away ("di di",
 * "che il che il"), or a word broken off with a dash. The last time is the good one and stays.
 */
function falseStartRuns(words) {
  const tokens = words.map((word) => normalizeToken(word.text));
  const repeats = (i, size) => i + 2 * size <= tokens.length
    && tokens.slice(i, i + size).every((token, j) => (
      FUNCTION_WORDS.has(token) && token === tokens[i + size + j] && !/[.!?]$/.test(words[i + j].text.trim())));
  const runs = [];
  let i = 0;
  while (i < words.length) {
    const size = [1, 2, MAX_REPEATED_WORDS].find((length) => repeats(i, length));
    const brokenOff = /[\p{L}]-$/u.test(words[i].text.trim()) && i + 1 < words.length;
    const dropped = size ?? (brokenOff ? 1 : 0);
    if (dropped) {
      const previous = runs[runs.length - 1];
      if (previous && previous.last === i - 1) runs[runs.length - 1] = { first: previous.first, last: i + dropped - 1 };
      else runs.push({ first: i, last: i + dropped - 1 });
    }
    i += dropped || 1;
  }
  return runs;
}

/**
 * Middle of the quietest stretch between `from` and `to` seconds: where the voice really stops
 * between a word and a hesitation. Null when there are no levels or the window is too short.
 */
export function quietestPoint(levels, from, to, frameSeconds) {
  if (!levels?.length) return null;
  const first = Math.max(0, Math.ceil(from / frameSeconds));
  const last = Math.min(levels.length - 1, Math.floor(to / frameSeconds));
  if (last - first < 1) return null;
  let quietest = Infinity;
  for (let i = first; i <= last; i += 1) quietest = Math.min(quietest, levels[i]);
  let start = -1;
  let end = -1;
  for (let i = first; i <= last; i += 1) {
    if (levels[i] > quietest + QUIET_TOLERANCE_DB) continue;
    if (start < 0) start = i;
    end = i;
  }
  return ((start + end) / 2 + 0.5) * frameSeconds;
}

/** The part to cut for one run of words, or null when nothing is left after the margins. */
function cutForRun(words, run, { padding, duration, levels, frameSeconds }) {
  const start = words[run.first].start;
  const end = Math.min(duration, Math.max(words[run.last].end, start));
  const previous = words[run.first - 1];
  const next = words[run.last + 1];
  const leftLimit = Math.max(previous ? previous.end : 0, start - MAX_EXTENSION_S);
  const rightLimit = Math.min(next ? next.start : duration, end + MAX_EXTENSION_S);
  const quietStart = previous ? quietestPoint(levels, leftLimit, start, frameSeconds) : null;
  const quietEnd = next ? quietestPoint(levels, end, rightLimit, frameSeconds) : null;
  const cut = {
    start: quietStart ?? Math.max(previous ? previous.end + padding : 0, leftLimit),
    end: quietEnd ?? Math.min(next ? next.start - padding : duration, rightLimit),
  };
  return cut.end - cut.start >= MIN_CUT_SECONDS ? cut : null;
}

/**
 * Cuts covering every hesitation and false start, stretched towards the neighbouring words. With
 * `levels` (loudness per frame) each side ends in the quietest moment between the word and the
 * hesitation; without them, `padding` seconds before the word. Seconds, sorted.
 * @param {Array<{text:string,start:number,end:number}>} words
 */
export function findHesitationCuts(words, { padding, duration, levels = null, frameSeconds = 0.01 }) {
  const valid = words.filter((word) => Number.isFinite(word.start) && word.start < duration);
  const untrusted = unreliableRanges(valid);
  const sound = { duration, levels, frameSeconds };
  const trusted = (run) => !overlaps({ start: valid[run.first].start, end: valid[run.last].end }, untrusted);
  const hesitations = hesitationRuns(valid).filter(trusted).map((run) => cutForRun(valid, run, { ...sound, padding }));
  // A repeated word touches the one that stays: a margin would leave half of it behind.
  const falseStarts = falseStartRuns(valid).filter(trusted).map((run) => cutForRun(valid, run, { ...sound, padding: 0 }));
  return mergeCuts([...hesitations, ...falseStarts].filter(Boolean));
}

/** Union of several cut lists: sorted, with overlapping or touching cuts joined. */
export function mergeCuts(...lists) {
  const sorted = lists.flat().map((cut) => ({ start: cut.start, end: cut.end })).sort((a, b) => a.start - b.start);
  const merged = [];
  for (const cut of sorted) {
    const last = merged[merged.length - 1];
    if (last && cut.start <= last.end + MERGE_GAP_S) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, cut.end) };
    } else {
      merged.push(cut);
    }
  }
  return merged;
}
