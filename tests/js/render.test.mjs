import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catchUpRate, layoutParts, outputSize } from '../../static/taglia-pause/render.js';
import { streamOffset } from '../../static/shared/media.js';

test('lays the kept parts one right after the other', () => {
  assert.deepEqual(layoutParts([{ start: 0, end: 2 }, { start: 5, end: 6 }]), [
    { start: 0, end: 2, from: 0, to: 2 }, { start: 5, end: 6, from: 2, to: 3 },
  ]);
});

test('a player out of step changes speed, within limits', () => {
  assert.equal(catchUpRate(0.05), 1);
  assert.equal(catchUpRate(-0.2), 1.2);
  assert.equal(catchUpRate(0.1), 0.9);
  assert.equal(catchUpRate(-3), 1.5);
  assert.equal(catchUpRate(3), 0.75);
});

test('works out where the video starts in a decoded audio track', () => {
  // Measured: 1024 samples of silence declared at 16 kHz; Safari drops 2112 by itself, Chrome none.
  const track = { duration: 43.968, leadIn: 0.064 };
  assert.ok(Math.abs(streamOffset(track, 43.836) - -0.068) < 1e-9);
  assert.ok(Math.abs(streamOffset(track, 43.968) - 0.064) < 1e-9);
  assert.equal(streamOffset({ duration: 10, leadIn: 0 }, 5), 0);
});

test('keeps the size up to Full HD and scales 4K down to even sides', () => {
  assert.deepEqual(outputSize(1080, 1920), { width: 1080, height: 1920 });
  assert.deepEqual(outputSize(720, 405), { width: 720, height: 405 });
  assert.deepEqual(outputSize(2160, 3840), { width: 1080, height: 1920 });
  assert.deepEqual(outputSize(4032, 3024), { width: 1920, height: 1440 });
  assert.equal(outputSize(3000, 2001).height % 2, 0);
});
