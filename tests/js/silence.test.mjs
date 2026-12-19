import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  autoThreshold, computeLevels, extendWithSilence, findCuts, keepSegments, skipTarget, totalLength,
} from '../../static/taglia-pause/silence.js';

const RATE = 1000;

/** Builds samples from [seconds, amplitude] parts: a sine for speech, low noise for pause. */
function signal(parts) {
  const chunks = parts.map(([seconds, amplitude]) => Float32Array.from(
    { length: Math.round(seconds * RATE) },
    (_, i) => amplitude * Math.sin(i * 0.9),
  ));
  const out = new Float32Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  chunks.reduce((offset, chunk) => { out.set(chunk, offset); return offset + chunk.length; }, 0);
  return out;
}

const SPEECH = 0.3;
const QUIET = 0.001;
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.011, `${actual} ≉ ${expected}`);

test('computeLevels returns one dBFS value per 10 ms frame', () => {
  const levels = computeLevels(signal([[0.5, SPEECH], [0.5, 0]]), RATE);
  assert.equal(levels.length, 100);
  assert.ok(levels[10] > -15);
  assert.equal(levels[90], -90);
});

test('autoThreshold sits between background and speech', () => {
  const levels = computeLevels(signal([[1, SPEECH], [1, QUIET], [1, SPEECH]]), RATE);
  const threshold = autoThreshold(levels);
  assert.ok(threshold > -60 && threshold < -20, String(threshold));
});

test('autoThreshold gives up when the level never changes', () => {
  assert.equal(autoThreshold(computeLevels(signal([[3, SPEECH]]), RATE)), null);
  assert.equal(autoThreshold(new Float32Array(0)), null);
});

test('findCuts removes a long pause but keeps padding next to the words', () => {
  const levels = computeLevels(signal([[1, SPEECH], [1, QUIET], [1, SPEECH]]), RATE);
  const cuts = findCuts(levels, { threshold: autoThreshold(levels), minSilence: 0.5, padding: 0.1, duration: 3 });
  assert.equal(cuts.length, 1);
  close(cuts[0].start, 1.1);
  close(cuts[0].end, 1.9);
});

test('findCuts leaves pauses shorter than the minimum alone', () => {
  const levels = computeLevels(signal([[1, SPEECH], [0.3, QUIET], [1, SPEECH]]), RATE);
  assert.deepEqual(findCuts(levels, { threshold: autoThreshold(levels), minSilence: 0.5, padding: 0.1, duration: 2.3 }), []);
});

test('findCuts trims leading and trailing silence right to the file edges', () => {
  const levels = computeLevels(signal([[1, QUIET], [1, SPEECH], [1, QUIET]]), RATE);
  const cuts = findCuts(levels, { threshold: autoThreshold(levels), minSilence: 0.5, padding: 0.1, duration: 3 });
  assert.equal(cuts.length, 2);
  assert.equal(cuts[0].start, 0);
  close(cuts[0].end, 0.9);
  close(cuts[1].start, 2.1);
  assert.equal(cuts[1].end, 3);
});

test('findCuts treats a short click inside a pause as pause', () => {
  const levels = computeLevels(signal([[1, SPEECH], [0.6, QUIET], [0.03, SPEECH], [0.6, QUIET], [1, SPEECH]]), RATE);
  const cuts = findCuts(levels, { threshold: autoThreshold(levels), minSilence: 0.5, padding: 0.1, duration: 3.23 });
  assert.equal(cuts.length, 1);
  close(cuts[0].start, 1.1);
  close(cuts[0].end, 2.13);
});

test('findCuts returns nothing without a threshold', () => {
  assert.deepEqual(findCuts(new Float32Array(10), { threshold: null, minSilence: 0.5, padding: 0.1 }), []);
});

test('keepSegments is the complement of the cuts', () => {
  const cuts = [{ start: 0, end: 1 }, { start: 2, end: 2.5 }];
  assert.deepEqual(keepSegments(cuts, 4), [{ start: 1, end: 2 }, { start: 2.5, end: 4 }]);
  assert.deepEqual(keepSegments([], 4), [{ start: 0, end: 4 }]);
  assert.deepEqual(keepSegments([{ start: 3, end: 4 }], 4), [{ start: 0, end: 3 }]);
  assert.equal(totalLength(keepSegments(cuts, 4)), 2.5);
});

test('skipTarget jumps to the end of the cut the time falls in', () => {
  const cuts = [{ start: 1, end: 2 }];
  assert.equal(skipTarget(cuts, 1.5), 2);
  assert.equal(skipTarget(cuts, 1), 2);
  assert.equal(skipTarget(cuts, 2), null);
  assert.equal(skipTarget(cuts, 0.5), null);
});


test('extendWithSilence pads the levels up to the video length', () => {
  const levels = Float32Array.from([-10, -12]);
  const extended = extendWithSilence(levels, 0.05);
  assert.deepEqual(Array.from(extended), [-10, -12, -90, -90, -90]);
  assert.equal(extendWithSilence(levels, 0.01), levels);
});

test('a silent video tail after the audio is cut to the end', () => {
  const levels = extendWithSilence(computeLevels(signal([[1, SPEECH], [1, QUIET], [1, SPEECH]]), RATE), 4);
  const cuts = findCuts(levels, { threshold: autoThreshold(levels), minSilence: 0.5, padding: 0.1, duration: 4 });
  assert.equal(cuts.at(-1).end, 4);
  close(cuts.at(-1).start, 3.1);
});
