// Run with: node --test tests/js/
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STYLE, EFFECTS, FONTS, HIGHLIGHTS, SIZES, captionText, drawCaption, fontSizeFor, fontString, normalizeStyle, withAlpha,
} from '../../static/sottotitoli/caption-style.js';

/** Minimal 2D context that records draw calls; every glyph is half the font size wide. */
function fakeContext() {
  const calls = [];
  const ctx = {
    calls,
    font: '',
    save() {}, restore() {}, beginPath() {},
    measureText(text) {
      const px = Number(/(\d+(?:\.\d+)?)px/.exec(ctx.font)?.[1] || 10);
      return { width: text.length * px * 0.5 };
    },
    fillText(text, x, y) { calls.push({ op: 'fillText', text, x, y, fillStyle: ctx.fillStyle, shadowColor: ctx.shadowColor }); },
    strokeText(text, x, y) { calls.push({ op: 'strokeText', text, x, y, strokeStyle: ctx.strokeStyle }); },
    roundRect(x, y, w, h) { calls.push({ op: 'roundRect', x, y, w, h }); },
    fill() { calls.push({ op: 'fill', fillStyle: ctx.fillStyle }); },
  };
  return ctx;
}

test('normalizeStyle fills in defaults for a missing or empty style', () => {
  assert.deepEqual(normalizeStyle(), DEFAULT_STYLE);
  assert.deepEqual(normalizeStyle({}), DEFAULT_STYLE);
  assert.deepEqual(normalizeStyle(null), DEFAULT_STYLE);
});

test('normalizeStyle keeps valid choices and lower-cases colours', () => {
  const style = normalizeStyle({
    font: 'anton', textColor: '#FFE14D', effect: 'box', effectColor: '#1769E0', size: 'large', uppercase: true,
    highlight: 'box', highlightColor: '#7B3FE4',
  });
  assert.deepEqual(style, {
    font: 'anton', textColor: '#ffe14d', effect: 'box', effectColor: '#1769e0', size: 'large', uppercase: true,
    highlight: 'box', highlightColor: '#7b3fe4',
  });
});

test('normalizeStyle rejects unknown values instead of passing them to the canvas', () => {
  const style = normalizeStyle({
    font: 'Comic Sans', textColor: 'red; background:url(x)', effect: 'glow', effectColor: '#12', size: 'huge', uppercase: 'yes',
    highlight: 'blink', highlightColor: 'yellow',
  });
  assert.deepEqual(style, DEFAULT_STYLE);
});

test('every font, effect and size option has an id and an Italian label', () => {
  for (const option of [...FONTS, ...EFFECTS, ...SIZES, ...HIGHLIGHTS]) {
    assert.match(option.id, /^[a-z-]+$/);
    assert.ok(option.label.length > 1);
  }
  assert.ok(FONTS.some((font) => font.id === DEFAULT_STYLE.font));
});

test('fontString quotes the family so names with spaces work on canvas', () => {
  assert.equal(fontString(normalizeStyle({ font: 'bebas' }), 40), '400 40px "Bebas Neue", sans-serif');
  assert.equal(fontString(DEFAULT_STYLE, 40), '700 40px "DM Sans", sans-serif');
});

test('font size follows the frame and the size option', () => {
  const portrait = fontSizeFor(DEFAULT_STYLE, 1080, 1920);
  const landscape = fontSizeFor(DEFAULT_STYLE, 1920, 1080);
  assert.equal(portrait, Math.round(1080 * 0.068));
  assert.equal(landscape, Math.round(1080 * 0.06));
  assert.ok(fontSizeFor(normalizeStyle({ size: 'large' }), 1080, 1920) > portrait);
  assert.ok(fontSizeFor(normalizeStyle({ size: 'small' }), 1080, 1920) < portrait);
});

test('captionText applies uppercase only when asked, keeping Italian accents', () => {
  assert.equal(captionText('perché è così', DEFAULT_STYLE), 'perché è così');
  assert.equal(captionText('perché è così', normalizeStyle({ uppercase: true })), 'PERCHÉ È COSÌ');
});

test('withAlpha turns a hex colour into rgba', () => {
  assert.equal(withAlpha('#1769e0', 0.5), 'rgba(23,105,224,0.5)');
});

test('drawCaption draws nothing for an empty cue', () => {
  const ctx = fakeContext();
  drawCaption(ctx, '   ', 1080, 1920, DEFAULT_STYLE);
  assert.deepEqual(ctx.calls, []);
});

test('outline effect strokes in the effect colour, then fills in the text colour', () => {
  const ctx = fakeContext();
  drawCaption(ctx, 'Ciao a tutti', 1080, 1920, normalizeStyle({ textColor: '#ffe14d', effectColor: '#1769e0' }));
  // No active word given: no highlight pass.
  assert.deepEqual(ctx.calls.map((call) => call.op), ['strokeText', 'fillText']);
  assert.equal(ctx.calls[0].strokeStyle, '#1769e0');
  assert.equal(ctx.calls[1].fillStyle, '#ffe14d');
  assert.equal(ctx.calls[1].x, 540);
});

test('box effect paints every background before any text, so lines do not cover each other', () => {
  const ctx = fakeContext();
  const text = 'una frase abbastanza lunga da andare per forza su due righe nel riquadro';
  drawCaption(ctx, text, 1080, 1920, normalizeStyle({ effect: 'box', effectColor: '#000000' }));
  const ops = ctx.calls.map((call) => call.op);
  const firstText = ops.indexOf('fillText');
  assert.ok(ops.filter((op) => op === 'fillText').length >= 2);
  assert.ok(ops.slice(firstText).every((op) => op === 'fillText'));
  assert.ok(ops.slice(0, firstText).includes('roundRect'));
  assert.equal(ctx.calls.find((call) => call.op === 'fill').fillStyle, 'rgba(0,0,0,0.88)');
});

test('shadow effect fills with a shadow and no stroke', () => {
  const ctx = fakeContext();
  drawCaption(ctx, 'Ciao', 1080, 1920, normalizeStyle({ effect: 'shadow', effectColor: '#000000' }));
  assert.deepEqual(ctx.calls.map((call) => call.op), ['fillText']);
  assert.match(ctx.calls[0].shadowColor, /^rgba\(0,0,0,/);
});

test('lines wrap inside 84% of the frame width', () => {
  const ctx = fakeContext();
  drawCaption(ctx, 'parola '.repeat(30).trim(), 1080, 1920, DEFAULT_STYLE);
  const lines = ctx.calls.filter((call) => call.op === 'fillText');
  assert.ok(lines.length > 1);
  for (const line of lines) assert.ok(ctx.measureText(line.text).width <= 1080 * 0.84, line.text);
});

test('the default style highlights the spoken word in yellow', () => {
  assert.equal(DEFAULT_STYLE.highlight, 'color');
  assert.equal(DEFAULT_STYLE.highlightColor, '#ffe14d');
});

test('colour highlight repaints only the active word, in the highlight colour, at its place in the line', () => {
  const ctx = fakeContext();
  drawCaption(ctx, 'uno due tre', 1080, 1920, normalizeStyle({ highlightColor: '#a3ff3c' }), 1);
  const fills = ctx.calls.filter((call) => call.op === 'fillText');
  assert.equal(fills.length, 2);
  assert.equal(fills[0].text, 'uno due tre');
  const word = fills[1];
  assert.equal(word.text, 'due');
  assert.equal(word.fillStyle, '#a3ff3c');
  // Line is centred at 540: it starts at 540 - width/2; "due" starts after "uno ".
  const px = fontSizeFor(DEFAULT_STYLE, 1080, 1920) * 0.5;
  assert.equal(word.x, 540 - (11 * px) / 2 + 4 * px);
});

test('the word index runs across wrapped lines', () => {
  const ctx = fakeContext();
  const text = 'parola '.repeat(29) + 'ultima';
  drawCaption(ctx, text, 1080, 1920, DEFAULT_STYLE, 29);
  const fills = ctx.calls.filter((call) => call.op === 'fillText');
  const last = fills[fills.length - 1];
  assert.equal(last.text, 'ultima');
  assert.equal(last.fillStyle, DEFAULT_STYLE.highlightColor);
  assert.equal(last.y, fills[fills.length - 2].y);
});

test('background highlight puts a pill behind the active word and keeps the text colour', () => {
  const ctx = fakeContext();
  drawCaption(ctx, 'uno due', 1080, 1920, normalizeStyle({ highlight: 'box', highlightColor: '#7b3fe4', effect: 'none' }), 0);
  const ops = ctx.calls.map((call) => call.op);
  assert.deepEqual(ops, ['roundRect', 'fill', 'fillText']);
  assert.equal(ctx.calls[1].fillStyle, '#7b3fe4');
  assert.equal(ctx.calls[2].fillStyle, DEFAULT_STYLE.textColor);
});

test('no highlight when it is switched off or the index is out of range', () => {
  for (const [style, index] of [[normalizeStyle({ highlight: 'none' }), 0], [DEFAULT_STYLE, 9], [DEFAULT_STYLE, -1]]) {
    const ctx = fakeContext();
    drawCaption(ctx, 'uno due', 1080, 1920, style, index);
    assert.equal(ctx.calls.filter((call) => call.op === 'fillText').length, 1);
  }
});
