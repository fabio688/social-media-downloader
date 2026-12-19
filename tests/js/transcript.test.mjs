import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeToken, unreliableRanges } from '../../static/shared/transcript.js';
import { planWindows } from '../../static/shared/speech-windows.js';
import { isMobileDevice, withScreenOn } from '../../static/shared/device.js';

const w = (text, start, end) => ({ text, start, end });

test('normalizes case and punctuation, keeps digits', () => {
  assert.equal(normalizeToken(' Ehm,'), 'ehm');
  assert.equal(normalizeToken('È...'), 'è');
  assert.equal(normalizeToken(' 2026.'), '2026');
  assert.equal(normalizeToken(null), '');
});

test('spots a model stuck on one word or on a short cycle of words', () => {
  const one = Array.from({ length: 5 }, (_, i) => w('è', i, i + 1));
  assert.deepEqual(unreliableRanges([w('ciao', -1, 0), ...one]), [{ start: 0, end: 5 }]);
  const cycle = Array.from({ length: 10 }, (_, i) => w(i % 2 ? 'sì' : 'ma', i, i + 1));
  assert.deepEqual(unreliableRanges(cycle), [{ start: 0, end: 10 }]);
  assert.deepEqual(unreliableRanges(one.slice(0, 4)), []);
  assert.deepEqual(unreliableRanges([]), []);
});

const RATE = 1000;
const tone = (seconds, quiet = []) => Float32Array.from({ length: seconds * RATE }, (_, i) => (
  quiet.some(([from, to]) => i / RATE >= from && i / RATE < to) ? 0 : 0.5 * (i % 2 ? 1 : -1)));

test('splits long audio in the quietest moment before the limit', () => {
  const windows = planWindows(tone(50, [[17, 18]]), RATE, 20);
  assert.ok(windows[0].end > 17 && windows[0].end < 18, JSON.stringify(windows[0]));
  assert.equal(windows[0].start, 0);
  assert.ok(Math.abs(windows.at(-1).end - 50) < 1e-9);
  windows.forEach(({ start, end }, i) => {
    assert.ok(end - start <= 20 + 1e-9);
    if (i) assert.equal(start, windows[i - 1].end);
  });
});

test('short audio is one window and silence is skipped', () => {
  assert.deepEqual(planWindows(tone(5), RATE), [{ start: 0, end: 5 }]);
  assert.deepEqual(planWindows(new Float32Array(5 * RATE), RATE), []);
  assert.deepEqual(planWindows(new Float32Array(0), RATE), []);
});

test('tells phones and tablets from computers', () => {
  const nav = (userAgent, maxTouchPoints = 0) => ({ userAgent, maxTouchPoints });
  assert.ok(isMobileDevice(nav('Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X)', 5)));
  assert.ok(isMobileDevice(nav('Mozilla/5.0 (Linux; Android 16)')));
  assert.ok(isMobileDevice(nav('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)));
  assert.ok(!isMobileDevice(nav('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')));
  assert.ok(!isMobileDevice(nav('Mozilla/5.0 (Windows NT 10.0)', 10)));
});

test('starts the task at once and releases the screen lock at the end', async () => {
  const log = [];
  const lock = { release: async () => { log.push('released'); } };
  const nav = { wakeLock: { request: async () => lock } };
  const running = withScreenOn(async () => { log.push('task'); return 7; }, nav);
  assert.deepEqual(log, ['task']);
  assert.equal(await running, 7);
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  assert.deepEqual(log, ['task', 'released']);
  const refusing = { wakeLock: { request: async () => { throw new Error('low battery'); } } };
  assert.equal(await withScreenOn(async () => 8, refusing), 8);
  assert.equal(await withScreenOn(async () => 9, {}), 9);
});
