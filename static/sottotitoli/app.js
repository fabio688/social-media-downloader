// Subtitle generator UI: decodes audio, sends it to the Whisper worker, lets the user edit cues
// and exports SRT, VTT, plain text or a video with burned-in subtitles.
import { CUE_STYLES, buildCues, cueAt, normalizeWords, toPlainText, toSrt, toVtt, windowCount } from './cues.js';
import { pickRecorderFormat, renderSubtitledVideo } from './burn.js';
import { extractAacAsAdts } from './aac-extract.js';

const SAMPLE_RATE = 16000;
const MAX_FILE_BYTES = 600 * 1024 * 1024;
const MAX_DURATION_S = 20 * 60;
const MODEL_NOTES = {
  fast: 'Al primo utilizzo il browser scarica il modello di trascrizione (150–200 MB), poi lo riusa.',
  accurate: 'Al primo utilizzo il browser scarica il modello preciso (250–400 MB), poi lo riusa. Su computer senza scheda grafica recente è lento.',
};

const $ = (id) => document.getElementById(id);
const els = {
  file: $('videoFile'), dropzone: $('dropzone'), dropzoneText: $('dropzoneText'), dropzoneHint: $('dropzoneHint'),
  language: $('language'), quality: $('quality'), cueStyle: $('cueStyle'), modelNote: $('modelNote'),
  generate: $('generateBtn'), progress: $('progress'), progressBar: $('progressBar'), status: $('status'), partial: $('partial'),
  editor: $('editor'), preview: $('preview'), cueList: $('cueList'), cueCount: $('cueCount'),
  burn: $('burnBtn'), srt: $('srtBtn'), vtt: $('vttBtn'), copy: $('copyBtn'),
};

let state = { file: null, words: [], cues: [], previewUrl: '', trackUrl: '', busy: false, edited: false };
let worker = null;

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
  els.generate.disabled = busy || !state.file;
  els.generate.classList.toggle('is-loading', busy);
  els.burn.disabled = busy;
  [els.file, els.language, els.quality].forEach((el) => { el.disabled = busy; });
}

function formatBytes(bytes) {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

function formatClock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function baseName() {
  return (state.file?.name || 'video').replace(/\.[^.]+$/, '').replace(/[^\w\-]+/g, '-').slice(0, 60) || 'video';
}

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function chooseFile(file) {
  if (!file) return;
  if (!/^(video|audio)\//.test(file.type) && !/\.(mp4|mov|m4v|webm|mkv|mp3|m4a|wav|aac|ogg)$/i.test(file.name)) {
    setStatus('Il file scelto non sembra un video o un audio.', 'error');
    return;
  }
  if (file.size > MAX_FILE_BYTES) {
    setStatus(`Il file è troppo grande (${formatBytes(file.size)}). Il limite è ${formatBytes(MAX_FILE_BYTES)}.`, 'error');
    return;
  }
  setState({ file, words: [], cues: [], edited: false });
  els.dropzone.classList.add('has-file');
  els.dropzoneText.textContent = file.name;
  els.dropzoneHint.textContent = `${formatBytes(file.size)} · tocca per cambiare file`;
  els.editor.hidden = true;
  els.partial.hidden = true;
  setProgress(null);
  setStatus('');
  setBusy(false);
}

function toMono(buffer) {
  if (buffer.numberOfChannels === 1) return buffer.getChannelData(0);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  const mono = new Float32Array(left.length);
  for (let i = 0; i < left.length; i += 1) mono[i] = (left[i] + right[i]) / 2;
  return mono;
}

/**
 * Decodes the file's audio at 16 kHz mono. Safari cannot decode QuickTime (.mov) containers,
 * so when the direct decode fails we pull the AAC track out of the MP4/MOV and decode that.
 */
async function decodeAudio(file) {
  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  try {
    let buffer;
    try {
      buffer = await context.decodeAudioData(await file.arrayBuffer());
    } catch {
      const aac = extractAacAsAdts(await file.arrayBuffer());
      if (!aac) throw new Error('no-aac-track');
      buffer = await context.decodeAudioData(aac.adts.buffer);
    }
    return { audio: toMono(buffer), duration: buffer.duration };
  } catch {
    throw new Error('Non riesco a leggere l’audio di questo file. Prova a esportarlo in MP4 oppure usa Chrome.');
  } finally {
    context.close().catch(() => undefined);
  }
}

function getWorker() {
  if (!worker) worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  return worker;
}

function transcribeInWorker(audio, totalWindows) {
  return new Promise((resolve, reject) => {
    const activeWorker = getWorker();
    const onMessage = ({ data }) => {
      switch (data.type) {
        case 'loading':
          setStatus('Preparo il modello di trascrizione...');
          setProgress('indeterminate');
          break;
        case 'download':
          setStatus(`Scarico il modello: ${Math.round(data.progress || 0)}%${data.total ? ` di ${formatBytes(data.total)}` : ''} (solo la prima volta)`);
          setProgress((data.progress || 0) / 100);
          break;
        case 'transcribing':
          setStatus(`Trascrivo l’audio${data.device === 'webgpu' ? ' con la scheda grafica' : ''}...`);
          setProgress(0.02);
          break;
        case 'fallback':
          setStatus('La scheda grafica non è compatibile: continuo con il processore, sarà più lento.');
          break;
        case 'progress':
          setStatus(`Trascrivo l’audio: parte ${data.done} di ${data.total}...`);
          setProgress(data.done / data.total);
          break;
        case 'partial':
          els.partial.hidden = false;
          els.partial.textContent = `…${data.text}`;
          break;
        case 'result':
          activeWorker.removeEventListener('message', onMessage);
          resolve(data.chunks);
          break;
        case 'error':
          activeWorker.removeEventListener('message', onMessage);
          reject(new Error(data.message));
          break;
        default:
          break;
      }
    };
    activeWorker.addEventListener('message', onMessage);
    activeWorker.postMessage({
      type: 'transcribe', audio, totalWindows, quality: els.quality.value, language: els.language.value,
    }, [audio.buffer]);
  });
}

async function generate() {
  if (!state.file || state.busy) return;
  setBusy(true);
  els.editor.hidden = true;
  els.partial.hidden = true;
  setProgress('indeterminate');
  setStatus('Leggo l’audio del video...');
  try {
    const { audio, duration } = await decodeAudio(state.file);
    if (duration > MAX_DURATION_S) throw new Error(`Il video dura ${formatClock(duration)}: il limite gratuito è ${MAX_DURATION_S / 60} minuti.`);
    const chunks = await transcribeInWorker(audio, windowCount(duration));
    const words = normalizeWords(chunks);
    if (!words.length) throw new Error('Non ho trovato parlato in questo video.');
    setState({ words, edited: false });
    applyCues(buildCues(words, CUE_STYLES[els.cueStyle.value]));
    showEditor();
    setStatus('Fatto! Controlla il testo, correggi se serve e scarica.', 'info');
  } catch (error) {
    setStatus(error.message || 'Trascrizione non riuscita.', 'error');
  } finally {
    setProgress(null);
    els.partial.hidden = true;
    setBusy(false);
  }
}

function refreshTrack() {
  if (state.trackUrl) URL.revokeObjectURL(state.trackUrl);
  const trackUrl = URL.createObjectURL(new Blob([toVtt(state.cues)], { type: 'text/vtt' }));
  setState({ trackUrl });
  els.preview.querySelectorAll('track').forEach((track) => track.remove());
  const track = Object.assign(document.createElement('track'), { kind: 'subtitles', label: 'Sottotitoli', srclang: 'it', src: trackUrl, default: true });
  els.preview.append(track);
  track.addEventListener('load', () => { track.track.mode = 'showing'; });
}

let trackTimer = 0;
function scheduleTrackRefresh() {
  clearTimeout(trackTimer);
  trackTimer = setTimeout(refreshTrack, 400);
}

function applyCues(cues) {
  setState({ cues });
  renderCueList();
  refreshTrack();
}

function renderCueList() {
  els.cueCount.textContent = `${state.cues.length} righe`;
  const items = state.cues.map((cue, index) => {
    const item = document.createElement('li');
    item.className = 'cue';
    item.dataset.index = String(index);
    const time = Object.assign(document.createElement('button'), { type: 'button', className: 'cue-time', textContent: formatClock(cue.start) });
    time.setAttribute('aria-label', `Vai a ${formatClock(cue.start)}`);
    const text = Object.assign(document.createElement('textarea'), { value: cue.text, rows: 1 });
    text.setAttribute('aria-label', `Testo del sottotitolo ${index + 1}`);
    item.append(time, text);
    return item;
  });
  els.cueList.replaceChildren(...items);
}

function showEditor() {
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  const previewUrl = URL.createObjectURL(state.file);
  setState({ previewUrl });
  els.preview.src = previewUrl;
  els.editor.hidden = false;
  els.burn.hidden = !pickRecorderFormat();
  els.editor.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}

function highlightActiveCue() {
  const active = cueAt(state.cues, els.preview.currentTime);
  const activeIndex = active ? state.cues.indexOf(active) : -1;
  els.cueList.querySelectorAll('.cue').forEach((item) => item.classList.toggle('is-active', Number(item.dataset.index) === activeIndex));
}

async function burn() {
  if (state.busy || !state.cues.length) return;
  setBusy(true);
  els.burn.classList.add('is-loading');
  setProgress(0);
  setStatus('Creo il video con i sottotitoli: tieni la pagina aperta...');
  try {
    const { blob, extension } = await renderSubtitledVideo({
      file: state.file,
      cues: state.cues,
      onProgress: (ratio) => setProgress(ratio),
    });
    download(blob, `${baseName()}-sottotitoli.${extension}`);
    setStatus(extension === 'mp4' ? 'Video pronto e scaricato.' : 'Video pronto e scaricato in formato WebM (il tuo browser non registra MP4).', 'info');
  } catch (error) {
    setStatus(error.message || 'Non sono riuscito a creare il video.', 'error');
  } finally {
    els.burn.classList.remove('is-loading');
    setProgress(null);
    setBusy(false);
  }
}

async function copyText() {
  try {
    await navigator.clipboard.writeText(toPlainText(state.cues));
    setStatus('Testo copiato negli appunti.', 'info');
  } catch {
    setStatus('Non riesco a copiare: seleziona il testo a mano.', 'error');
  }
}

els.file.addEventListener('change', () => chooseFile(els.file.files?.[0]));
['dragenter', 'dragover'].forEach((name) => els.dropzone.addEventListener(name, (event) => {
  event.preventDefault();
  els.dropzone.classList.add('is-dragging');
}));
['dragleave', 'drop'].forEach((name) => els.dropzone.addEventListener(name, () => els.dropzone.classList.remove('is-dragging')));
els.dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  if (!state.busy) chooseFile(event.dataTransfer?.files?.[0]);
});
els.quality.addEventListener('change', () => { els.modelNote.textContent = MODEL_NOTES[els.quality.value]; });
els.cueStyle.addEventListener('change', () => {
  if (!state.words.length) return;
  applyCues(buildCues(state.words, CUE_STYLES[els.cueStyle.value]));
  if (state.edited) setStatus('Stile cambiato: le correzioni fatte a mano sono state azzerate.', 'info');
  setState({ edited: false });
});
els.generate.addEventListener('click', generate);
els.cueList.addEventListener('input', (event) => {
  const item = event.target.closest('.cue');
  if (!item || event.target.tagName !== 'TEXTAREA') return;
  const index = Number(item.dataset.index);
  setState({ edited: true, cues: state.cues.map((cue, i) => (i === index ? { ...cue, text: event.target.value } : cue)) });
  scheduleTrackRefresh();
});
els.cueList.addEventListener('click', (event) => {
  const button = event.target.closest('.cue-time');
  if (!button) return;
  els.preview.currentTime = state.cues[Number(button.parentElement.dataset.index)].start + 0.01;
  els.preview.play().catch(() => undefined);
});
els.preview.addEventListener('timeupdate', highlightActiveCue);
els.srt.addEventListener('click', () => download(new Blob([toSrt(state.cues)], { type: 'application/x-subrip' }), `${baseName()}.srt`));
els.vtt.addEventListener('click', () => download(new Blob([toVtt(state.cues)], { type: 'text/vtt' }), `${baseName()}.vtt`));
els.copy.addEventListener('click', copyText);
els.burn.addEventListener('click', burn);
els.modelNote.textContent = MODEL_NOTES[els.quality.value];
