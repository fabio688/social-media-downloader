// Module worker: runs Whisper in the browser with transformers.js. Audio never leaves the device.
import { pipeline, WhisperTextStreamer } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

const MODELS = Object.freeze({
  fast: 'onnx-community/whisper-base_timestamped',
  accurate: 'onnx-community/whisper-small_timestamped',
});
const CHUNK_LENGTH_S = 30;
const STRIDE_LENGTH_S = 5;

let loaded = { key: '', transcriber: null };

function post(message) {
  self.postMessage(message);
}

async function hasWebGPU() {
  try {
    return Boolean(self.navigator?.gpu && (await self.navigator.gpu.requestAdapter()));
  } catch {
    return false;
  }
}

function dtypeFor(quality, device) {
  if (device === 'webgpu') return { encoder_model: quality === 'fast' ? 'fp32' : 'fp16', decoder_model_merged: 'q4' };
  return { encoder_model: quality === 'fast' ? 'fp32' : 'q8', decoder_model_merged: 'q8' };
}

async function loadTranscriber(quality, device) {
  const key = `${quality}:${device}`;
  if (loaded.key === key) return loaded.transcriber;
  if (loaded.transcriber) await loaded.transcriber.dispose?.();
  loaded = { key: '', transcriber: null };
  post({ type: 'loading', device });
  const transcriber = await pipeline('automatic-speech-recognition', MODELS[quality], {
    device,
    dtype: dtypeFor(quality, device),
    progress_callback: (info) => {
      if (info.status === 'progress_total') post({ type: 'download', progress: info.progress, loaded: info.loaded, total: info.total });
    },
  });
  loaded = { key, transcriber };
  return transcriber;
}

function specialToken(tokenizer, token) {
  return tokenizer.encode(token, { add_special_tokens: false })[0];
}

/**
 * Whisper's previous-text prompt: the decoder starts as if `prompt` had just been said, which
 * steers its writing style (e.g. it writes down "ehm" instead of dropping it). Needs a language.
 */
function promptedDecoderInput(tokenizer, prompt, language) {
  return [
    specialToken(tokenizer, '<|startofprev|>'),
    ...tokenizer.encode(` ${prompt.trim()}`, { add_special_tokens: false }),
    specialToken(tokenizer, '<|startoftranscript|>'),
    specialToken(tokenizer, `<|${language}|>`),
    specialToken(tokenizer, '<|transcribe|>'),
  ];
}

function decodingOptions(tokenizer, language, prompt) {
  if (prompt && language && language !== 'auto') {
    return { decoder_input_ids: promptedDecoderInput(tokenizer, prompt, language) };
  }
  return { language: language === 'auto' ? null : language, task: 'transcribe' };
}

async function run(transcriber, { audio, language, prompt, totalWindows }) {
  let doneWindows = 0;
  let partial = '';
  const streamer = new WhisperTextStreamer(transcriber.tokenizer, {
    skip_prompt: true,
    callback_function: (text) => {
      partial = `${partial}${text}`.slice(-400);
      post({ type: 'partial', text: partial });
    },
    on_finalize: () => {
      doneWindows += 1;
      post({ type: 'progress', done: Math.min(doneWindows, totalWindows), total: totalWindows });
    },
  });
  return transcriber(audio, {
    ...decodingOptions(transcriber.tokenizer, language, prompt),
    return_timestamps: 'word',
    chunk_length_s: CHUNK_LENGTH_S,
    stride_length_s: STRIDE_LENGTH_S,
    streamer,
  });
}

async function transcribe(request) {
  const { quality } = request;
  const preferred = (await hasWebGPU()) ? 'webgpu' : 'wasm';
  try {
    const transcriber = await loadTranscriber(quality, preferred);
    post({ type: 'transcribing', device: preferred });
    return await run(transcriber, request);
  } catch (error) {
    if (preferred !== 'webgpu') throw error;
    // Some GPUs/drivers expose WebGPU but fail on these kernels: retry on the CPU.
    post({ type: 'fallback', reason: error?.message || String(error) });
    const transcriber = await loadTranscriber(quality, 'wasm');
    post({ type: 'transcribing', device: 'wasm' });
    return run(transcriber, request);
  }
}

self.addEventListener('message', async (event) => {
  const message = event.data || {};
  if (message.type !== 'transcribe') return;
  try {
    const output = await transcribe(message);
    post({ type: 'result', chunks: output.chunks || [], text: output.text || '' });
  } catch (error) {
    post({ type: 'error', message: error?.message || String(error) });
  }
});
