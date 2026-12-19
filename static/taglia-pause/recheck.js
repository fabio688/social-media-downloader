// Second listen. Whisper sometimes skips whole sentences, mostly right after a noise, and a
// skipped sentence looks exactly like a moment without words. So before anything loud is cut,
// it is played to the model again on its own, in smaller and smaller pieces.
import { isFillerWord } from './fillers.js';
import { gapsBetween, isInvented, saysSomething, soundSeconds, speechRanges } from './speech.js';

// Shorter sounds than this cannot hide a sentence.
const MIN_SUSPECT_S = 0.5;
const MAX_ROUNDS = 4;
// A piece this short that gave no words is not split any further.
const MIN_SPLIT_S = 3;
const MIN_PIECE_S = 0.5;

const sameRange = (a, b) => Math.abs(a.start - b.start) < 0.02 && Math.abs(a.end - b.end) < 0.02;

/** The gap itself the first time; if it was already heard without result, its two halves. */
function piecesToHear(gap, heard, quietestPoint) {
  if (!heard.some((range) => sameRange(range, gap))) return [gap];
  const length = gap.end - gap.start;
  if (length < MIN_SPLIT_S) return [];
  const middle = quietestPoint(gap.start + length / 4, gap.end - length / 4) ?? gap.start + length / 2;
  return [{ start: gap.start, end: middle }, { start: middle, end: gap.end }]
    .filter((piece) => piece.end - piece.start >= MIN_PIECE_S)
    .flatMap((piece) => piecesToHear(piece, heard, quietestPoint));
}

/** Loud or not, the stretches with neither a word nor a hesitation: those are already explained. */
function unexplainedGaps(words, duration) {
  const hesitations = words.filter((word) => isFillerWord(word.text) && word.start < duration);
  const explained = [...speechRanges(words, duration), ...hesitations].sort((a, b) => a.start - b.start);
  return gapsBetween(explained, { duration, minGap: MIN_SUSPECT_S });
}

/**
 * Adds to `words` the speech the first pass skipped.
 * @param {Array<{text:string,start:number,end:number}>} words first transcript
 * @param {(windows: Array<{start:number,end:number}>) => Promise<Array<{text:string,start:number,end:number}>>} listen
 * @param {{levels: Float32Array, threshold: number|null, duration: number, frameSeconds: number, quietestPoint: (from:number,to:number) => number|null}} sound
 */
export async function recoverSkippedSpeech(words, listen, sound) {
  let known = words;
  let heard = [];
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const pieces = unexplainedGaps(known, sound.duration)
      .flatMap((gap) => piecesToHear(gap, heard, sound.quietestPoint))
      .filter((piece) => soundSeconds(piece, sound) >= MIN_SUSPECT_S);
    if (!pieces.length) break;
    const found = await listen(pieces);
    heard = [...heard, ...pieces];
    const recovered = pieces.flatMap((piece) => {
      const inside = found.filter((word) => word.start >= piece.start && word.start < piece.end);
      return isInvented(inside) || !saysSomething(inside) ? [] : inside;
    });
    known = [...known, ...recovered].sort((a, b) => a.start - b.start);
  }
  return known;
}
