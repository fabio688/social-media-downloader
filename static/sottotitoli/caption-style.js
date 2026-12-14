// Caption appearance (font, colours, effect, size) shared by the live preview and the burned-in
// video, so what the user sees in the editor is exactly what ends up in the exported file.

export const FONTS = Object.freeze([
  { id: 'dm-sans', label: 'Classico', family: 'DM Sans', weight: 700 },
  { id: 'montserrat', label: 'Montserrat', family: 'Montserrat', weight: 800 },
  { id: 'poppins', label: 'Poppins', family: 'Poppins', weight: 700 },
  { id: 'anton', label: 'Anton', family: 'Anton', weight: 400 },
  { id: 'bebas', label: 'Bebas', family: 'Bebas Neue', weight: 400 },
  { id: 'marker', label: 'Pennarello', family: 'Permanent Marker', weight: 400 },
]);

export const TEXT_COLORS = Object.freeze([
  { hex: '#ffffff', label: 'Bianco' },
  { hex: '#ffe14d', label: 'Giallo' },
  { hex: '#a3ff3c', label: 'Verde lime' },
  { hex: '#4fc3ff', label: 'Azzurro' },
  { hex: '#ff5ca8', label: 'Rosa' },
  { hex: '#111111', label: 'Nero' },
]);

export const EFFECT_COLORS = Object.freeze([
  { hex: '#000000', label: 'Nero' },
  { hex: '#ffffff', label: 'Bianco' },
  { hex: '#1769e0', label: 'Blu' },
  { hex: '#e0242b', label: 'Rosso' },
  { hex: '#ffd400', label: 'Giallo' },
  { hex: '#7b3fe4', label: 'Viola' },
]);

export const EFFECTS = Object.freeze([
  { id: 'outline', label: 'Contorno' },
  { id: 'box', label: 'Riquadro' },
  { id: 'shadow', label: 'Ombra' },
  { id: 'none', label: 'Nessuno' },
]);

export const SIZES = Object.freeze([
  { id: 'small', label: 'Piccolo', scale: 0.8 },
  { id: 'medium', label: 'Medio', scale: 1 },
  { id: 'large', label: 'Grande', scale: 1.25 },
]);

export const HIGHLIGHTS = Object.freeze([
  { id: 'color', label: 'Colore parola' },
  { id: 'box', label: 'Sfondo parola' },
  { id: 'none', label: 'Nessuna' },
]);

export const HIGHLIGHT_COLORS = Object.freeze([
  { hex: '#ffe14d', label: 'Giallo' },
  { hex: '#a3ff3c', label: 'Verde lime' },
  { hex: '#4fc3ff', label: 'Azzurro' },
  { hex: '#ff5ca8', label: 'Rosa' },
  { hex: '#ff8a00', label: 'Arancione' },
  { hex: '#7b3fe4', label: 'Viola' },
]);

export const DEFAULT_STYLE = Object.freeze({
  font: 'dm-sans', textColor: '#ffffff', effect: 'outline', effectColor: '#000000', size: 'medium', uppercase: false,
  highlight: 'color', highlightColor: '#ffe14d',
});

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const LINE_HEIGHT = 1.18;
const MAX_LINE_WIDTH = 0.84;
const BOX_ALPHA = 0.88;
// Lower-middle of the frame: above the buttons Instagram/TikTok overlay on reels.
const CENTER_Y_PORTRAIT = 0.7;
const CENTER_Y_LANDSCAPE = 0.86;

const hasId = (options, id) => options.some((option) => option.id === id);
const pickColor = (value, fallback) => (typeof value === 'string' && HEX_COLOR.test(value) ? value.toLowerCase() : fallback);

/** Returns a complete, validated style: unknown or malformed values fall back to the defaults. */
export function normalizeStyle(input) {
  const raw = input && typeof input === 'object' ? input : {};
  return Object.freeze({
    font: hasId(FONTS, raw.font) ? raw.font : DEFAULT_STYLE.font,
    textColor: pickColor(raw.textColor, DEFAULT_STYLE.textColor),
    effect: hasId(EFFECTS, raw.effect) ? raw.effect : DEFAULT_STYLE.effect,
    effectColor: pickColor(raw.effectColor, DEFAULT_STYLE.effectColor),
    size: hasId(SIZES, raw.size) ? raw.size : DEFAULT_STYLE.size,
    uppercase: raw.uppercase === true,
    highlight: hasId(HIGHLIGHTS, raw.highlight) ? raw.highlight : DEFAULT_STYLE.highlight,
    highlightColor: pickColor(raw.highlightColor, DEFAULT_STYLE.highlightColor),
  });
}

export function fontFor(style) {
  return FONTS.find((font) => font.id === style.font) || FONTS[0];
}

export function fontString(style, px) {
  const font = fontFor(style);
  return `${font.weight} ${px}px "${font.family}", sans-serif`;
}

export function fontSizeFor(style, width, height) {
  const base = height > width ? width * 0.068 : height * 0.06;
  const scale = SIZES.find((size) => size.id === style.size)?.scale || 1;
  return Math.round(base * scale);
}

export function captionText(text, style) {
  return style.uppercase ? text.toLocaleUpperCase('it-IT') : text;
}

export function withAlpha(hex, alpha) {
  const value = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(value >> 16) & 255},${(value >> 8) & 255},${value & 255},${alpha})`;
}

/** Splits text into lines that fit maxWidth; each line is its list of words. */
function wrapToWidth(ctx, text, maxWidth) {
  const lines = [];
  for (const paragraph of text.split('\n')) {
    let line = [];
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = [...line, word];
      if (line.length && ctx.measureText(candidate.join(' ')).width > maxWidth) {
        lines.push(line);
        line = [word];
      } else {
        line = candidate;
      }
    }
    if (line.length) lines.push(line);
  }
  return lines;
}

/** Where the word with the given index sits, across all rows, or null. */
function locateWord(ctx, rows, wordIndex) {
  let first = 0;
  for (const row of rows) {
    const local = wordIndex - first;
    first += row.words.length;
    if (local < 0 || local >= row.words.length) continue;
    const prefix = row.words.slice(0, local).join(' ');
    const left = row.x - ctx.measureText(row.text).width / 2 + (local ? ctx.measureText(`${prefix} `).width : 0);
    const text = row.words[local];
    return { text, left, width: ctx.measureText(text).width, y: row.y };
  }
  return null;
}

function drawHighlightBox(ctx, word, fontSize, lineHeight, style) {
  const padX = fontSize * 0.16;
  const height = lineHeight * 0.94;
  ctx.fillStyle = style.highlightColor;
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') ctx.roundRect(word.left - padX, word.y - height / 2, word.width + padX * 2, height, fontSize * 0.22);
  else ctx.rect(word.left - padX, word.y - height / 2, word.width + padX * 2, height);
  ctx.fill();
}

/** Repaints the active word in the highlight colour, exactly over its place in the line. */
function drawHighlightColor(ctx, word, style) {
  ctx.shadowColor = 'transparent';
  ctx.textAlign = 'left';
  ctx.fillStyle = style.highlightColor;
  ctx.fillText(word.text, word.left, word.y);
}

function drawBoxes(ctx, rows, fontSize, lineHeight, style) {
  const padX = fontSize * 0.35;
  ctx.fillStyle = withAlpha(style.effectColor, BOX_ALPHA);
  for (const { text, x, y } of rows) {
    const width = ctx.measureText(text).width + padX * 2;
    ctx.beginPath();
    // roundRect is missing in Safari < 16 and Firefox < 112: square corners there.
    if (typeof ctx.roundRect === 'function') ctx.roundRect(x - width / 2, y - lineHeight / 2, width, lineHeight, fontSize * 0.2);
    else ctx.rect(x - width / 2, y - lineHeight / 2, width, lineHeight);
    ctx.fill();
  }
}

function drawTexts(ctx, rows, fontSize, style) {
  if (style.effect === 'shadow') {
    ctx.shadowColor = withAlpha(style.effectColor, 0.9);
    ctx.shadowBlur = fontSize * 0.35;
    ctx.shadowOffsetY = fontSize * 0.06;
  }
  if (style.effect === 'outline') {
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(2, fontSize * 0.16);
    ctx.strokeStyle = style.effectColor;
  }
  ctx.fillStyle = style.textColor;
  for (const { text, x, y } of rows) {
    if (style.effect === 'outline') ctx.strokeText(text, x, y);
    ctx.fillText(text, x, y);
  }
}

/**
 * Draws one cue on a frame of the given size, centred in the lower-middle area.
 * activeWord is the index of the spoken word (see activeWordIndex in cues.js), or -1.
 */
export function drawCaption(ctx, rawText, width, height, rawStyle, activeWord = -1) {
  const style = normalizeStyle(rawStyle);
  const text = captionText(rawText || '', style);
  if (!text.trim()) return;
  const fontSize = fontSizeFor(style, width, height);
  const lineHeight = fontSize * LINE_HEIGHT;
  ctx.save();
  ctx.font = fontString(style, fontSize);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const lines = wrapToWidth(ctx, text, width * MAX_LINE_WIDTH);
  const centerY = height * (height > width ? CENTER_Y_PORTRAIT : CENTER_Y_LANDSCAPE);
  const firstY = centerY - ((lines.length - 1) * lineHeight) / 2;
  const rows = lines.map((words, index) => ({ words, text: words.join(' '), x: width / 2, y: firstY + index * lineHeight }));
  const spoken = style.highlight === 'none' || activeWord < 0 ? null : locateWord(ctx, rows, activeWord);
  if (style.effect === 'box') drawBoxes(ctx, rows, fontSize, lineHeight, style);
  if (spoken && style.highlight === 'box') drawHighlightBox(ctx, spoken, fontSize, lineHeight, style);
  drawTexts(ctx, rows, fontSize, style);
  if (spoken && style.highlight === 'color') drawHighlightColor(ctx, spoken, style);
  ctx.restore();
}
