// Pulls the AAC audio track out of an MP4/MOV file and rewraps it as an ADTS stream.
// Safari's decodeAudioData rejects QuickTime (.mov) containers, including every iPhone video,
// but decodes a bare ADTS AAC stream. iPhone files can also carry several audio tracks
// (AAC + spatial "apac"): we pick the first AAC one. Pure code, no DOM: runs under node --test.

const ADTS_HEADER_BYTES = 7;
const AAC_LC = 2;
const SAMPLES_PER_FRAME = 1024;
const SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function fourcc(view, offset) {
  return String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
}

/** Lists the boxes between start and end: [{type, start (payload), end}]. */
function readBoxes(view, start, end) {
  const boxes = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = view.getUint32(offset);
    const type = fourcc(view, offset + 4);
    let header = 8;
    if (size === 1) {
      size = Number(view.getBigUint64(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) break;
    boxes.push({ type, start: offset + header, end: offset + size });
    offset += size;
  }
  return boxes;
}

function child(view, box, type) {
  return readBoxes(view, box.start, box.end).find((item) => item.type === type) || null;
}

function descend(view, box, types) {
  return types.reduce((current, type) => (current ? child(view, current, type) : null), box);
}

function readDescriptorLength(view, offset) {
  let length = 0;
  let cursor = offset;
  for (let i = 0; i < 4; i += 1) {
    const byte = view.getUint8(cursor);
    cursor += 1;
    length = (length << 7) | (byte & 0x7f);
    if (!(byte & 0x80)) break;
  }
  return { length, next: cursor };
}

/** Finds the AudioSpecificConfig inside an esds box and decodes the three fields ADTS needs. */
function parseEsds(view, start, end) {
  let offset = start + 4; // version + flags
  while (offset < end) {
    const tag = view.getUint8(offset);
    const { length, next } = readDescriptorLength(view, offset + 1);
    if (tag === 0x03) {
      const flags = view.getUint8(next + 2);
      offset = next + 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x20 ? 1 + view.getUint8(next + 3) : 0) + (flags & 0x40 ? 2 : 0);
    } else if (tag === 0x04) {
      offset = next + 13;
    } else if (tag === 0x05) {
      const first = view.getUint8(next);
      const second = view.getUint8(next + 1);
      return { objectType: first >> 3, frequencyIndex: ((first & 0x07) << 1) | (second >> 7), channelConfig: (second >> 3) & 0x0f };
    } else {
      offset = next + length;
    }
  }
  return null;
}

/** Searches an mp4a sample entry for its esds box (QuickTime v1/v2 entries nest it in "wave"). */
function findAudioConfig(view, entryStart, entryEnd) {
  for (let offset = entryStart; offset + 8 <= entryEnd; offset += 1) {
    if (fourcc(view, offset + 4) !== 'esds') continue;
    const size = view.getUint32(offset);
    if (size >= 12 && offset + size <= entryEnd) return parseEsds(view, offset + 8, offset + size);
  }
  return null;
}

function readSampleTable(view, stbl) {
  const stsz = child(view, stbl, 'stsz');
  const stsc = child(view, stbl, 'stsc');
  const stco = child(view, stbl, 'stco') || child(view, stbl, 'co64');
  if (!stsz || !stsc || !stco) return null;
  const uniformSize = view.getUint32(stsz.start + 4);
  const sampleCount = view.getUint32(stsz.start + 8);
  const sizes = Array.from({ length: sampleCount }, (_, i) => uniformSize || view.getUint32(stsz.start + 12 + i * 4));
  const chunkRuns = Array.from({ length: view.getUint32(stsc.start + 4) }, (_, i) => ({
    firstChunk: view.getUint32(stsc.start + 8 + i * 12),
    samplesPerChunk: view.getUint32(stsc.start + 12 + i * 12),
  }));
  const is64 = stco.type === 'co64';
  const chunkOffsets = Array.from({ length: view.getUint32(stco.start + 4) }, (_, i) => (
    is64 ? Number(view.getBigUint64(stco.start + 8 + i * 8)) : view.getUint32(stco.start + 8 + i * 4)
  ));
  return { sizes, chunkRuns, chunkOffsets };
}

/** Absolute byte ranges of every sample, in decode order. */
function sampleRanges({ sizes, chunkRuns, chunkOffsets }) {
  const ranges = [];
  let sample = 0;
  chunkOffsets.forEach((chunkOffset, chunkIndex) => {
    const run = [...chunkRuns].reverse().find((item) => item.firstChunk <= chunkIndex + 1);
    let offset = chunkOffset;
    for (let i = 0; run && i < run.samplesPerChunk && sample < sizes.length; i += 1) {
      ranges.push({ offset, size: sizes[sample] });
      offset += sizes[sample];
      sample += 1;
    }
  });
  return ranges;
}

function adtsHeader(config, frameLength) {
  const profile = (config.objectType >= 1 && config.objectType <= 4 ? config.objectType : AAC_LC) - 1;
  const length = frameLength + ADTS_HEADER_BYTES;
  return [
    0xff,
    0xf1,
    (profile << 6) | (config.frequencyIndex << 2) | ((config.channelConfig >> 2) & 0x01),
    ((config.channelConfig & 0x03) << 6) | ((length >> 11) & 0x03),
    (length >> 3) & 0xff,
    ((length & 0x07) << 5) | 0x1f,
    0xfc,
  ];
}

/**
 * Seconds of the track that come before the start of the video: encoders put a little silence in
 * front of the audio and tell players, in the edit list, to skip it. Negative when the audio
 * starts later than the video.
 */
function readLeadIn(view, trak, mdia, movieTimescale) {
  const elst = descend(view, trak, ['edts', 'elst']);
  const mdhd = child(view, mdia, 'mdhd');
  if (!elst || !mdhd) return 0;
  const isLong = view.getUint8(elst.start) === 1;
  const timescale = view.getUint32(mdhd.start + (view.getUint8(mdhd.start) === 1 ? 20 : 12));
  const entryBytes = isLong ? 20 : 12;
  let delay = 0;
  for (let i = 0; i < view.getUint32(elst.start + 4); i += 1) {
    const entry = elst.start + 8 + i * entryBytes;
    const duration = isLong ? Number(view.getBigUint64(entry)) : view.getUint32(entry);
    const mediaTime = isLong ? Number(view.getBigInt64(entry + 8)) : view.getInt32(entry + 4);
    if (mediaTime >= 0) return timescale ? mediaTime / timescale - delay : 0;
    delay += movieTimescale ? duration / movieTimescale : 0;
  }
  return 0;
}

function readMovieTimescale(view, moov) {
  const mvhd = child(view, moov, 'mvhd');
  return mvhd ? view.getUint32(mvhd.start + (view.getUint8(mvhd.start) === 1 ? 20 : 12)) : 0;
}

function findAacTrack(view, trak, movieTimescale) {
  const mdia = child(view, trak, 'mdia');
  const hdlr = mdia && child(view, mdia, 'hdlr');
  if (!hdlr || fourcc(view, hdlr.start + 8) !== 'soun') return null;
  const stbl = descend(view, mdia, ['minf', 'stbl']);
  const stsd = stbl && child(view, stbl, 'stsd');
  if (!stsd) return null;
  const [entry] = readBoxes(view, stsd.start + 8, stsd.end);
  if (!entry || entry.type !== 'mp4a') return null;
  const config = findAudioConfig(view, entry.start, entry.end);
  if (!config || config.frequencyIndex >= SAMPLE_RATES.length || !config.channelConfig) return null;
  const table = readSampleTable(view, stbl);
  return table && table.sizes.length ? { config, table, leadIn: readLeadIn(view, trak, mdia, movieTimescale) } : null;
}

/** Finds the "moov" box (the index of the file) reading only the box headers along the way. */
async function readMoov(file) {
  let offset = 0;
  while (offset + 8 <= file.size) {
    const header = new DataView(await file.slice(offset, offset + 16).arrayBuffer());
    let size = header.getUint32(0);
    if (size === 1 && header.byteLength >= 16) size = Number(header.getBigUint64(8));
    else if (size === 0) size = file.size - offset;
    if (size < 8 || offset + size > file.size) return null;
    if (fourcc(header, 4) === 'moov') return new DataView(await file.slice(offset, offset + size).arrayBuffer());
    offset += size;
  }
  return null;
}

/** Joins samples stored one after the other, so each stretch of audio is a single read. */
function contiguousRuns(ranges) {
  const runs = [];
  for (const range of ranges) {
    const last = runs[runs.length - 1];
    if (last && last.offset + last.size === range.offset) {
      last.size += range.size;
      last.samples.push(range.size);
    } else {
      runs.push({ offset: range.offset, size: range.size, samples: [range.size] });
    }
  }
  return runs;
}

/**
 * Reads only the file's index and its audio, never the pictures: a phone video of hundreds of MB
 * has a few MB of audio, and loading it whole can get the page killed.
 * @param {Blob} file an MP4/MOV file
 * @returns {Promise<{adts: Uint8Array, sampleRate: number, channels: number, duration: number, leadIn: number} | null>}
 *   `duration`: seconds of audio in the stream; `leadIn`: how many of them come before the video
 *   starts. Null when no AAC track exists
 */
export async function extractAacAsAdts(file) {
  const view = await readMoov(file);
  if (!view) return null;
  const [moov] = readBoxes(view, 0, view.byteLength);
  if (!moov) return null;
  const movieTimescale = readMovieTimescale(view, moov);
  const track = readBoxes(view, moov.start, moov.end).filter((box) => box.type === 'trak')
    .map((trak) => findAacTrack(view, trak, movieTimescale)).find(Boolean);
  if (!track) return null;
  const ranges = sampleRanges(track.table).filter(({ offset, size }) => offset + size <= file.size);
  const adts = new Uint8Array(ranges.reduce((sum, { size }) => sum + size + ADTS_HEADER_BYTES, 0));
  let cursor = 0;
  for (const run of contiguousRuns(ranges)) {
    const source = new Uint8Array(await file.slice(run.offset, run.offset + run.size).arrayBuffer());
    let position = 0;
    for (const size of run.samples) {
      adts.set(adtsHeader(track.config, size), cursor);
      adts.set(source.subarray(position, position + size), cursor + ADTS_HEADER_BYTES);
      position += size;
      cursor += size + ADTS_HEADER_BYTES;
    }
  }
  const sampleRate = SAMPLE_RATES[track.config.frequencyIndex];
  return {
    adts, sampleRate, channels: track.config.channelConfig, duration: (ranges.length * SAMPLES_PER_FRAME) / sampleRate, leadIn: track.leadIn,
  };
}
