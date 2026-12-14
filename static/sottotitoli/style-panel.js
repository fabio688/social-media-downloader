// "Aspetto" panel: font, colours, effect, size and uppercase for the captions. The choice is
// remembered in localStorage so a creator keeps the same look across videos.
import {
  DEFAULT_STYLE, EFFECTS, EFFECT_COLORS, FONTS, HIGHLIGHTS, HIGHLIGHT_COLORS, SIZES, TEXT_COLORS, normalizeStyle,
} from './caption-style.js';

const STORAGE_KEY = 'antea.captionStyle.v1';

export function loadSavedStyle() {
  try {
    return normalizeStyle(JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'));
  } catch {
    return normalizeStyle(DEFAULT_STYLE);
  }
}

function saveStyle(style) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(style));
  } catch {
    // Private browsing or storage disabled: the choice simply is not remembered.
  }
}

function radio(name, value, labelText, decorate) {
  const label = document.createElement('label');
  const input = Object.assign(document.createElement('input'), { type: 'radio', name, value });
  label.append(input);
  decorate(label);
  label.title = labelText;
  return { label, input };
}

function fontChoices(container) {
  const items = FONTS.map((font) => radio('captionFont', font.id, font.label, (label) => {
    label.className = 'font-chip';
    const sample = Object.assign(document.createElement('span'), { className: 'font-sample', textContent: 'Aa' });
    Object.assign(sample.style, { fontFamily: `"${font.family}", sans-serif`, fontWeight: String(font.weight) });
    label.append(sample, Object.assign(document.createElement('span'), { className: 'font-name', textContent: font.label }));
  }));
  container.replaceChildren(...items.map((item) => item.label));
  return items.map((item) => item.input);
}

function colorChoices(container, name, colors, customLabel) {
  const items = colors.map((color) => radio(name, color.hex, color.label, (label) => {
    label.className = 'swatch';
    const dot = Object.assign(document.createElement('span'), { className: 'swatch-dot' });
    dot.style.background = color.hex;
    label.append(dot, Object.assign(document.createElement('span'), { className: 'sr-only', textContent: color.label }));
  }));
  const custom = Object.assign(document.createElement('input'), { type: 'color', className: 'swatch-custom', title: customLabel });
  custom.setAttribute('aria-label', customLabel);
  container.replaceChildren(...items.map((item) => item.label), custom);
  return { radios: items.map((item) => item.input), custom };
}

function fillSelect(select, options) {
  select.replaceChildren(...options.map((option) => new Option(option.label, option.id)));
}

/**
 * @param {HTMLElement} root  the panel, containing the [data-*] placeholders from sottotitoli.html
 * @param {object} initialStyle
 * @param {(style: object) => void} onChange
 */
export function mountStylePanel(root, initialStyle, onChange) {
  const find = (selector) => root.querySelector(selector);
  const fonts = fontChoices(find('[data-choices="font"]'));
  const text = colorChoices(find('[data-choices="textColor"]'), 'captionTextColor', TEXT_COLORS, 'Colore del testo personalizzato');
  const effectColor = colorChoices(find('[data-choices="effectColor"]'), 'captionEffectColor', EFFECT_COLORS, 'Colore dell’effetto personalizzato');
  const highlightColor = colorChoices(find('[data-choices="highlightColor"]'), 'captionHighlightColor', HIGHLIGHT_COLORS, 'Colore dell’evidenziazione personalizzato');
  const highlight = find('[data-field="highlight"]');
  const highlightColorField = find('[data-field-group="highlightColor"]');
  const effect = find('[data-field="effect"]');
  const size = find('[data-field="size"]');
  const uppercase = find('[data-field="uppercase"]');
  const effectColorField = find('[data-field-group="effectColor"]');
  fillSelect(effect, EFFECTS);
  fillSelect(highlight, HIGHLIGHTS);
  fillSelect(size, SIZES);
  let style = normalizeStyle(initialStyle);

  function syncColors(group, value) {
    const preset = group.radios.find((input) => input.value === value);
    group.radios.forEach((input) => { input.checked = input === preset; });
    group.custom.value = value;
    group.custom.classList.toggle('is-selected', !preset);
  }

  function sync() {
    fonts.forEach((input) => { input.checked = input.value === style.font; });
    syncColors(text, style.textColor);
    syncColors(effectColor, style.effectColor);
    effect.value = style.effect;
    size.value = style.size;
    uppercase.checked = style.uppercase;
    effectColorField.hidden = style.effect === 'none';
    syncColors(highlightColor, style.highlightColor);
    highlight.value = style.highlight;
    highlightColorField.hidden = style.highlight === 'none';
  }

  function update(patch) {
    style = normalizeStyle({ ...style, ...patch });
    saveStyle(style);
    sync();
    onChange(style);
  }

  fonts.forEach((input) => input.addEventListener('change', () => update({ font: input.value })));
  text.radios.forEach((input) => input.addEventListener('change', () => update({ textColor: input.value })));
  effectColor.radios.forEach((input) => input.addEventListener('change', () => update({ effectColor: input.value })));
  text.custom.addEventListener('input', () => update({ textColor: text.custom.value }));
  effectColor.custom.addEventListener('input', () => update({ effectColor: effectColor.custom.value }));
  effect.addEventListener('change', () => update({ effect: effect.value }));
  highlight.addEventListener('change', () => update({ highlight: highlight.value }));
  highlightColor.radios.forEach((input) => input.addEventListener('change', () => update({ highlightColor: input.value })));
  highlightColor.custom.addEventListener('input', () => update({ highlightColor: highlightColor.custom.value }));
  size.addEventListener('change', () => update({ size: size.value }));
  uppercase.addEventListener('change', () => update({ uppercase: uppercase.checked }));
  find('[data-action="reset"]').addEventListener('click', () => update(DEFAULT_STYLE));
  sync();
}
