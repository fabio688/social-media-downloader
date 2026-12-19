// Page side of the in-browser speech recognition. Sends the recording to the Whisper worker one
// window at a time and puts the words back on the recording's clock. Audio never leaves the device.
import { isMobileDevice } from './device.js';
import { planWindows } from './speech-windows.js';
import { unreliableRanges } from './transcript.js';

const SAMPLE_RATE = 16000;
// Memory grows with every window and is only given back when the worker ends. On a phone that
// gets the page killed within a couple of minutes of video, so there the worker
// is replaced after this much audio (the model reloads from the browser cache).
const MOBILE_AUDIO_PER_WORKER_S = 40;
// Even a one-second window costs memory, because Whisper always works on 30 seconds.
const MIN_WINDOW_COST_S = 10;
const PARTIAL_TEXT_LENGTH = 400;

let worker = null;

function getWorker() {
  if (!worker) worker = new Worker(new URL('./transcribe-worker.js', import.meta.url), { type: 'module' });
  return worker;
}

/** Ends the worker and gives its memory back. The next transcription starts a new one. */
export function releaseTranscriber() {
  worker?.terminate();
  worker = null;
}

function askWorker(request, onEvent) {
  return new Promise((resolve, reject) => {
    const activeWorker = getWorker();
    const finish = (settle, value) => {
      activeWorker.removeEventListener('message', onMessage);
      activeWorker.removeEventListener('error', onError);
      settle(value);
    };
    const onMessage = ({ data }) => {
      if (data.type === 'result') finish(resolve, data.chunks);
      else if (data.type === 'error') finish(reject, new Error(data.message));
      else onEvent(data);
    };
    // The worker itself could not start, e.g. its library did not download.
    const onError = (event) => {
      releaseTranscriber();
      finish(reject, new Error(event.message || 'il riconoscimento vocale non si è avviato: controlla la connessione'));
    };
    activeWorker.addEventListener('message', onMessage);
    activeWorker.addEventListener('error', onError);
    activeWorker.postMessage({ type: 'transcribe', ...request }, [request.audio.buffer]);
  });
}

const toWords = (chunks) => chunks.map(({ text, timestamp }) => ({ text, start: timestamp[0], end: timestamp[1] ?? timestamp[0] }));

/**
 * Transcribes 16 kHz mono audio with word timestamps.
 * @param {Float32Array} audio left untouched: the worker gets copies
 * @param {{quality: 'fast'|'accurate', language: string, prompt?: string, windows?: Array<{start:number,end:number}>}} options
 *   `windows` (seconds) limits the transcription to those parts; by default it covers everything
 * @param {(event: {type: string}) => void} onEvent loading, download, transcribing, fallback, progress, partial
 * @returns {Promise<Array<{text: string, timestamp: [number, number]}>>} Whisper word chunks
 */
export async function transcribeAudio(audio, { quality, language, prompt = '', windows = null }, onEvent = () => {}) {
  const lowMemory = isMobileDevice();
  const parts = windows || planWindows(audio, SAMPLE_RATE);
  try {
    return await transcribeParts(audio, parts, { quality, language, prompt, lowMemory }, onEvent);
  } finally {
    if (lowMemory) releaseTranscriber();
  }
}

async function transcribeParts(audio, parts, { quality, language, prompt, lowMemory }, onEvent) {
  const chunks = [];
  let heard = '';
  let workerLoad = 0;
  for (const [index, part] of parts.entries()) {
    const cost = Math.max(MIN_WINDOW_COST_S, part.end - part.start);
    if (lowMemory && workerLoad > 0 && workerLoad + cost > MOBILE_AUDIO_PER_WORKER_S) {
      releaseTranscriber();
      workerLoad = 0;
    }
    workerLoad += cost;
    const forward = (event) => {
      if (event.type === 'partial') onEvent({ type: 'partial', text: `${heard}${event.text}`.slice(-PARTIAL_TEXT_LENGTH) });
      else if (index === 0 || event.type === 'fallback') onEvent(event);
    };
    const listen = (withPrompt) => askWorker({
      audio: audio.slice(Math.round(part.start * SAMPLE_RATE), Math.round(part.end * SAMPLE_RATE)),
      quality, language, lowMemory, prompt: withPrompt,
    }, forward);
    let found = await listen(prompt);
    // A prompt can send the model into a loop; the same audio without it usually comes out fine.
    if (prompt && unreliableRanges(toWords(found)).length) found = await listen('');
    for (const { text, timestamp: [start, end] } of found) {
      const inRecording = (time) => Math.min(time + part.start, part.end);
      chunks.push({ text, timestamp: [inRecording(start), Number.isFinite(end) ? inRecording(end) : null] });
    }
    heard += found.map((chunk) => chunk.text).join('');
    onEvent({ type: 'progress', done: index + 1, total: parts.length });
  }
  return chunks;
}
