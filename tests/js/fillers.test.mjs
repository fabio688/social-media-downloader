import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findHesitationCuts, isFillerWord, mergeCuts, quietestPoint,
} from '../../static/taglia-pause/fillers.js';

const w = (text, start, end) => ({ text, start, end });
const rounded = (cuts) => cuts.map((cut) => ({ start: Math.round(cut.start * 1000) / 1000, end: Math.round(cut.end * 1000) / 1000 }));

// Real output of whisper-base (prompted) on a clip with hesitations at 2.18-2.84, 4.64-5.29
// and 6.77-7.56 seconds.
const TRANSCRIPT = [
  w(' video,', 1.86, 2.16), w(' ehm,', 2.34, 2.80), w(' in', 3.0, 3.18), w(' modo', 3.18, 3.38),
  w(' semplice,', 4.08, 4.66), w(' mmm,', 4.92, 5.28), w(' la', 5.40, 5.62),
  w(' fare,', 6.40, 6.74), w(' e', 6.90, 7.12), w(' eh,', 7.12, 7.50), w(' è', 7.68, 7.78), w(' tagliare', 7.78, 8.14),
];

test('recognises hesitation sounds but not real Italian words', () => {
  ['ehm,', 'Ehmm', 'em', 'eh', 'ehh', 'uhm', 'um', 'uh', 'mm', 'mmm…', 'hmm', 'ah', 'ahm', 'èmm.'].forEach((word) => {
    assert.ok(isFillerWord(word), word);
  });
  ['e', 'è', 'ha', 'un', 'ma', 'mi', 'me', 'hanno', 'umano', 'eh?ma'].forEach((word) => {
    assert.ok(!isFillerWord(word), word);
  });
});

test('cuts each hesitation up to the neighbouring words minus the margin', () => {
  const cuts = findHesitationCuts(TRANSCRIPT, { padding: 0.1, duration: 9 });
  assert.equal(cuts.length, 3);
  const [first, second, third] = cuts;
  assert.ok(Math.abs(first.start - 2.26) < 1e-9 && Math.abs(first.end - 2.9) < 1e-9, JSON.stringify(first));
  assert.ok(Math.abs(second.start - 4.76) < 1e-9 && Math.abs(second.end - 5.3) < 1e-9, JSON.stringify(second));
  // A single "e" before the "eh" may be a real "and": it stays, as does the "è" after it.
  assert.ok(Math.abs(third.start - 7.22) < 1e-9 && Math.abs(third.end - 7.58) < 1e-9, JSON.stringify(third));
});

test('joins a run of "e" and the filler right after it into one cut', () => {
  const words = [w('fare', 0, 0.5), w('e', 0.6, 0.8), w('e', 0.8, 1), w('ehm', 1, 1.4), w('poi', 1.6, 2)];
  assert.deepEqual(findHesitationCuts(words, { padding: 0, duration: 2 }), [{ start: 0.5, end: 1.6 }]);
});

test('a run of "e e e" is a hesitation, a single "e" is a word', () => {
  const words = [w('video', 0, 0.5), w('e', 0.7, 0.9), w('e', 0.9, 1.1), w('e,', 1.1, 1.3), w('infine', 1.5, 2)];
  assert.deepEqual(findHesitationCuts(words, { padding: 0, duration: 2 }), [{ start: 0.5, end: 1.5 }]);
  const sentence = [w('pane', 0, 0.4), w('e', 0.5, 0.6), w('burro', 0.7, 1)];
  assert.deepEqual(findHesitationCuts(sentence, { padding: 0, duration: 1 }), []);
  // "e è" can be a held "e" followed by the verb "è": both stay.
  const verb = [w('fare', 0, 0.4), w('e', 0.5, 0.7), w('è', 0.8, 0.9), w('tagliare', 0.9, 1.3)];
  assert.deepEqual(findHesitationCuts(verb, { padding: 0, duration: 1.3 }), []);
});

test('a repeated function word is a false start: only the last one stays', () => {
  const words = [w('il', 0, 0.2), w('il', 0.2, 0.5), w('il', 0.6, 0.7), w('montaggio', 0.7, 1.2)];
  assert.deepEqual(findHesitationCuts(words, { padding: 0.1, duration: 2 }), [{ start: 0, end: 0.6 }]);
  const pair = [w('so', 0, 0.2), w('che', 0.3, 0.5), w('il', 0.5, 0.6), w('che', 0.9, 1.1), w('il', 1.1, 1.2), w('video', 1.2, 1.5)];
  assert.deepEqual(findHesitationCuts(pair, { padding: 0.1, duration: 2 }), [{ start: 0.2, end: 0.9 }]);
});

test('a word broken off is cut, words repeated on purpose stay', () => {
  const broken = [w('il', 0, 0.2), w('mon-', 0.2, 0.5), w('montaggio', 0.6, 1.2)];
  assert.deepEqual(findHesitationCuts(broken, { padding: 0.1, duration: 2 }), [{ start: 0.2, end: 0.6 }]);
  for (const word of ['molto', 'no', 'piano']) {
    assert.deepEqual(findHesitationCuts([w(word, 0, 0.4), w(word, 0.4, 0.8), w('bello', 0.8, 1.2)], { padding: 0, duration: 2 }), [], word);
  }
  const sentences = [w('questa.', 0, 0.4), w('Questa', 0.8, 1.2), w('invece', 1.2, 1.5)];
  assert.deepEqual(findHesitationCuts(sentences, { padding: 0, duration: 2 }), []);
});

test('never reaches more than a second past the hesitation', () => {
  const words = [w('ciao', 0, 0.5), w('ehm', 5, 5.5), w('allora', 9, 9.5)];
  assert.deepEqual(rounded(findHesitationCuts(words, { padding: 0.1, duration: 10 })), [{ start: 4, end: 6.5 }]);
});

test('hesitations at the very start and end reach the file edges', () => {
  const words = [w('ehm', 0.2, 0.6), w('ciao', 0.8, 1.2), w('uhm', 1.4, 1.7)];
  assert.deepEqual(rounded(findHesitationCuts(words, { padding: 0.1, duration: 2 })), [{ start: 0, end: 0.7 }, { start: 1.3, end: 2 }]);
});

test('ignores hesitations where the model got stuck repeating itself', () => {
  const loop = Array.from({ length: 8 }, (_, i) => w('è', 28 + i * 0.01, 28 + i * 0.01));
  const words = [w('video', 27, 27.5), ...loop, w('ehm', 28.05, 28.3), w('fine', 29, 29.4)];
  assert.deepEqual(findHesitationCuts(words, { padding: 0.1, duration: 30 }), []);
});

test('drops words the model placed after the end of the audio', () => {
  const words = [w('ciao', 0, 0.5), w('ehm', 12, 12.5)];
  assert.deepEqual(findHesitationCuts(words, { padding: 0.1, duration: 10 }), []);
});

test('merges overlapping and touching cuts from both detectors', () => {
  const silence = [{ start: 0, end: 1 }, { start: 3, end: 4 }];
  const hesitations = [{ start: 0.9, end: 1.5 }, { start: 4.02, end: 4.5 }, { start: 6, end: 6.5 }];
  assert.deepEqual(mergeCuts(silence, hesitations), [{ start: 0, end: 1.5 }, { start: 3, end: 4.5 }, { start: 6, end: 6.5 }]);
  assert.deepEqual(mergeCuts([], []), []);
});

// Loudness per 10 ms frame: -20 dB where something is heard, -70 dB elsewhere.
function levelsWithSound(seconds, sounds) {
  return Float32Array.from({ length: Math.round(seconds * 100) }, (_, i) => (
    sounds.some(([from, to]) => i / 100 >= from && i / 100 < to) ? -20 : -70));
}

test('finds the middle of the quietest stretch', () => {
  const levels = levelsWithSound(3, [[0, 1], [1.4, 3]]);
  assert.ok(Math.abs(quietestPoint(levels, 0.8, 1.6, 0.01) - 1.2) < 1e-9);
  assert.equal(quietestPoint(null, 0, 1, 0.01), null);
  assert.equal(quietestPoint(levels, 1, 1.005, 0.01), null);
});

test('with levels, each side of the cut lands in the dip between word and hesitation', () => {
  // "video" until 2.20 s, the hesitation really starts at 2.26 s (the model says 2.34) and
  // ends at 2.84 s, "in" starts at 3.00 s.
  const levels = levelsWithSound(4, [[1.5, 2.2], [2.26, 2.84], [3.0, 3.4]]);
  const words = [w('video,', 1.86, 2.16), w('ehm,', 2.34, 2.80), w('in', 3.0, 3.18)];
  const [cut] = findHesitationCuts(words, { padding: 0.15, duration: 4, levels, frameSeconds: 0.01 });
  assert.ok(cut.start >= 2.2 && cut.start <= 2.26, `start ${cut.start}`);
  assert.ok(cut.end >= 2.84 && cut.end <= 3.0, `end ${cut.end}`);
});
