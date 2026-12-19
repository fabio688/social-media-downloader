// Browser media helpers shared by the tools: audio decoding and MediaRecorder output formats.
import { extractAacAsAdts } from './aac-extract.js';
import { isMobileDevice } from './device.js';

// Above this size a computer also reads the audio track alone instead of the whole file.
const WHOLE_FILE_MAX_BYTES = 200 * 1024 * 1024;

// No decoder drops more than this at the start; a bigger difference means something else.
const MAX_DECODER_DROP_S = 0.3;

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
 * How far into the decoded stream the video starts. The file says how much audio to skip, and
 * browsers differ on what they have already skipped by themselves: Safari drops a fixed amount,
 * Chrome nothing. Off by up to 70 ms without this, enough to clip a word.
 */
export function streamOffset({ duration, leadIn }, decodedDuration) {
  const dropped = duration - decodedDuration;
  return leadIn - (dropped > 0 && dropped <= MAX_DECODER_DROP_S ? dropped : 0);
}

async function decodeAacTrack(context, file) {
  const aac = await extractAacAsAdts(file);
  if (!aac) throw new Error('no-aac-track');
  const buffer = await context.decodeAudioData(aac.adts.buffer);
  return { buffer, offset: streamOffset(aac, buffer.duration) };
}

async function decodeWholeFile(context, file) {
  return { buffer: await context.decodeAudioData(await file.arrayBuffer()), offset: 0 };
}

/**
 * Decodes the file's audio at the context's sample rate. Two ways, each the fallback of the
 * other: the browser decodes the whole file, or we pull out the AAC track of an MP4/MOV and it
 * decodes that. The second comes first on phones and for big files, because it never holds the
 * pictures in memory; it is also the only one that works in Safari for QuickTime (.mov) files.
 * @returns {Promise<{buffer: AudioBuffer, offset: number}>} second `t` of the video is second
 *   `t + offset` of the buffer
 */
export async function decodeAudioBuffer(context, file) {
  const [first, second] = isMobileDevice() || file.size > WHOLE_FILE_MAX_BYTES
    ? [decodeAacTrack, decodeWholeFile] : [decodeWholeFile, decodeAacTrack];
  try {
    return await first(context, file).catch(() => second(context, file));
  } catch {
    throw new Error('Non riesco a leggere l’audio di questo file. Prova a esportarlo in MP4 oppure usa Chrome.');
  }
}

/** Moves the samples so that the first one is the start of the video. */
function alignSamples(samples, offsetSamples) {
  if (offsetSamples >= 0) return samples.subarray(offsetSamples);
  const aligned = new Float32Array(samples.length - offsetSamples);
  aligned.set(samples, -offsetSamples);
  return aligned;
}

/**
 * The file's audio as mono samples at `sampleRate`, on the video's clock.
 * @returns {Promise<{audio: Float32Array, duration: number}>}
 */
export async function decodeAudio(file, sampleRate) {
  const context = new AudioContext({ sampleRate });
  try {
    const { buffer, offset } = await decodeAudioBuffer(context, file);
    const audio = alignSamples(toMono(buffer), Math.round(offset * sampleRate));
    return { audio, duration: audio.length / sampleRate };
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
