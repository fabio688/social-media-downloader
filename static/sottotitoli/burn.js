// Burns subtitles into a video in the browser: plays it into a canvas, draws the cue on each
// frame and records canvas + original audio with MediaRecorder. Runs in real time.
import { cueAt } from './cues.js';

const MIME_CANDIDATES = [
  { mime: 'video/mp4;codecs=avc1.640028,mp4a.40.2', extension: 'mp4' },
  { mime: 'video/mp4', extension: 'mp4' },
  { mime: 'video/webm;codecs=vp9,opus', extension: 'webm' },
  { mime: 'video/webm', extension: 'webm' },
];
const FRAME_RATE = 30;
const VIDEO_BITS_PER_SECOND = 8_000_000;
const CAPTION_FONT = "'DM Sans', system-ui, sans-serif";

export function pickRecorderFormat() {
  if (typeof MediaRecorder === 'undefined') return null;
  return MIME_CANDIDATES.find((candidate) => MediaRecorder.isTypeSupported(candidate.mime)) || null;
}

function waitFor(target, eventName) {
  return new Promise((resolve, reject) => {
    target.addEventListener(eventName, resolve, { once: true });
    target.addEventListener('error', () => reject(new Error('Impossibile leggere il video.')), { once: true });
  });
}

function wrapToWidth(ctx, text, maxWidth) {
  const lines = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(' ')) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(candidate).width > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

/** Draws a caption in the lower-middle area, above the buttons Instagram/TikTok overlay on reels. */
export function drawCaption(ctx, text, width, height) {
  if (!text) return;
  const portrait = height > width;
  const fontSize = Math.round((portrait ? width * 0.068 : height * 0.06));
  const lineHeight = fontSize * 1.18;
  ctx.font = `700 ${fontSize}px ${CAPTION_FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(3, fontSize * 0.18);
  ctx.strokeStyle = 'rgba(0,0,0,0.92)';
  ctx.fillStyle = '#ffffff';
  const lines = wrapToWidth(ctx, text, width * 0.84);
  const centerY = height * (portrait ? 0.7 : 0.86);
  const firstY = centerY - ((lines.length - 1) * lineHeight) / 2;
  lines.forEach((line, index) => {
    const y = firstY + index * lineHeight;
    ctx.strokeText(line, width / 2, y);
    ctx.fillText(line, width / 2, y);
  });
}

function scheduleFrame(video, callback) {
  if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(callback);
  else requestAnimationFrame(callback);
}

/**
 * @param {{file: File, cues: Array<{start:number,end:number,text:string}>, onProgress?: (ratio:number)=>void}} options
 * @returns {Promise<{blob: Blob, extension: string}>}
 */
export async function renderSubtitledVideo({ file, cues, onProgress }) {
  const format = pickRecorderFormat();
  if (!format) throw new Error('Questo browser non può registrare video. Prova con Chrome, Edge o Safari aggiornati.');

  // Everything up to the first await runs inside the user's click, so browsers that require a
  // gesture (Safari) allow audio playback and the AudioContext starts in the "running" state.
  const sourceUrl = URL.createObjectURL(file);
  const video = Object.assign(document.createElement('video'), { src: sourceUrl, playsInline: true, preload: 'auto' });
  video.setAttribute('aria-hidden', 'true');
  video.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  document.body.append(video);
  const audioContext = new AudioContext();
  const unlocked = video.play().then(() => video.pause()).catch(() => undefined);
  try {
    await waitFor(video, 'loadedmetadata');
    await unlocked;
    video.currentTime = 0;
    await document.fonts?.load(`700 48px ${CAPTION_FONT}`).catch(() => undefined);
    const canvas = Object.assign(document.createElement('canvas'), { width: video.videoWidth, height: video.videoHeight });
    if (!canvas.width || !canvas.height) throw new Error('Il file non contiene una traccia video.');
    const ctx = canvas.getContext('2d');
    const stream = canvas.captureStream(FRAME_RATE);
    const destination = audioContext.createMediaStreamDestination();
    audioContext.createMediaElementSource(video).connect(destination);
    destination.stream.getAudioTracks().forEach((track) => stream.addTrack(track));

    const recorder = new MediaRecorder(stream, { mimeType: format.mime, videoBitsPerSecond: VIDEO_BITS_PER_SECOND });
    const parts = [];
    recorder.addEventListener('dataavailable', (event) => { if (event.data.size) parts.push(event.data); });
    const stopped = waitFor(recorder, 'stop');

    const paint = () => {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      drawCaption(ctx, cueAt(cues, video.currentTime)?.text || '', canvas.width, canvas.height);
      onProgress?.(video.duration ? Math.min(1, video.currentTime / video.duration) : 0);
    };
    const loop = () => {
      paint();
      if (!video.ended) scheduleFrame(video, loop);
    };
    paint();
    await audioContext.resume();
    const ended = waitFor(video, 'ended');
    await video.play();
    // Start recording only once playback runs, so the file does not open on a frozen frame.
    recorder.start(1000);
    loop();
    await ended;
    paint();
    recorder.stop();
    await stopped;
    stream.getTracks().forEach((track) => track.stop());
    onProgress?.(1);
    return { blob: new Blob(parts, { type: format.mime.split(';')[0] }), extension: format.extension };
  } finally {
    video.pause();
    video.remove();
    URL.revokeObjectURL(sourceUrl);
    audioContext.close().catch(() => undefined);
  }
}
