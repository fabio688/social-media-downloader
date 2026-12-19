// Splits a recording into the windows sent to the speech recognition one at a time.
// Pure code, no DOM: runs in the browser and under node --test.

// Whisper hears at most 30 seconds at once, but on windows of 24 seconds or more it easily gets
// stuck repeating itself or skips sentences. Measured on a clip with 9 known hesitations: all 9
// found with 20-second windows, 2 with 24 to 30 seconds.
export const MAX_WINDOW_S = 20;
// Each window ends in the quietest moment of its last seconds, so no word is split in two.
const SPLIT_SEARCH_S = 8;
const FRAME_S = 0.05;
// Averaging over this many frames each side prefers a real pause to a gap inside a word.
const SMOOTH_FRAMES = 3;
// Nothing in the window is louder than this: there is no speech, and Whisper would invent some.
const SILENCE_PEAK_DB = -55;

function frameEnergy(audio, from, to) {
  let sum = 0;
  for (let i = from; i < to; i += 1) sum += audio[i] * audio[i];
  return sum / Math.max(1, to - from);
}

function energies(audio, sampleRate) {
  const size = Math.round(sampleRate * FRAME_S);
  return Float32Array.from({ length: Math.ceil(audio.length / size) }, (_, i) => (
    frameEnergy(audio, i * size, Math.min(audio.length, (i + 1) * size))));
}

function quietestFrame(frames, from, to) {
  let best = to;
  let bestEnergy = Infinity;
  for (let i = from; i <= to; i += 1) {
    let sum = 0;
    for (let j = i - SMOOTH_FRAMES; j <= i + SMOOTH_FRAMES; j += 1) sum += frames[Math.min(frames.length - 1, Math.max(0, j))];
    if (sum < bestEnergy) {
      bestEnergy = sum;
      best = i;
    }
  }
  return best;
}

/**
 * @param {Float32Array} audio mono samples
 * @returns {Array<{start: number, end: number}>} seconds, in order; fully silent windows are left out
 */
export function planWindows(audio, sampleRate, maxSeconds = MAX_WINDOW_S) {
  const frames = energies(audio, sampleRate);
  const total = audio.length / sampleRate;
  const maxFrames = Math.floor(maxSeconds / FRAME_S);
  const searchFrames = Math.floor(Math.min(SPLIT_SEARCH_S, maxSeconds / 2) / FRAME_S);
  const windows = [];
  let first = 0;
  while (first < frames.length) {
    const isLast = frames.length - first <= maxFrames;
    const last = isLast ? frames.length : quietestFrame(frames, first + maxFrames - searchFrames, first + maxFrames);
    const loudest = frames.subarray(first, last).reduce((max, value) => Math.max(max, value), 0);
    if (10 * Math.log10(loudest || 1e-12) > SILENCE_PEAK_DB) {
      windows.push({ start: first * FRAME_S, end: Math.min(total, last * FRAME_S) });
    }
    first = last;
  }
  return windows;
}
