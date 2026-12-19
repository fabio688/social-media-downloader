// Builds the compacted video in the browser: plays only the parts to keep into a canvas and
// records canvas + original audio with MediaRecorder. Runs in real time over the kept length.
//
// Two hidden players take turns: while one plays a part, the other already waits on the start
// of the next one, so each jump is instant and the recorder never has to pause. (Pausing the
// recorder across a seek would be simpler, but Safari keeps recording the frozen frame.)
import { pickRecorderFormat, scheduleFrame, waitFor } from '../shared/media.js';
import { totalLength } from './silence.js';

const FRAME_RATE = 30;
const VIDEO_BITS_PER_SECOND = 8_000_000;
// A frame starting this close to the end of a part already belongs to the cut that follows.
const END_TOLERANCE_S = 0.5 / FRAME_RATE;

async function seekTo(video, time) {
  const seeked = waitFor(video, 'seeked');
  video.currentTime = time;
  await seeked;
}

function createHiddenPlayer(sourceUrl) {
  const video = Object.assign(document.createElement('video'), { src: sourceUrl, playsInline: true, preload: 'auto' });
  video.setAttribute('aria-hidden', 'true');
  video.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  document.body.append(video);
  return video;
}

/**
 * Plays the parts one after another into `paint`, alternating the two players.
 * Starts `recorder` on the first frame and resolves when the last part has played.
 */
function playParts({ players, recorder, keeps, paint, onProgress }) {
  const total = totalLength(keeps);
  const playerFor = (part) => players[part % 2];
  // ready[i % 2]: the seek that puts playerFor(i) on the start of part i.
  const ready = [seekTo(players[0], keeps[0].start), keeps.length > 1 ? seekTo(players[1], keeps[1].start) : Promise.resolve()];
  let index = 0;
  let finishedSeconds = 0;
  let switching = false;
  let settled = false;

  return new Promise((resolve, reject) => {
    const settle = (error) => {
      if (settled) return;
      settled = true;
      players.forEach((player) => player.pause());
      if (error) reject(error);
      else resolve();
    };

    async function startPart() {
      const player = playerFor(index);
      await ready[index % 2];
      paint(player);
      await player.play();
      switching = false;
      scheduleFrame(player, (_now, metadata) => onFrame(player, metadata));
    }

    async function nextPart() {
      if (switching || settled) return;
      switching = true;
      const finished = playerFor(index);
      finished.pause();
      finishedSeconds += keeps[index].end - keeps[index].start;
      index += 1;
      if (index >= keeps.length) {
        settle();
        return;
      }
      // The player that just finished gets ready for the part after this one.
      if (index + 1 < keeps.length) ready[(index + 1) % 2] = seekTo(finished, keeps[index + 1].start);
      await startPart();
    }

    function onFrame(player, metadata) {
      if (settled || switching || player !== playerFor(index)) return;
      const time = metadata?.mediaTime ?? player.currentTime;
      if (time >= keeps[index].end - END_TOLERANCE_S) {
        nextPart().catch(settle);
        return;
      }
      // Start recording on the first real frame, so the file does not open on a frozen image.
      if (recorder.state === 'inactive') recorder.start(1000);
      paint(player);
      onProgress?.(Math.min(1, (finishedSeconds + Math.max(0, time - keeps[index].start)) / total));
      scheduleFrame(player, (_now, next) => onFrame(player, next));
    }

    // A part that runs to the end of the file gets no further frame callback, only "ended".
    players.forEach((player) => player.addEventListener('ended', () => {
      if (player === playerFor(index)) nextPart().catch(settle);
    }));
    switching = true;
    startPart().catch(settle);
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
  // gesture (Safari) allow audio playback and the AudioContext starts in the "running" state.
  const sourceUrl = URL.createObjectURL(file);
  const players = [createHiddenPlayer(sourceUrl), createHiddenPlayer(sourceUrl)];
  const audioContext = new AudioContext();
  const unlocked = players.map((player) => player.play().then(() => player.pause()).catch(() => undefined));
  let stream = null;
  try {
    await Promise.all(players.map((player) => waitFor(player, 'loadedmetadata')));
    await Promise.all(unlocked);
    const [first] = players;
    const canvas = Object.assign(document.createElement('canvas'), { width: first.videoWidth, height: first.videoHeight });
    if (!canvas.width || !canvas.height) throw new Error('Il file non contiene una traccia video.');
    const ctx = canvas.getContext('2d');
    const paint = (player) => ctx.drawImage(player, 0, 0, canvas.width, canvas.height);
    stream = canvas.captureStream(FRAME_RATE);
    const destination = audioContext.createMediaStreamDestination();
    players.forEach((player) => audioContext.createMediaElementSource(player).connect(destination));
    destination.stream.getAudioTracks().forEach((track) => stream.addTrack(track));

    const recorder = new MediaRecorder(stream, { mimeType: format.mime, videoBitsPerSecond: VIDEO_BITS_PER_SECOND });
    const parts = [];
    recorder.addEventListener('dataavailable', (event) => { if (event.data.size) parts.push(event.data); });
    const stopped = waitFor(recorder, 'stop');

    await audioContext.resume();
    await playParts({ players, recorder, keeps, paint, onProgress });
    if (recorder.state === 'inactive') throw new Error('Non sono riuscito a riprodurre il video.');
    recorder.stop();
    await stopped;
    onProgress?.(1);
    return { blob: new Blob(parts, { type: format.mime.split(';')[0] }), extension: format.extension };
  } finally {
    stream?.getTracks().forEach((track) => track.stop());
    players.forEach((player) => {
      player.pause();
      player.remove();
    });
    URL.revokeObjectURL(sourceUrl);
    audioContext.close().catch(() => undefined);
  }
}
