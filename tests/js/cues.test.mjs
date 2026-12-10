// Run with: node --test tests/js/
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CUE_STYLES, buildCues, cueAt, formatTimestamp, normalizeWords, toPlainText, toSrt, toVtt, windowCount, wrapLines,
} from '../../static/sottotitoli/cues.js';

const word = (text, start, end) => ({ text, timestamp: [start, end] });

test('normalizeWords trims text, drops empty chunks and fixes missing end times', () => {
  const words = normalizeWords([word(' Ciao', 0, 0.4), word('  ', 0.4, 0.5), word(' a', 1, null)]);
  assert.deepEqual(words, [{ text: 'Ciao', start: 0, end: 0.4 }, { text: 'a', start: 1, end: 1.3 }]);
});

test('reel style keeps cues short and on one line', () => {
  const words = normalizeWords('Oggi vi spiego come creare sottotitoli perfetti per i vostri reel'.split(' ')
    .map((text, i) => word(` ${text}`, i * 0.3, i * 0.3 + 0.28)));
  const cues = buildCues(words, CUE_STYLES.reel);
  assert.ok(cues.length > 1);
  for (const cue of cues) {
    assert.ok(cue.text.length <= CUE_STYLES.reel.maxChars, cue.text);
    assert.ok(!cue.text.includes('\n'));
  }
  assert.equal(toPlainText(cues), 'Oggi vi spiego come creare sottotitoli perfetti per i vostri reel');
});

test('a sentence end closes the cue and a long pause starts a new one', () => {
  const cues = buildCues(normalizeWords([
    word(' Ciao.', 0, 0.5), word(' Come', 0.6, 0.9), word(' va', 0.9, 1.1), word(' oggi', 3, 3.3),
  ]), CUE_STYLES.reel);
  assert.deepEqual(cues.map((cue) => cue.text), ['Ciao.', 'Come va', 'oggi']);
});

test('punctuation is attached to the previous word', () => {
  const cues = buildCues(normalizeWords([word(' Allora', 0, 0.3), word(' ,', 0.3, 0.35), word(' sì', 0.4, 0.6)]));
  assert.equal(cues[0].text, 'Allora, sì');
});

test('cues get a minimum duration without overlapping the next cue', () => {
  const cues = buildCues(normalizeWords([word(' Sì.', 0, 0.1), word(' No.', 0.5, 0.6)]));
  assert.equal(cues[0].end, 0.5);
  assert.ok(Math.abs(cues[1].end - 1.2) < 1e-9);
});

test('standard style wraps long cues on two balanced lines', () => {
  assert.equal(wrapLines('uno due tre quattro', 30), 'uno due tre quattro');
  const wrapped = wrapLines('questa è una frase abbastanza lunga da andare su due righe', 42);
  const [first, second] = wrapped.split('\n');
  assert.ok(first && second);
  assert.ok(Math.abs(first.length - second.length) < 12);
});

test('timestamps are formatted for SRT and VTT', () => {
  assert.equal(formatTimestamp(3.5), '00:00:03,500');
  assert.equal(formatTimestamp(3723.0456, '.'), '01:02:03.046');
  assert.equal(formatTimestamp(-1), '00:00:00,000');
});

test('SRT and VTT exports skip empty cues and number from 1', () => {
  const cues = [{ start: 0, end: 1, text: 'Uno' }, { start: 1, end: 2, text: ' ' }, { start: 2, end: 3, text: 'Due' }];
  assert.equal(toSrt(cues), '1\n00:00:00,000 --> 00:00:01,000\nUno\n\n2\n00:00:02,000 --> 00:00:03,000\nDue\n');
  assert.ok(toVtt(cues).startsWith('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nUno\n'));
});

test('cueAt finds the visible cue', () => {
  const cues = [{ start: 0, end: 1, text: 'Uno' }, { start: 2, end: 3, text: 'Due' }];
  assert.equal(cueAt(cues, 0.5).text, 'Uno');
  assert.equal(cueAt(cues, 1.5), null);
  assert.equal(cueAt(cues, 3), null);
});

test('windowCount matches the 30 s / 5 s stride chunking', () => {
  assert.equal(windowCount(10), 1);
  assert.equal(windowCount(30), 1);
  assert.equal(windowCount(31), 2);
  assert.equal(windowCount(50), 2);
  assert.equal(windowCount(51), 3);
});
