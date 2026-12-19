// Finds the pauses in a recording and turns them into the list of parts to keep.
// Pure code, no DOM: runs in the browser and under node --test.

export const FRAME_SECONDS = 0.01;
const LEVEL_FLOOR_DB = -90;
// Speech and background must differ by at least this much, or there is nothing to tell apart.
const MIN_DYNAMIC_RANGE_DB = 10;
// The threshold sits this far up from the background towards the speech level.
const THRESHOLD_POSITION = 0.35;
// Voiced bursts shorter than this, alone in a pause, are clicks or breaths: they count as pause.
const MIN_SPEECH_SECONDS = 0.08;
// A cut shorter than this would only make a visible jump without saving any time.
const MIN_CUT_SECONDS = 0.05;

export const PAUSE_PRESETS = Object.freeze({
  long: Object.freeze({ label: 'Solo le pause lunghe (oltre 1 s)', minSilence: 1 }),
  normal: Object.freeze({ label: 'Pause normali (oltre 0,5 s)', minSilence: 0.5 }),
  tight: Object.freeze({ label: 'Tutte, ritmo serrato (oltre 0,3 s)', minSilence: 0.3 }),
});

export const MARGIN_PRESETS = Object.freeze({
  wide: Object.freeze({ label: 'Ampio', padding: 0.25 }),
  normal: Object.freeze({ label: 'Normale', padding: 0.15 }),
  tight: Object.freeze({ label: 'Stretto', padding: 0.07 }),
});

/** Loudness of each 10 ms frame in dBFS (RMS), never below LEVEL_FLOOR_DB. */
export function computeLevels(samples, sampleRate, frameSeconds = FRAME_SECONDS) {
  const frameLength = Math.max(1, Math.round(sampleRate * frameSeconds));
  const frameCount = Math.ceil(samples.length / frameLength);
  const levels = new Float32Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const start = frame * frameLength;
    const end = Math.min(samples.length, start + frameLength);
    let sum = 0;
    for (let i = start; i < end; i += 1) sum += samples[i] * samples[i];
    const rms = Math.sqrt(sum / Math.max(1, end - start));
    levels[frame] = Math.max(LEVEL_FLOOR_DB, 20 * Math.log10(rms || 1e-12));
  }
  return levels;
}

function percentile(sorted, ratio) {
  if (!sorted.length) return LEVEL_FLOOR_DB;
  return sorted[Math.min(sorted.length - 1, Math.floor(ratio * sorted.length))];
}

/** Pads `levels` with silent frames so they cover `duration` seconds. */
export function extendWithSilence(levels, duration, frameSeconds = FRAME_SECONDS) {
  const frameCount = Math.ceil(duration / frameSeconds - 1e-9);
  if (frameCount <= levels.length) return levels;
  const extended = new Float32Array(frameCount).fill(LEVEL_FLOOR_DB);
  extended.set(levels);
  return extended;
}

/**
 * Picks the loudness that separates speech from background, from the file itself, so it works
 * for a quiet room and for a noisy street alike. Returns null when there is no clear difference.
 */
export function autoThreshold(levels) {
  const sorted = Float32Array.from(levels).sort();
  const background = percentile(sorted, 0.1);
  const speech = percentile(sorted, 0.95);
  if (speech - background < MIN_DYNAMIC_RANGE_DB) return null;
  return background + (speech - background) * THRESHOLD_POSITION;
}

/** Runs of equal values: [{voiced, start, end}] in frame indexes, end exclusive. */
function runsOf(voiced) {
  const runs = [];
  let start = 0;
  for (let i = 1; i <= voiced.length; i += 1) {
    if (i === voiced.length || voiced[i] !== voiced[start]) {
      runs.push({ voiced: voiced[start], start, end: i });
      start = i;
    }
  }
  return runs;
}

function silentRuns(levels, threshold, frameSeconds) {
  const minSpeechFrames = Math.round(MIN_SPEECH_SECONDS / frameSeconds);
  const voiced = Array.from(levels, (level) => level >= threshold);
  // Short voiced blips become pause; the runs are then rebuilt so neighbouring pauses merge.
  const cleaned = runsOf(voiced).flatMap((run) => {
    const isBlip = run.voiced && run.end - run.start < minSpeechFrames;
    return Array.from({ length: run.end - run.start }, () => run.voiced && !isBlip);
  });
  return runsOf(cleaned).filter((run) => !run.voiced);
}

/**
 * Parts of the recording to cut: every pause at least `minSilence` long, shrunk by `padding` on
 * the sides that touch speech so words are never clipped. Seconds, sorted, non-overlapping.
 */
export function findCuts(levels, { threshold, minSilence, padding, duration, frameSeconds = FRAME_SECONDS }) {
  if (threshold === null || threshold === undefined || !levels.length) return [];
  const total = duration ?? levels.length * frameSeconds;
  return silentRuns(levels, threshold, frameSeconds)
    .map((run) => ({ start: run.start * frameSeconds, end: Math.min(total, run.end * frameSeconds) }))
    .filter((run) => run.end - run.start >= minSilence)
    .map((run) => ({
      start: run.start <= 0 ? 0 : run.start + padding,
      end: run.end >= total ? total : run.end - padding,
    }))
    .filter((cut) => cut.end - cut.start >= MIN_CUT_SECONDS);
}

/** The complement of the cuts: the parts that end up in the compacted video. */
export function keepSegments(cuts, duration) {
  const keeps = [];
  let cursor = 0;
  for (const cut of cuts) {
    if (cut.start > cursor) keeps.push({ start: cursor, end: cut.start });
    cursor = Math.max(cursor, cut.end);
  }
  if (duration > cursor) keeps.push({ start: cursor, end: duration });
  return keeps;
}

export function totalLength(segments) {
  return segments.reduce((sum, segment) => sum + (segment.end - segment.start), 0);
}

/** If `time` falls inside a cut, the time playback should jump to; otherwise null. */
export function skipTarget(cuts, time) {
  const cut = cuts.find((item) => time >= item.start && time < item.end);
  return cut ? cut.end : null;
}
