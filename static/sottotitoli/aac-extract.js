// Pulls the AAC audio track out of an MP4/MOV file and rewraps it as an ADTS stream.
// Safari's decodeAudioData rejects QuickTime (.mov) containers, including every iPhone video,
// but decodes a bare ADTS AAC stream. iPhone files can also carry several audio tracks
// (AAC + spatial "apac"): we pick the first AAC one. Pure code, no DOM: runs under node --test.

const ADTS_HEADER_BYTES = 7;
const AAC_LC = 2;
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

function findAacTrack(view, trak) {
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
  return table && table.sizes.length ? { config, table } : null;
}

/**
 * @param {ArrayBuffer} buffer the whole MP4/MOV file
 * @returns {{adts: Uint8Array, sampleRate: number, channels: number} | null} null when no AAC track exists
 */
export function extractAacAsAdts(buffer) {
  const view = new DataView(buffer);
  const moov = readBoxes(view, 0, view.byteLength).find((box) => box.type === 'moov');
  if (!moov) return null;
  const track = readBoxes(view, moov.start, moov.end).filter((box) => box.type === 'trak').map((trak) => findAacTrack(view, trak)).find(Boolean);
  if (!track) return null;
  const ranges = sampleRanges(track.table).filter(({ offset, size }) => offset + size <= view.byteLength);
  const total = ranges.reduce((sum, { size }) => sum + size + ADTS_HEADER_BYTES, 0);
  const adts = new Uint8Array(total);
  const source = new Uint8Array(buffer);
  let cursor = 0;
  for (const { offset, size } of ranges) {
    adts.set(adtsHeader(track.config, size), cursor);
    adts.set(source.subarray(offset, offset + size), cursor + ADTS_HEADER_BYTES);
    cursor += size + ADTS_HEADER_BYTES;
  }
  return { adts, sampleRate: SAMPLE_RATES[track.config.frequencyIndex], channels: track.config.channelConfig };
}
