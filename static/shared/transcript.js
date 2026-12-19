// Checks on a word-timed transcript. Pure code, no DOM: runs in the browser and under node --test.

// When Whisper gets stuck it repeats the same one, two or three words many times over, often
// with broken timings. Nobody says the same thing this many times in a row.
const LOOP_MIN_REPEATS = 5;
const LOOP_MAX_CYCLE = 3;

export function normalizeToken(text) {
  return String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/** Time ranges where the transcript keeps repeating the same one to three words. */
export function unreliableRanges(words) {
  const tokens = words.map((word) => normalizeToken(word.text));
  const ranges = [];
  let i = 0;
  while (i < tokens.length) {
    let loopEnd = i;
    for (let cycle = 1; cycle <= LOOP_MAX_CYCLE; cycle += 1) {
      let end = i + cycle;
      while (end < tokens.length && tokens[end] === tokens[end - cycle]) end += 1;
      if (end - i >= cycle * LOOP_MIN_REPEATS) loopEnd = Math.max(loopEnd, end);
    }
    if (loopEnd > i) {
      ranges.push({ start: words[i].start, end: Math.max(words[i].start, words[loopEnd - 1].end) });
      i = loopEnd;
    } else {
      i += 1;
    }
  }
  return ranges;
}
