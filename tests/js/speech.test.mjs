import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findWordlessCuts, gapsBetween, isInvented, saysSomething, soundSeconds, speechRanges,
} from '../../static/taglia-pause/speech.js';
import { recoverSkippedSpeech } from '../../static/taglia-pause/recheck.js';

const w = (text, start, end) => ({ text, start, end });
const round = (ranges) => ranges.map(({ start, end }) => [Math.round(start * 100) / 100, Math.round(end * 100) / 100]);
// Loudness per 10 ms frame: -20 dB where something is heard, -70 dB elsewhere.
const levelsWithSound = (seconds, sounds) => Float32Array.from({ length: Math.round(seconds * 100) }, (_, i) => (
  sounds.some(([from, to]) => i / 100 >= from && i / 100 < to) ? -20 : -70));
const options = (levels, duration, extra = {}) => ({ levels, threshold: -50, minSilence: 0.5, padding: 0.15, duration, ...extra });

test('a loud moment without words is cut, up to the margin around the words', () => {
  const levels = levelsWithSound(6, [[0, 6]]);
  const words = [w('ciao', 0, 0.5), w('tutti', 4, 4.5), w('quanti', 4.5, 5), w('davvero', 5, 6)];
  assert.deepEqual(round(findWordlessCuts(words, options(levels, 6))), [[0.65, 3.85]]);
});

test('a silent moment is left to the pause detection', () => {
  const levels = levelsWithSound(6, [[0, 0.5], [4, 6]]);
  const words = [w('ciao', 0, 0.5), w('tutti', 4, 4.5), w('quanti', 4.5, 5), w('davvero', 5, 6)];
  assert.deepEqual(findWordlessCuts(words, options(levels, 6)), []);
});

test('noise before the first word and after the last one is cut to the file edges', () => {
  const levels = levelsWithSound(8, [[0, 8]]);
  assert.deepEqual(round(findWordlessCuts([w('ciao', 3, 3.5)], options(levels, 8))), [[0, 2.85], [3.65, 8]]);
});

test('works with constant music, where there is no loudness threshold', () => {
  const levels = levelsWithSound(6, [[0, 6]]);
  const words = [w('ciao', 0, 0.5), w('tutti', 4, 4.5)];
  assert.deepEqual(round(findWordlessCuts(words, options(levels, 6, { threshold: null }))), [[0.75, 3.75], [4.75, 6]]);
});

test('gaps as short as the timing error are never cut', () => {
  const levels = levelsWithSound(2, [[0, 2]]);
  const words = [w('ciao', 0, 0.5), w('tutti', 0.85, 1.3), w('quanti', 1.3, 2)];
  assert.deepEqual(findWordlessCuts(words, options(levels, 2, { minSilence: 0.3, padding: 0.07 })), []);
});

test('laughter, music and hesitations are not words', () => {
  const words = [w('[Musica]', 0, 1), w('(risate', 1, 2), w('forti)', 2, 3), w('♪', 3, 4), w('...', 4, 5), w('ehm,', 5, 5.4), w('ciao', 6, 6.4)];
  assert.deepEqual(round(speechRanges(words, 10)), [[6, 6.4]]);
});

test('a word stretched over the noise after it ends where it plausibly ends', () => {
  // Real output: "video." lasts 0.3 s, the model says 1.5 because noise follows.
  assert.deepEqual(round(speechRanges([w('video.', 1.88, 3.38)], 10)), [[1.88, 2.58]]);
});

test('a stretch where the model got stuck counts as speech', () => {
  const loop = Array.from({ length: 8 }, (_, i) => w('è', 2 + i, 2.1 + i));
  assert.deepEqual(gapsBetween(speechRanges(loop, 10), { duration: 10, minGap: 0.5 }).map((gap) => Math.round(gap.start * 10) / 10), [0, 9.1]);
});

test('a word heard earlier than the model says is not clipped', () => {
  // Measured on a real clip: "Fine" is heard at 10.05-10.42 s, the model says 10.34-10.62 s.
  const levels = levelsWithSound(12, [[8, 9.1], [9.4, 9.6], [10.05, 10.42], [10.6, 12]]);
  const words = [w('terza.', 8.3, 9.1), w('fine,', 10.34, 10.62), w('grazie', 10.8, 11.3), w('davvero', 11.3, 12)];
  assert.deepEqual(round(findWordlessCuts(words, options(levels, 12))), [[9.25, 9.9]]);
});

test('lone little words are not enough to say that somebody spoke', () => {
  assert.ok(!saysSomething([w('e', 0, 1), w('In', 1, 2)]));
  assert.ok(!saysSomething([w('[Musica]', 0, 1), w('ehm', 1, 2)]));
  assert.ok(saysSomething([w('Sì.', 0, 1)]));
  assert.ok(saysSomething([w('e', 0, 1), w('infine', 1, 2)]));
});

test('without any real word nothing is cut', () => {
  assert.deepEqual(findWordlessCuts([w('[Musica]', 0, 5)], options(levelsWithSound(5, [[0, 5]]), 5)), []);
});

test('measures the sound in a range', () => {
  const sound = { levels: levelsWithSound(4, [[1, 2]]), threshold: -50, frameSeconds: 0.01 };
  assert.ok(Math.abs(soundSeconds({ start: 0, end: 4 }, sound) - 1) < 0.02);
  assert.equal(soundSeconds({ start: 0, end: 4 }, { ...sound, threshold: null }), 4);
});

test('recognises the sentences Whisper makes up on noise', () => {
  const say = (text) => text.split(' ').map((word, i) => w(word, i, i + 1));
  ['Sottotitoli creati dalla comunità Amara.org', 'Sottotitoli e revisione a cura di QTSS', 'Grazie per la visione!', 'Grazie.', 'Musica'].forEach((text) => {
    assert.ok(isInvented(say(text)), text);
  });
  ['Grazie a Marco per il montaggio', 'aggiungere i sottotitoli in italiano', 'la musica giusta'].forEach((text) => {
    assert.ok(!isInvented(say(text)), text);
  });
});

const loud = (duration) => ({ levels: levelsWithSound(duration, [[0, duration]]), threshold: -50, duration, frameSeconds: 0.01, quietestPoint: () => null });

test('listens again to loud gaps and keeps the speech found there', async () => {
  const asked = [];
  const result = await recoverSkippedSpeech([w('ciao', 0, 0.5)], async (windows) => {
    asked.push(round(windows));
    return asked.length === 1 ? [w('frase', 0.7, 1.4), w('saltata', 1.4, 2)] : [];
  }, loud(2.4));
  assert.deepEqual(asked, [[[0.5, 2.4]]]);
  assert.deepEqual(result.map((word) => word.text), ['ciao', 'frase', 'saltata']);
});

test('a long gap without result is heard again in halves', async () => {
  const asked = [];
  const result = await recoverSkippedSpeech([w('ciao', 0, 0.5)], async (windows) => {
    asked.push(round(windows));
    return asked.length === 2 ? [w('eccomi', 6, 6.5), w('qui', 6.5, 6.8)] : [];
  }, loud(8.5));
  assert.deepEqual(asked[0], [[0.5, 8.5]]);
  assert.deepEqual(asked[1], [[0.5, 4.5], [4.5, 8.5]]);
  assert.deepEqual(result.map((word) => word.text), ['ciao', 'eccomi', 'qui']);
});

test('does not listen again to a hesitation it already knows', async () => {
  let calls = 0;
  const words = [w('ciao', 0, 0.5), w('uhm', 0.6, 2.3), w('tutti', 2.5, 3)];
  await recoverSkippedSpeech(words, async () => { calls += 1; return []; }, loud(3));
  assert.equal(calls, 0);
});

test('ignores invented sentences and silent gaps, and stops', async () => {
  let calls = 0;
  const invented = async (windows) => { calls += 1; return windows.map((range) => w('Grazie.', range.start, range.end)); };
  assert.equal((await recoverSkippedSpeech([w('ciao', 0, 0.5)], invented, loud(2.5))).length, 1);
  assert.equal(calls, 1);
  const silent = { ...loud(20), levels: levelsWithSound(20, [[0, 0.5]]) };
  await recoverSkippedSpeech([w('ciao', 0, 0.5)], invented, silent);
  assert.equal(calls, 1);
});
