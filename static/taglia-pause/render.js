// Builds the compacted video in the browser and records it with MediaRecorder, in real time over
// the kept length.
//
// The sound leads: it is decoded beforehand and every part is scheduled to the sample, so the
// speech has no gaps. The pictures follow: two hidden, muted players take turns drawing on a
// canvas, and while one plays a part the other waits on the start of the next. (Recording the
// sound of the players themselves leaves 0.8 seconds of silence at every cut in Safari, which is
// how long a player with sound takes to start there. A muted one takes 0.05.)
import { decodeAudioBuffer, pickRecorderFormat, waitFor } from '../shared/media.js';

const FRAME_RATE = 30;
const VIDEO_BITS_PER_SECOND = 8_000_000;
// Phones film in 4K, which is more than the recorder's H.264 level allows and more than a phone
// can draw and encode in real time.
const MAX_LONG_SIDE = 1920;
// A muted player needs about this long to start moving.
const PLAYER_START_S = 0.05;
// Time between the order to start and the first sound, so nothing is scheduled in the past.
const LEAD_S = 0.05;
// Fades at each cut, too short to hear, that avoid clicks.
const FADE_S = 0.005;
// A player this far from the sound speeds up or slows down until it is back in step.
const MAX_DRIFT_S = 0.06;
const MIN_RATE = 0.75;
const MAX_RATE = 1.5;

/** Where each kept part lands in the exported video: it plays from `from` to `to`. */
export function layoutParts(keeps) {
  let cursor = 0;
  return keeps.map(({ start, end }) => {
    const from = cursor;
    cursor += end - start;
    return { start, end, from, to: cursor };
  });
}

/** Speed that brings a player back in step: `drift` is how far ahead of the sound it is. */
export function catchUpRate(drift) {
  if (Math.abs(drift) <= MAX_DRIFT_S) return 1;
  return Math.min(MAX_RATE, Math.max(MIN_RATE, 1 - drift));
}

/** The size of the exported video: the original one, scaled down when it is larger than Full HD. */
export function outputSize(width, height, maxLongSide = MAX_LONG_SIDE) {
  const scale = Math.min(1, maxLongSide / Math.max(width, height, 1));
  // H.264 needs even sides.
  const even = (side) => Math.round((side * scale) / 2) * 2;
  return scale === 1 ? { width, height } : { width: even(width), height: even(height) };
}

function createHiddenPlayer(sourceUrl) {
  const video = Object.assign(document.createElement('video'), { src: sourceUrl, muted: true, playsInline: true, preload: 'auto' });
  video.setAttribute('aria-hidden', 'true');
  video.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  document.body.append(video);
  return video;
}

async function seekTo(video, time) {
  const seeked = waitFor(video, 'seeked');
  video.currentTime = time;
  await seeked;
}

/** Queues the sound of every part, one right after the other, from `startAt` on. */
function scheduleSound({ context, destination, buffer, offset, parts, startAt }) {
  for (const part of parts) {
    const length = part.to - part.from;
    const at = startAt + part.from;
    const from = part.start + offset;
    // The file's sound can start after its pictures: then the part opens with silence.
    const late = Math.max(0, -from);
    if (late >= length || from >= buffer.duration) continue;
    const fade = Math.min(FADE_S, length / 2);
    const gain = new GainNode(context, { gain: 0 });
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(1, at + fade);
    gain.gain.setValueAtTime(1, at + length - fade);
    gain.gain.linearRampToValueAtTime(0, at + length);
    const source = new AudioBufferSourceNode(context, { buffer });
    source.connect(gain).connect(destination);
    source.start(at + late, Math.max(0, from), length - late);
  }
}

/** Draws the part being heard until the last one ends. `clock` gives the seconds since the start. */
function followSound({ players, parts, clock, paint, onProgress }) {
  const total = parts[parts.length - 1].to;
  const playerFor = (part) => players[part % 2];
  // Index of the part each player has been sent to, once it is really there.
  const ready = players.map((_, i) => i);
  const prepare = (index) => {
    ready[index % 2] = -1;
    seekTo(playerFor(index), parts[index].start).then(() => { ready[index % 2] = index; }).catch(() => undefined);
  };
  let index = 0;
  let started = -1;

  return new Promise((resolve, reject) => {
    const onHidden = () => {
      if (document.hidden) settle(new Error('La creazione del video si è interrotta perché la pagina è finita in secondo piano. Riprova tenendola aperta.'));
    };
    const settle = (error) => {
      document.removeEventListener('visibilitychange', onHidden);
      players.forEach((player) => player.pause());
      if (error) reject(error);
      else resolve();
    };
    const start = (part) => {
      started = part;
      playerFor(part).playbackRate = 1;
      playerFor(part).play().catch(() => undefined);
    };

    function draw() {
      if (document.hidden) return;
      const time = clock();
      if (time >= total) {
        settle();
        return;
      }
      while (time >= parts[index].to) {
        playerFor(index).pause();
        index += 1;
        // The player that just finished gets ready for the part after this one.
        if (index + 1 < parts.length) prepare(index + 1);
      }
      const upcoming = index + 1 < parts.length && parts[index].to - time <= PLAYER_START_S ? index + 1 : index;
      if (started < upcoming && ready[upcoming % 2] === upcoming) start(upcoming);
      if (ready[index % 2] === index) {
        const player = playerFor(index);
        const rate = catchUpRate(player.currentTime - (parts[index].start + time - parts[index].from));
        if (Math.abs(player.playbackRate - rate) > 0.05 || (rate === 1 && player.playbackRate !== 1)) player.playbackRate = rate;
        paint(player);
      }
      onProgress?.(Math.max(0, time) / total);
      requestAnimationFrame(draw);
    }

    document.addEventListener('visibilitychange', onHidden);
    draw();
  });
}

/**
 * @param {{file: File, keeps: Array<{start:number,end:number}>, onProgress?: (ratio:number)=>void}} options
 * @returns {Promise<{blob: Blob, extension: string}>}
 */
export async function renderCompactedVideo({ file, keeps, onProgress }) {
  const format = pickRecorderFormat();
  if (!format) throw new Error('Questo browser non può registrare video. Prova con Chrome, Edge o Safari aggiornati.');
  if (!keeps.length) throw new Error('Con queste impostazioni non resta niente da esportare.');

  // Everything up to the first await runs inside the user's click, so browsers that require a
  // gesture (Safari) let the AudioContext run and the players start later on their own.
  const sourceUrl = URL.createObjectURL(file);
  const players = [createHiddenPlayer(sourceUrl), createHiddenPlayer(sourceUrl)];
  const context = new AudioContext();
  const running = context.resume();
  const unlocked = players.map((player) => player.play().then(() => player.pause()).catch(() => undefined));
  let stream = null;
  try {
    await Promise.all(players.map((player) => (player.readyState ? undefined : waitFor(player, 'loadedmetadata'))));
    await Promise.all([running, ...unlocked]);
    const [first] = players;
    const canvas = Object.assign(document.createElement('canvas'), outputSize(first.videoWidth, first.videoHeight));
    if (!canvas.width || !canvas.height) throw new Error('Il file non contiene una traccia video.');
    const ctx = canvas.getContext('2d');
    const paint = (player) => ctx.drawImage(player, 0, 0, canvas.width, canvas.height);

    const { buffer, offset } = await decodeAudioBuffer(context, file);
    const parts = layoutParts(keeps);
    await Promise.all(parts.slice(0, 2).map((part, i) => seekTo(players[i], part.start)));
    paint(first);

    stream = canvas.captureStream(FRAME_RATE);
    const destination = context.createMediaStreamDestination();
    destination.stream.getAudioTracks().forEach((track) => stream.addTrack(track));
    const recorder = new MediaRecorder(stream, { mimeType: format.mime, videoBitsPerSecond: VIDEO_BITS_PER_SECOND });
    const chunks = [];
    recorder.addEventListener('dataavailable', (event) => { if (event.data.size) chunks.push(event.data); });
    const stopped = waitFor(recorder, 'stop');

    recorder.start(1000);
    const startAt = context.currentTime + LEAD_S;
    scheduleSound({ context, destination, buffer, offset, parts, startAt });
    await followSound({ players, parts, clock: () => context.currentTime - startAt, paint, onProgress });
    recorder.stop();
    await stopped;
    onProgress?.(1);
    return { blob: new Blob(chunks, { type: format.mime.split(';')[0] }), extension: format.extension };
  } finally {
    stream?.getTracks().forEach((track) => track.stop());
    players.forEach((player) => {
      player.pause();
      player.remove();
    });
    URL.revokeObjectURL(sourceUrl);
    context.close().catch(() => undefined);
  }
}
