// Module worker: runs Whisper in the browser with transformers.js, one window of at most 30
// seconds per message (see transcriber.js). Audio never leaves the device.
import { env, pipeline, WhisperTextStreamer } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

const MODELS = Object.freeze({
  fast: 'onnx-community/whisper-base_timestamped',
  accurate: 'onnx-community/whisper-small_timestamped',
});
const SAMPLE_RATE = 16000;
// Fast speech stays under 12 tokens a second: the cap only stops a model stuck in a loop.
const TOKENS_PER_SECOND = 12;
const EXTRA_TOKENS = 24;
const MAX_TOKENS = 400;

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

/**
 * The default ONNX Runtime build ("asyncify") makes Safari's compiler eat memory until iOS kills
 * the page (onnxruntime#26827, WebKit bug 304810). The plain build has no GPU support but does
 * not have that problem. Must run before the first model is loaded.
 */
function usePlainRuntime() {
  const prefix = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${env.backends.onnx.versions.web}/dist/ort-wasm-simd-threaded`;
  env.backends.onnx.wasm.wasmPaths = { mjs: `${prefix}.mjs`, wasm: `${prefix}.wasm` };
}

async function loadTranscriber(quality, device, lowMemory) {
  const key = `${quality}:${device}`;
  if (loaded.key === key) return loaded.transcriber;
  if (loaded.transcriber) await loaded.transcriber.dispose?.();
  loaded = { key: '', transcriber: null };
  post({ type: 'loading', device });
  const transcriber = await pipeline('automatic-speech-recognition', MODELS[quality], {
    device,
    dtype: dtypeFor(quality, device),
    session_options: lowMemory ? { enableCpuMemArena: false, enableMemPattern: false } : {},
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

async function run(transcriber, { audio, language, prompt }) {
  let partial = '';
  const streamer = new WhisperTextStreamer(transcriber.tokenizer, {
    skip_prompt: true,
    callback_function: (text) => {
      partial += text;
      post({ type: 'partial', text: partial });
    },
  });
  return transcriber(audio, {
    ...decodingOptions(transcriber.tokenizer, language, prompt),
    return_timestamps: 'word',
    max_new_tokens: Math.min(MAX_TOKENS, EXTRA_TOKENS + Math.ceil((audio.length / SAMPLE_RATE) * TOKENS_PER_SECOND)),
    streamer,
  });
}

async function transcribe(request) {
  const { quality, lowMemory } = request;
  if (lowMemory) usePlainRuntime();
  const preferred = !lowMemory && (await hasWebGPU()) ? 'webgpu' : 'wasm';
  try {
    const transcriber = await loadTranscriber(quality, preferred, lowMemory);
    post({ type: 'transcribing', device: preferred });
    return await run(transcriber, request);
  } catch (error) {
    if (preferred !== 'webgpu') throw error;
    // Some GPUs/drivers expose WebGPU but fail on these kernels: retry on the CPU.
    post({ type: 'fallback', reason: error?.message || String(error) });
    const transcriber = await loadTranscriber(quality, 'wasm', lowMemory);
    post({ type: 'transcribing', device: 'wasm' });
    return run(transcriber, request);
  }
}

self.addEventListener('message', async (event) => {
  const message = event.data || {};
  if (message.type !== 'transcribe') return;
  try {
    const output = await transcribe(message);
    post({ type: 'result', chunks: output.chunks || [] });
  } catch (error) {
    post({ type: 'error', message: error?.message || String(error) });
  }
});
