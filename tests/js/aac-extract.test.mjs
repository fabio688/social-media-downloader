// Run with: node --test tests/js/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractAacAsAdts } from '../../static/shared/aac-extract.js';

const fixture = (name) => {
  return new Blob([readFileSync(new URL(`./fixtures/${name}`, import.meta.url))]);
};

test('extracts the AAC track from a MOV whose first audio track is not AAC (like iPhone apac)', async () => {
  const result = await extractAacAsAdts(fixture('alac-then-aac.mov'));
  assert.ok(result);
  assert.equal(result.sampleRate, 48000);
  assert.equal(result.channels, 2);
  const expected = new Uint8Array(await fixture('alac-then-aac.expected.aac').arrayBuffer());
  assert.deepEqual(result.adts, expected); // byte-identical to `ffmpeg -c:a copy -f adts`
});

test('every ADTS frame starts with a sync word and declares its own length', async () => {
  const { adts } = await extractAacAsAdts(fixture('alac-then-aac.mov'));
  let offset = 0;
  let frames = 0;
  while (offset < adts.length) {
    assert.equal(adts[offset], 0xff);
    assert.equal(adts[offset + 1] & 0xf0, 0xf0);
    const length = ((adts[offset + 3] & 0x03) << 11) | (adts[offset + 4] << 3) | (adts[offset + 5] >> 5);
    assert.ok(length > 7);
    offset += length;
    frames += 1;
  }
  assert.equal(offset, adts.length);
  assert.ok(frames > 40);
});

test('returns null for data that is not an MP4/MOV file', async () => {
  assert.equal(await extractAacAsAdts(new Blob(['not a video at all'])), null);
  assert.equal(await extractAacAsAdts(new Blob([])), null);
});

test('reads the index and the audio, not the pictures', async () => {
  const blob = fixture('alac-then-aac.mov');
  let read = 0;
  const spy = { size: blob.size, slice: (from, to) => { read += Math.min(to, blob.size) - from; return blob.slice(from, to); } };
  const { adts } = await extractAacAsAdts(spy);
  assert.ok(read < blob.size, `${read} of ${blob.size} bytes`);
  assert.deepEqual(adts, (await extractAacAsAdts(blob)).adts);
});
