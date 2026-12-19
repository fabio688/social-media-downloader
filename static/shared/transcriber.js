// Page side of the in-browser speech recognition: one worker per page, reused between runs.
// Audio never leaves the device.

let worker = null;

function getWorker() {
  if (!worker) worker = new Worker(new URL('./transcribe-worker.js', import.meta.url), { type: 'module' });
  return worker;
}

/**
 * Transcribes 16 kHz mono audio with word timestamps. The audio buffer is transferred to the
 * worker, so `audio` is unusable afterwards.
 * @param {Float32Array} audio
 * @param {{quality: 'fast'|'accurate', language: string, totalWindows: number, prompt?: string}} options
 * @param {(event: {type: string}) => void} onEvent loading, download, transcribing, fallback, progress, partial
 * @returns {Promise<Array<{text: string, timestamp: [number, number]}>>} Whisper word chunks
 */
export function transcribeAudio(audio, { quality, language, totalWindows, prompt = '' }, onEvent = () => {}) {
  return new Promise((resolve, reject) => {
    const activeWorker = getWorker();
    const onMessage = ({ data }) => {
      if (data.type === 'result' || data.type === 'error') {
        activeWorker.removeEventListener('message', onMessage);
        if (data.type === 'result') resolve(data.chunks);
        else reject(new Error(data.message));
        return;
      }
      onEvent(data);
    };
    activeWorker.addEventListener('message', onMessage);
    activeWorker.postMessage({ type: 'transcribe', audio, totalWindows, quality, language, prompt }, [audio.buffer]);
  });
}
