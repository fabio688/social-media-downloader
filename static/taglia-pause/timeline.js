// Draws the audio level of the whole video with the cut pauses (red) and hesitations (orange)
// marked, plus the playhead.
// Clicking or dragging on it moves the preview.

const LOW_DB = -60;
const COLORS = {
  kept: '#1769e0', cut: '#e4a1a1', cutBackground: '#fdeeee',
  hesitation: '#eba55b', hesitationBackground: '#fdf0e1', playhead: '#121a2b',
};

function loudestInRange(levels, from, to) {
  let loudest = LOW_DB;
  for (let i = from; i < to; i += 1) if (levels[i] > loudest) loudest = levels[i];
  return loudest;
}

function inside(ranges, time) {
  return ranges.some((range) => time >= range.start && time < range.end);
}

function barColor(cuts, hesitationCuts, time) {
  if (inside(hesitationCuts, time)) return COLORS.hesitation;
  return inside(cuts, time) ? COLORS.cut : COLORS.kept;
}

/**
 * @param {HTMLCanvasElement} canvas
 * @param {{getData: () => ({levels: Float32Array, cuts: Array<{start:number,end:number}>, hesitationCuts: Array<{start:number,end:number}>, duration: number}), getTime: () => number, onSeek: (time:number) => void}} options
 */
export function createTimeline(canvas, { getData, getTime, onSeek }) {
  const ctx = canvas.getContext('2d');

  function draw() {
    const { levels, cuts, hesitationCuts = [], duration } = getData();
    const ratio = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    if (canvas.width !== Math.round(width * ratio)) canvas.width = Math.round(width * ratio);
    if (canvas.height !== Math.round(height * ratio)) canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (!duration || !levels?.length) return;

    const secondsToX = (seconds) => (seconds / duration) * width;
    ctx.fillStyle = COLORS.cutBackground;
    const shade = (range) => ctx.fillRect(secondsToX(range.start), 0, Math.max(1, secondsToX(range.end - range.start)), height);
    cuts.forEach(shade);
    ctx.fillStyle = COLORS.hesitationBackground;
    hesitationCuts.forEach(shade);

    const barWidth = 2;
    const step = 3;
    const middle = height / 2;
    for (let x = 0; x < width; x += step) {
      const from = Math.floor((x / width) * levels.length);
      const to = Math.max(from + 1, Math.floor(((x + step) / width) * levels.length));
      const loudness = (loudestInRange(levels, from, to) - LOW_DB) / -LOW_DB;
      const barHeight = Math.max(2, loudness * (height - 8));
      ctx.fillStyle = barColor(cuts, hesitationCuts, ((x + step / 2) / width) * duration);
      ctx.fillRect(x, middle - barHeight / 2, barWidth, barHeight);
    }

    ctx.fillStyle = COLORS.playhead;
    ctx.fillRect(Math.min(width - 2, secondsToX(getTime())), 0, 2, height);
  }

  function seekFromPointer(event) {
    const { duration } = getData();
    const box = canvas.getBoundingClientRect();
    if (!duration || !box.width) return;
    onSeek(Math.max(0, Math.min(duration, ((event.clientX - box.left) / box.width) * duration)));
  }

  canvas.addEventListener('pointerdown', (event) => {
    canvas.setPointerCapture(event.pointerId);
    seekFromPointer(event);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (canvas.hasPointerCapture(event.pointerId)) seekFromPointer(event);
  });
  new ResizeObserver(draw).observe(canvas);

  return { draw };
}
