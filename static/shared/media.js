// Browser media helpers shared by the tools: audio decoding and MediaRecorder output formats.
import { extractAacAsAdts } from './aac-extract.js';

const MIME_CANDIDATES = [
  { mime: 'video/mp4;codecs=avc1.640028,mp4a.40.2', extension: 'mp4' },
  { mime: 'video/mp4', extension: 'mp4' },
  { mime: 'video/webm;codecs=vp9,opus', extension: 'webm' },
  { mime: 'video/webm', extension: 'webm' },
];

/** The best video format this browser can record, or null when it cannot record at all. */
export function pickRecorderFormat() {
  if (typeof MediaRecorder === 'undefined') return null;
  return MIME_CANDIDATES.find((candidate) => MediaRecorder.isTypeSupported(candidate.mime)) || null;
}

export function waitFor(target, eventName) {
  return new Promise((resolve, reject) => {
    target.addEventListener(eventName, resolve, { once: true });
    target.addEventListener('error', () => reject(new Error('Impossibile leggere il video.')), { once: true });
  });
}

/** Calls back on the next video frame (or animation frame where frame callbacks are missing). */
export function scheduleFrame(video, callback) {
  if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(callback);
  else requestAnimationFrame(() => callback(performance.now(), { mediaTime: video.currentTime }));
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
 * Decodes the file's audio as mono at `sampleRate`. Safari cannot decode QuickTime (.mov)
 * containers, so when the direct decode fails we pull the AAC track out of the MP4/MOV.
 * @returns {Promise<{audio: Float32Array, duration: number}>}
 */
export async function decodeAudio(file, sampleRate) {
  const context = new AudioContext({ sampleRate });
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

/** Starts a download of `blob` named `filename`. */
export function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
