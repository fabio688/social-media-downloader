// "Taglia pause" UI: reads the audio, finds the pauses, previews the video without them and
// exports the compacted video. Everything runs in the browser.
import { decodeAudio, download, pickRecorderFormat, scheduleFrame } from '../shared/media.js';
import {
  MARGIN_PRESETS, PAUSE_PRESETS, autoThreshold, computeLevels, extendWithSilence, findCuts, keepSegments, skipTarget, totalLength,
} from './silence.js';
import { renderCompactedVideo } from './render.js';
import { createTimeline } from './timeline.js';

// Loudness analysis needs no detail above speech frequencies: a low rate keeps memory small.
const SAMPLE_RATE = 16000;
const MAX_FILE_BYTES = 600 * 1024 * 1024;
const MAX_DURATION_S = 20 * 60;

const $ = (id) => document.getElementById(id);
const els = {
  file: $('videoFile'), dropzone: $('dropzone'), dropzoneText: $('dropzoneText'), dropzoneHint: $('dropzoneHint'),
  pauses: $('pauses'), margin: $('margin'), progress: $('progress'), progressBar: $('progressBar'), status: $('status'),
  editor: $('editor'), preview: $('preview'), timeline: $('timeline'), skip: $('skipPauses'),
  original: $('statOriginal'), compacted: $('statCompacted'), saved: $('statSaved'), cutCount: $('statCuts'),
  export: $('exportBtn'),
};

let state = { file: null, levels: null, threshold: null, duration: 0, cuts: [], busy: false, previewUrl: '' };

function setState(patch) {
  state = { ...state, ...patch };
}

function setStatus(text, type = 'info') {
  els.status.textContent = text || '';
  els.status.className = 'status' + (text ? ` ${type}` : '');
}

function setProgress(ratio) {
  els.progress.hidden = ratio === null;
  els.progress.classList.toggle('is-indeterminate', ratio === 'indeterminate');
  if (typeof ratio === 'number') els.progressBar.style.transform = `scaleX(${Math.max(0, Math.min(1, ratio))})`;
}

function setBusy(busy) {
  setState({ busy });
  els.export.disabled = busy || !state.cuts.length;
  els.export.classList.toggle('is-loading', busy && !els.editor.hidden);
  [els.file, els.pauses, els.margin].forEach((el) => { el.disabled = busy; });
}

function formatBytes(bytes) {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

function formatClock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function formatSaved(seconds) {
  return seconds < 60 ? `${Math.round(seconds)} s` : formatClock(seconds);
}

function baseName() {
  return (state.file?.name || 'video').replace(/\.[^.]+$/, '').replace(/[^\w\-]+/g, '-').slice(0, 60) || 'video';
}

const timeline = createTimeline(els.timeline, {
  getData: () => ({ levels: state.levels, cuts: state.cuts, duration: state.duration }),
  getTime: () => els.preview.currentTime || 0,
  onSeek: (time) => { els.preview.currentTime = time; timeline.draw(); },
});

function recomputeCuts() {
  if (!state.levels) return;
  const cuts = findCuts(state.levels, {
    threshold: state.threshold,
    minSilence: PAUSE_PRESETS[els.pauses.value].minSilence,
    padding: MARGIN_PRESETS[els.margin.value].padding,
    duration: state.duration,
  });
  setState({ cuts });
  renderSummary();
  timeline.draw();
}

function renderSummary() {
  const kept = totalLength(keepSegments(state.cuts, state.duration));
  const saved = state.duration - kept;
  els.original.textContent = formatClock(state.duration);
  els.compacted.textContent = formatClock(kept);
  els.saved.textContent = state.cuts.length ? `${formatSaved(saved)} (−${Math.round((saved / state.duration) * 100)}%)` : '0 s';
  els.cutCount.textContent = String(state.cuts.length);
  els.export.disabled = state.busy || !state.cuts.length;
  if (state.threshold === null) {
    setStatus('Il volume resta uguale dall’inizio alla fine: non riesco a distinguere le pause dal parlato (c’è musica di sottofondo?).', 'error');
  } else if (!state.cuts.length) {
    setStatus('Con queste impostazioni non ci sono pause da tagliare. Prova «Tutte, ritmo serrato».', 'info');
  } else {
    setStatus('Pause trovate. Guarda l’anteprima: salta già le parti tagliate.', 'info');
  }
}

function chooseFile(file) {
  if (!file || state.busy) return;
  if (!/^video\//.test(file.type) && !/\.(mp4|mov|m4v|webm|mkv)$/i.test(file.name)) {
    setStatus('Il file scelto non sembra un video.', 'error');
    return;
  }
  if (file.size > MAX_FILE_BYTES) {
    setStatus(`Il file è troppo grande (${formatBytes(file.size)}). Il limite è ${formatBytes(MAX_FILE_BYTES)}.`, 'error');
    return;
  }
  setState({ file, levels: null, threshold: null, duration: 0, cuts: [] });
  els.dropzone.classList.add('has-file');
  els.dropzoneText.textContent = file.name;
  els.dropzoneHint.textContent = `${formatBytes(file.size)} · tocca per cambiare file`;
  els.editor.hidden = true;
  analyse();
}

async function analyse() {
  setBusy(true);
  setProgress('indeterminate');
  setStatus('Ascolto l’audio e cerco le pause...');
  try {
    const { audio, duration } = await decodeAudio(state.file, SAMPLE_RATE);
    if (duration > MAX_DURATION_S) throw new Error(`Il video dura ${formatClock(duration)}: il limite gratuito è ${MAX_DURATION_S / 60} minuti.`);
    const levels = computeLevels(audio, SAMPLE_RATE);
    setState({ levels, threshold: autoThreshold(levels), duration });
    showEditor();
    recomputeCuts();
  } catch (error) {
    setStatus(error.message || 'Non sono riuscito ad analizzare il video.', 'error');
  } finally {
    setProgress(null);
    setBusy(false);
  }
}

function showEditor() {
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  const previewUrl = URL.createObjectURL(state.file);
  setState({ previewUrl });
  els.preview.src = previewUrl;
  els.editor.hidden = false;
  els.export.hidden = !pickRecorderFormat();
  timeline.draw();
  els.editor.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}

/** The video track can outlast the audio: that silent tail is a pause like any other. */
function fitToVideoLength() {
  const videoDuration = els.preview.duration;
  if (!state.levels || !Number.isFinite(videoDuration) || videoDuration <= state.duration) return;
  setState({ levels: extendWithSilence(state.levels, videoDuration), duration: videoDuration });
  recomputeCuts();
}

/** While the preview plays, jump over every cut so it sounds like the exported video. */
function followPreview() {
  if (els.preview.paused) return;
  const target = els.skip.checked ? skipTarget(state.cuts, els.preview.currentTime) : null;
  if (target !== null) els.preview.currentTime = Math.min(target, state.duration);
  timeline.draw();
  scheduleFrame(els.preview, followPreview);
}

async function exportVideo() {
  if (state.busy || !state.cuts.length) return;
  setBusy(true);
  setProgress(0);
  setStatus('Creo il video senza pause: tieni la pagina aperta e in primo piano...');
  els.preview.pause();
  try {
    const { blob, extension } = await renderCompactedVideo({
      file: state.file,
      keeps: keepSegments(state.cuts, state.duration),
      onProgress: (ratio) => setProgress(ratio),
    });
    download(blob, `${baseName()}-senza-pause.${extension}`);
    setStatus(extension === 'mp4' ? 'Video pronto e scaricato.' : 'Video pronto e scaricato in formato WebM (il tuo browser non registra MP4).', 'info');
  } catch (error) {
    setStatus(error.message || 'Non sono riuscito a creare il video.', 'error');
  } finally {
    setProgress(null);
    setBusy(false);
  }
}

function fillSelect(select, presets, selected) {
  const options = Object.entries(presets).map(([value, preset]) => Object.assign(document.createElement('option'), { value, textContent: preset.label, selected: value === selected }));
  select.replaceChildren(...options);
}

fillSelect(els.pauses, PAUSE_PRESETS, 'normal');
fillSelect(els.margin, MARGIN_PRESETS, 'normal');
els.file.addEventListener('change', () => chooseFile(els.file.files?.[0]));
['dragenter', 'dragover'].forEach((name) => els.dropzone.addEventListener(name, (event) => {
  event.preventDefault();
  els.dropzone.classList.add('is-dragging');
}));
['dragleave', 'drop'].forEach((name) => els.dropzone.addEventListener(name, () => els.dropzone.classList.remove('is-dragging')));
els.dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  chooseFile(event.dataTransfer?.files?.[0]);
});
[els.pauses, els.margin].forEach((select) => select.addEventListener('change', recomputeCuts));
els.preview.addEventListener('play', () => scheduleFrame(els.preview, followPreview));
els.preview.addEventListener('loadedmetadata', fitToVideoLength);
['seeked', 'pause', 'loadedmetadata'].forEach((name) => els.preview.addEventListener(name, () => timeline.draw()));
els.export.addEventListener('click', exportVideo);
