// Run with: node --test tests/js/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractAacAsAdts } from '../../static/sottotitoli/aac-extract.js';

const fixture = (name) => {
  const bytes = readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
};

test('extracts the AAC track from a MOV whose first audio track is not AAC (like iPhone apac)', () => {
  const result = extractAacAsAdts(fixture('alac-then-aac.mov'));
  assert.ok(result);
  assert.equal(result.sampleRate, 48000);
  assert.equal(result.channels, 2);
  const expected = new Uint8Array(fixture('alac-then-aac.expected.aac'));
  assert.deepEqual(result.adts, expected); // byte-identical to `ffmpeg -c:a copy -f adts`
});

test('every ADTS frame starts with a sync word and declares its own length', () => {
  const { adts } = extractAacAsAdts(fixture('alac-then-aac.mov'));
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

test('returns null for data that is not an MP4/MOV file', () => {
  assert.equal(extractAacAsAdts(new TextEncoder().encode('not a video at all').buffer), null);
  assert.equal(extractAacAsAdts(new ArrayBuffer(0)), null);
});
