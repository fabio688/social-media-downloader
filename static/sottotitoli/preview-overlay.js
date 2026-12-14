// Live caption preview: a canvas laid exactly over the picture of the <video> that draws the
// current cue with drawCaption, the same function used for the exported video.
import { activeWordIndex, cueAt } from './cues.js';
import { drawCaption, fontString } from './caption-style.js';

function scheduleFrame(video, callback) {
  if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(callback);
  else requestAnimationFrame(callback);
}

/** The rectangle the picture occupies inside the element (videos are letterboxed, object-fit: contain). */
function pictureRect(video) {
  const { videoWidth, videoHeight, clientWidth, clientHeight } = video;
  if (!videoWidth || !videoHeight || !clientWidth || !clientHeight) return null;
  const scale = Math.min(clientWidth / videoWidth, clientHeight / videoHeight);
  const width = videoWidth * scale;
  const height = videoHeight * scale;
  return {
    left: video.offsetLeft + (clientWidth - width) / 2,
    top: video.offsetTop + (clientHeight - height) / 2,
    width,
    height,
  };
}

/**
 * @param {HTMLVideoElement} video  must sit in a positioned container
 * @param {{getCues: () => Array<{start:number,end:number,text:string}>, getStyle: () => object}} source
 */
export function createCaptionOverlay(video, { getCues, getStyle }) {
  const canvas = document.createElement('canvas');
  canvas.className = 'caption-overlay';
  canvas.setAttribute('aria-hidden', 'true');
  video.after(canvas);
  const ctx = canvas.getContext('2d');
  let looping = false;

  // While paused outside any cue, show the next one (first word lit) so style changes are always visible.
  function captionAt(time) {
    const cues = getCues();
    const active = cueAt(cues, time);
    if (active) return { text: active.text, spoken: activeWordIndex(active, time) };
    if (!video.paused || !cues.length) return { text: '', spoken: -1 };
    return { text: (cues.find((cue) => cue.start >= time) || cues[cues.length - 1]).text, spoken: 0 };
  }

  function redraw() {
    const rect = pictureRect(video);
    canvas.hidden = !rect;
    if (!rect) return;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(rect.width * ratio);
    const height = Math.round(rect.height * ratio);
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
    Object.assign(canvas.style, {
      left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`,
    });
    ctx.clearRect(0, 0, width, height);
    const { text, spoken } = captionAt(video.currentTime);
    drawCaption(ctx, text, width, height, getStyle(), spoken);
  }

  function loop() {
    redraw();
    looping = !video.paused && !video.ended;
    if (looping) scheduleFrame(video, loop);
  }

  video.addEventListener('play', () => { if (!looping) loop(); });
  ['pause', 'seeked', 'loadedmetadata', 'loadeddata', 'emptied'].forEach((name) => video.addEventListener(name, redraw));
  if (typeof ResizeObserver === 'function') new ResizeObserver(redraw).observe(video);
  else window.addEventListener('resize', redraw);

  /** Redraws now with whatever font is ready, and again once the chosen web font has loaded. */
  function refreshFont() {
    redraw();
    document.fonts?.load(fontString(getStyle(), 48)).then(redraw).catch(() => undefined);
  }

  return { redraw, refreshFont };
}
