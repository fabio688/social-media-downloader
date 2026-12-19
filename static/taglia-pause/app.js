// "Taglia pause" UI: reads the audio, finds the pauses and the moments without words ("ehm",
// noises, laughter, false starts), previews the video without them and exports the compacted
// video. Everything runs in the browser.
import { isMobileDevice, withScreenOn } from '../shared/device.js';
import { decodeAudio, download, pickRecorderFormat, scheduleFrame } from '../shared/media.js';
import { transcribeAudio } from '../shared/transcriber.js';
import { normalizeWords } from '../sottotitoli/cues.js';
import { crashedLastTime, guardAgainstCrash } from './crash-guard.js';
import { HESITATION_PROMPT, findHesitationCuts, mergeCuts, quietestPoint } from './fillers.js';
import { recoverSkippedSpeech } from './recheck.js';
import { findWordlessCuts } from './speech.js';
import {
  FRAME_SECONDS, MARGIN_PRESETS, PAUSE_PRESETS, autoThreshold, computeLevels, extendWithSilence, findCuts, keepSegments, skipTarget, totalLength,
} from './silence.js';
import { renderCompactedVideo } from './render.js';
import { createTimeline } from './timeline.js';

// Loudness analysis needs no detail above speech frequencies, and Whisper expects 16 kHz.
const SAMPLE_RATE = 16000;
// The hesitation prompt is Italian, and so are the people this tool is for.
const SPEECH_LANGUAGE = 'it';
const MAX_FILE_BYTES = 600 * 1024 * 1024;
const MAX_DURATION_S = 20 * 60;
// Safari cannot read a bigger video from memory in one go, which is what sharing it takes (it
// works at 100 MB and fails at 110). Saving it as a download has no such limit.
const MAX_SHARE_BYTES = 80 * 1024 * 1024;

const $ = (id) => document.getElementById(id);
const els = {
  file: $('videoFile'), dropzone: $('dropzone'), dropzoneText: $('dropzoneText'), dropzoneHint: $('dropzoneHint'),
  pauses: $('pauses'), margin: $('margin'), wordsOnly: $('wordsOnly'), progress: $('progress'), progressBar: $('progressBar'), status: $('status'),
  editor: $('editor'), preview: $('preview'), timeline: $('timeline'), skip: $('skipPauses'),
  original: $('statOriginal'), compacted: $('statCompacted'), saved: $('statSaved'), cutCount: $('statCuts'),
  wordlessCount: $('statWordless'),
  export: $('exportBtn'), share: $('shareBtn'),
};

// words: null until the speech has been listened to; listening: that is in progress.
// output: the last exported video as a File, offered through the phone's share sheet.
let state = {
  file: null, levels: null, threshold: null, duration: 0, words: null, listening: false, listenError: '',
  pauseCuts: [], wordlessCuts: [], cuts: [], busy: false, previewUrl: '', output: null,
};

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

function canExport() {
  return !state.busy && !state.listening && state.cuts.length > 0;
}

function setBusy(busy) {
  setState({ busy });
  els.export.disabled = !canExport();
  els.export.classList.toggle('is-loading', busy && !els.editor.hidden);
  els.file.disabled = busy || state.listening;
  els.wordsOnly.disabled = busy || state.listening;
  [els.pauses, els.margin].forEach((el) => { el.disabled = busy; });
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
  getData: () => ({ levels: state.levels, cuts: state.cuts, wordlessCuts: state.wordlessCuts, duration: state.duration }),
  getTime: () => els.preview.currentTime || 0,
  onSeek: (time) => { els.preview.currentTime = time; timeline.draw(); },
});

function soundInfo() {
  return { levels: state.levels, threshold: state.threshold, duration: state.duration, frameSeconds: FRAME_SECONDS };
}

/** Hesitations and false starts have precise edges; the rest is every loud gap between words. */
function findCutsWithoutWords(padding) {
  const options = { ...soundInfo(), padding, minSilence: PAUSE_PRESETS[els.pauses.value].minSilence };
  return mergeCuts(findHesitationCuts(state.words, options), findWordlessCuts(state.words, options));
}

function recomputeCuts() {
  if (!state.levels) return;
  const padding = MARGIN_PRESETS[els.margin.value].padding;
  const pauseCuts = findCuts(state.levels, {
    threshold: state.threshold,
    minSilence: PAUSE_PRESETS[els.pauses.value].minSilence,
    padding,
    duration: state.duration,
  });
  const wordlessCuts = els.wordsOnly.checked && state.words ? findCutsWithoutWords(padding) : [];
  setState({ pauseCuts, wordlessCuts, cuts: mergeCuts(pauseCuts, wordlessCuts) });
  renderSummary();
  timeline.draw();
}

function wordlessStat() {
  if (!els.wordsOnly.checked) return '—';
  if (state.listening) return '…';
  return state.words ? String(state.wordlessCuts.length) : '—';
}

function summaryMessage() {
  if (els.wordsOnly.checked && state.listenError) return { text: `${state.listenError} Le pause sono comunque tagliate.`, type: 'error' };
  if (state.threshold === null && !state.wordlessCuts.length) {
    return { text: 'Il volume resta uguale dall’inizio alla fine: non riesco a distinguere le pause dal parlato (c’è musica di sottofondo?).', type: 'error' };
  }
  if (!state.cuts.length) {
    return { text: 'Con queste impostazioni non c’è niente da tagliare. Prova «Tutte, ritmo serrato».', type: 'info' };
  }
  const found = state.wordlessCuts.length ? 'Pause e momenti senza parole trovati' : 'Pause trovate';
  return { text: `${found}. Guarda l’anteprima: salta già le parti tagliate.`, type: 'info' };
}

function renderSummary() {
  const kept = totalLength(keepSegments(state.cuts, state.duration));
  const saved = state.duration - kept;
  els.original.textContent = formatClock(state.duration);
  els.compacted.textContent = formatClock(kept);
  els.saved.textContent = state.cuts.length ? `${formatSaved(saved)} (−${Math.round((saved / state.duration) * 100)}%)` : '0 s';
  els.cutCount.textContent = String(state.pauseCuts.length);
  els.wordlessCount.textContent = wordlessStat();
  els.export.disabled = !canExport();
  if (state.listening) return;
  const { text, type } = summaryMessage();
  setStatus(text, type);
}

function chooseFile(file) {
  if (!file || state.busy || state.listening) return;
  if (!/^video\//.test(file.type) && !/\.(mp4|mov|m4v|webm|mkv)$/i.test(file.name)) {
    setStatus('Il file scelto non sembra un video.', 'error');
    return;
  }
  if (file.size > MAX_FILE_BYTES) {
    setStatus(`Il file è troppo grande (${formatBytes(file.size)}). Il limite è ${formatBytes(MAX_FILE_BYTES)}.`, 'error');
    return;
  }
  setState({
    file, levels: null, threshold: null, duration: 0, words: null, listenError: '', pauseCuts: [], wordlessCuts: [], cuts: [], output: null,
  });
  els.share.hidden = true;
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
    setProgress(null);
    setBusy(false);
    if (els.wordsOnly.checked) await listenToWords(audio);
  } catch (error) {
    setStatus(error.message || 'Non sono riuscito ad analizzare il video.', 'error');
  } finally {
    setProgress(null);
    setBusy(false);
  }
}

function showListeningEvent(data) {
  const prefix = 'Cerco i momenti senza parole';
  if (data.type === 'loading') {
    setStatus(`${prefix}: preparo il riconoscimento vocale...`);
    setProgress('indeterminate');
  } else if (data.type === 'download') {
    setStatus(`${prefix}: scarico il riconoscimento vocale ${Math.round(data.progress || 0)}%${data.total ? ` di ${formatBytes(data.total)}` : ''} (solo la prima volta)`);
    setProgress((data.progress || 0) / 100);
  } else if (data.type === 'transcribing') {
    setStatus(`${prefix}: ascolto le parole...`);
    setProgress(0.02);
  } else if (data.type === 'progress') {
    setStatus(`${prefix}: parte ${data.done} di ${data.total}...`);
    setProgress(data.done / data.total);
  }
}

/** First the whole recording, then again the loud parts where no words came out. */
async function transcribeThoroughly(audio) {
  const options = { quality: 'fast', language: SPEECH_LANGUAGE };
  const words = normalizeWords(await transcribeAudio(audio, { ...options, prompt: HESITATION_PROMPT }, showListeningEvent));
  const listenAgain = async (windows) => {
    setStatus('Ricontrollo i punti senza parole, per non tagliare frasi...');
    setProgress('indeterminate');
    return normalizeWords(await transcribeAudio(audio, { ...options, windows }));
  };
  const sound = soundInfo();
  const quietest = (from, to) => quietestPoint(sound.levels, from, to, FRAME_SECONDS);
  return recoverSkippedSpeech(words, listenAgain, { ...sound, quietestPoint: quietest });
}

/** Listens to the words to find every moment without any; the pauses stay usable meanwhile. */
async function listenToWords(audioOrNull) {
  if (state.listening || state.words || !state.file) return;
  const file = state.file;
  setState({ listening: true, listenError: '' });
  setBusy(state.busy);
  renderSummary();
  showListeningEvent({ type: 'loading' });
  try {
    const words = await withScreenOn(() => guardAgainstCrash(async () => (
      transcribeThoroughly(audioOrNull || (await decodeAudio(file, SAMPLE_RATE)).audio))));
    if (state.file === file) setState({ words });
  } catch (error) {
    if (state.file === file) setState({ listenError: `Non sono riuscito ad ascoltare le parole (${error.message || 'errore sconosciuto'}).` });
  } finally {
    setState({ listening: false });
    setProgress(null);
    setBusy(state.busy);
    recomputeCuts();
  }
}

function toggleWordsOnly() {
  if (els.wordsOnly.checked && !state.words && state.levels) listenToWords(null);
  else recomputeCuts();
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

function canShare(output) {
  return output.size <= MAX_SHARE_BYTES && Boolean(navigator.canShare?.({ files: [output] }));
}

/**
 * On a phone a download started after minutes of work is often blocked, so there the video waits
 * for its own tap: the share sheet, which saves to the gallery, or a download when it is too big.
 */
function deliver(output) {
  if (isMobileDevice()) {
    setState({ output });
    els.share.hidden = false;
    els.share.scrollIntoView({ block: 'center' });
    setStatus(canShare(output) ? 'Video pronto: tocca «Salva il video» e scegli «Salva video».'
      : `Video pronto (${formatBytes(output.size)}): tocca «Salva il video». Lo trovi tra i download, nell’app File.`);
    return;
  }
  download(output, output.name);
  setStatus(output.name.endsWith('.mp4') ? 'Video pronto e scaricato.' : 'Video pronto e scaricato in formato WebM (il tuo browser non registra MP4).');
}

async function saveOutput() {
  const { output } = state;
  if (!output) return;
  if (!canShare(output)) {
    download(output, output.name);
    return;
  }
  try {
    await navigator.share({ files: [output] });
  } catch (error) {
    // AbortError: the user closed the share sheet. Anything else: fall back to a plain download.
    if (error.name !== 'AbortError') download(output, output.name);
  }
}

async function exportVideo() {
  if (!canExport()) return;
  setBusy(true);
  setProgress(0);
  setStatus('Creo il video senza pause: tieni la pagina aperta e in primo piano...');
  els.preview.pause();
  els.share.hidden = true;
  try {
    const { blob, extension } = await withScreenOn(() => renderCompactedVideo({
      file: state.file,
      keeps: keepSegments(state.cuts, state.duration),
      onProgress: (ratio) => setProgress(ratio),
    }));
    deliver(new File([blob], `${baseName()}-senza-pause.${extension}`, { type: blob.type }));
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
els.wordsOnly.addEventListener('change', toggleWordsOnly);
els.preview.addEventListener('play', () => scheduleFrame(els.preview, followPreview));
els.preview.addEventListener('loadedmetadata', fitToVideoLength);
['seeked', 'pause', 'loadedmetadata'].forEach((name) => els.preview.addEventListener(name, () => timeline.draw()));
els.export.addEventListener('click', exportVideo);
els.share.addEventListener('click', saveOutput);

if (crashedLastTime()) {
  els.wordsOnly.checked = false;
  setStatus('L’ultima volta il telefono ha esaurito la memoria mentre ascoltavo le parole. Ho spento «Tieni solo le parole»: le pause si tagliano lo stesso. Per riaccenderlo, chiudi le altre app o usa un video più corto.', 'error');
}
