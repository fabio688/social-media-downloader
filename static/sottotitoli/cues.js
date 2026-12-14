// Turns Whisper word timestamps into subtitle cues and exports them as SRT, VTT or plain text.
// Pure functions only: no DOM access, so the module also runs under `node --test`.

export const CUE_STYLES = Object.freeze({
  reel: Object.freeze({ maxChars: 28, maxLines: 1, maxDuration: 2.6 }),
  standard: Object.freeze({ maxChars: 42, maxLines: 2, maxDuration: 5.5 }),
});

const MAX_WORD_GAP_S = 0.6;
const MIN_CUE_DURATION_S = 0.7;
const FALLBACK_WORD_DURATION_S = 0.3;
const SENTENCE_END = /[.!?…]["»”']?$/;
const CLAUSE_END = /[,;:]$/;
const PUNCTUATION_ONLY = /^[,.;:!?…]+$/;

/** Whisper chunks ({text, timestamp:[start,end]}) → clean words ({text, start, end}). */
export function normalizeWords(chunks) {
  const words = [];
  for (const chunk of chunks || []) {
    const text = String(chunk?.text ?? '').trim();
    const [rawStart, rawEnd] = chunk?.timestamp ?? [];
    if (!text || !Number.isFinite(rawStart)) continue;
    const start = Math.max(0, rawStart);
    const end = Number.isFinite(rawEnd) && rawEnd > start ? rawEnd : start + FALLBACK_WORD_DURATION_S;
    words.push({ text, start, end });
  }
  return words;
}

function joinWords(words) {
  return words.map((word) => word.text).join(' ').replace(/\s+([,.;:!?…])/g, '$1');
}

function shouldBreakBefore(cueWords, word, style) {
  if (!cueWords.length) return false;
  const last = cueWords[cueWords.length - 1];
  if (word.start - last.end > MAX_WORD_GAP_S) return true;
  if (word.end - cueWords[0].start > style.maxDuration) return true;
  return joinWords([...cueWords, word]).length > style.maxChars * style.maxLines;
}

function shouldCloseAfter(cueWords, style) {
  const text = joinWords(cueWords);
  if (SENTENCE_END.test(text)) return true;
  return CLAUSE_END.test(text) && text.length >= (style.maxChars * style.maxLines) / 2;
}

/** Splits a cue's text into at most two balanced lines when it is longer than maxChars. */
export function wrapLines(text, maxChars) {
  if (text.length <= maxChars) return text;
  const words = text.split(' ');
  let best = null;
  for (let i = 1; i < words.length; i += 1) {
    const first = words.slice(0, i).join(' ');
    const second = words.slice(i).join(' ');
    const score = Math.max(first.length, second.length);
    if (!best || score < best.score) best = { score, value: `${first}\n${second}` };
  }
  return best ? best.value : text;
}

/** One {start, end} per visible word: punctuation-only chunks are glued to the previous word, as in joinWords. */
function visibleWordTimes(words) {
  return words.reduce((times, word) => {
    if (PUNCTUATION_ONLY.test(word.text) && times.length) {
      return [...times.slice(0, -1), { ...times[times.length - 1], end: word.end }];
    }
    return [...times, { start: word.start, end: word.end }];
  }, []);
}

function makeCue(words, style) {
  const text = joinWords(words);
  return {
    start: words[0].start,
    end: words[words.length - 1].end,
    text: style.maxLines > 1 ? wrapLines(text, style.maxChars) : text,
    wordTimes: visibleWordTimes(words),
  };
}

/** Gives every cue a readable minimum duration without overlapping the next one. */
function settleTimings(cues) {
  return cues.map((cue, index) => {
    const next = cues[index + 1];
    const wanted = Math.max(cue.end, cue.start + MIN_CUE_DURATION_S);
    const end = next ? Math.min(wanted, next.start) : wanted;
    return { ...cue, end: Math.max(end, cue.start) };
  });
}

/** Groups words into subtitle cues according to a style from CUE_STYLES. */
export function buildCues(words, style = CUE_STYLES.reel) {
  const cues = [];
  let current = [];
  for (const word of words) {
    if (shouldBreakBefore(current, word, style)) {
      cues.push(makeCue(current, style));
      current = [];
    }
    current = [...current, word];
    if (shouldCloseAfter(current, style)) {
      cues.push(makeCue(current, style));
      current = [];
    }
  }
  if (current.length) cues.push(makeCue(current, style));
  return settleTimings(cues);
}

/** 3.5 → "00:00:03,500" (SRT) or "00:00:03.500" (VTT). */
export function formatTimestamp(seconds, separator = ',') {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const hours = Math.floor(totalMs / 3600000);
  const minutes = Math.floor((totalMs % 3600000) / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  const pad = (value, size = 2) => String(value).padStart(size, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(secs)}${separator}${pad(ms, 3)}`;
}

function visibleCues(cues) {
  return cues.filter((cue) => cue.text.trim());
}

export function toSrt(cues) {
  return visibleCues(cues)
    .map((cue, index) => `${index + 1}\n${formatTimestamp(cue.start)} --> ${formatTimestamp(cue.end)}\n${cue.text.trim()}\n`)
    .join('\n');
}

export function toVtt(cues) {
  const body = visibleCues(cues)
    .map((cue) => `${formatTimestamp(cue.start, '.')} --> ${formatTimestamp(cue.end, '.')}\n${cue.text.trim()}\n`)
    .join('\n');
  return `WEBVTT\n\n${body}`;
}

export function toPlainText(cues) {
  return visibleCues(cues).map((cue) => cue.text.replace(/\n/g, ' ').trim()).join(' ');
}

/** The cue shown at a given time, or null. */
export function cueAt(cues, time) {
  return cues.find((cue) => time >= cue.start && time < cue.end && cue.text.trim()) || null;
}

function cueTokens(cue) {
  return cue.text.split(/\s+/).filter(Boolean);
}

/**
 * When each visible word of a cue is spoken. Uses Whisper's timings while the user's edits keep
 * the same number of words; otherwise spreads the cue's time over the words by their length.
 */
export function wordTimings(cue) {
  const tokens = cueTokens(cue);
  if (cue.wordTimes?.length === tokens.length) return cue.wordTimes;
  const totalChars = tokens.reduce((sum, token) => sum + token.length, 0);
  const duration = cue.end - cue.start;
  let elapsed = 0;
  return tokens.map((token, index) => {
    const start = cue.start + (duration * elapsed) / totalChars;
    elapsed += token.length;
    const end = index === tokens.length - 1 ? cue.end : cue.start + (duration * elapsed) / totalChars;
    return { start, end };
  });
}

/** Index of the word being spoken: the last one that has started (it stays lit during pauses). */
export function activeWordIndex(cue, time) {
  const timings = wordTimings(cue);
  if (!timings.length) return -1;
  const started = timings.filter((timing) => time >= timing.start).length;
  return Math.max(0, started - 1);
}

/** Number of 30-second windows (5 s overlap) the Whisper pipeline processes for this duration. */
export function windowCount(durationSeconds, chunkLength = 30, stride = 5) {
  const jump = chunkLength - 2 * stride;
  if (durationSeconds <= chunkLength) return 1;
  return Math.ceil((durationSeconds - chunkLength) / jump) + 1;
}
