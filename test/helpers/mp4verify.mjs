// Independent MP4 box/table utilities for verification.  Deliberately separate
// from the server code so a bug cannot hide by testing itself.
import fs from 'node:fs';

export function boxes(buf, start = 0, end = buf.length) {
  const out = [];
  let p = start;
  while (p < end) {
    if (end - p < 8) throw new Error(`trailing ${end - p} bytes at ${p}`);
    let size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    let header = 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(p + 8));
      header = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < header || p + size > end) throw new Error(`bad box ${type} at ${p} size ${size}`);
    out.push({ type, start: p, size, header, end: p + size, payloadStart: p + header });
    p += size;
  }
  return out;
}

export function children(buf, box) {
  return boxes(buf, box.payloadStart, box.end);
}

export function findPath(buf, path) {
  let list = boxes(buf);
  let box = null;
  for (const type of path) {
    box = list.find((b) => b.type === type);
    if (!box) return null;
    list = ['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(type) ? children(buf, box) : [];
  }
  return box;
}

function readTables(buf, stbl) {
  const kids = children(buf, stbl);
  const get = (t) => kids.find((k) => k.type === t);
  const stszBox = get('stsz');
  const version = buf[stszBox.payloadStart];
  const sampleSize = buf.readUInt32BE(stszBox.payloadStart + 4);
  const sampleCount = buf.readUInt32BE(stszBox.payloadStart + 8);
  const sizes = [];
  for (let i = 0; i < sampleCount; i += 1) {
    sizes.push(sampleSize === 0 ? buf.readUInt32BE(stszBox.payloadStart + 12 + i * 4) : sampleSize);
  }

  const stcoBox = get('stco') || get('co64');
  const is64 = stcoBox.type === 'co64';
  const count = buf.readUInt32BE(stcoBox.payloadStart + 4);
  const chunkOffsets = [];
  for (let i = 0; i < count; i += 1) {
    const off = stcoBox.payloadStart + 8 + i * (is64 ? 8 : 4);
    chunkOffsets.push(is64 ? Number(buf.readBigUInt64BE(off)) : buf.readUInt32BE(off));
  }

  const stscBox = get('stsc');
  const scCount = buf.readUInt32BE(stscBox.payloadStart + 4);
  const stsc = [];
  for (let i = 0; i < scCount; i += 1) {
    const o = stscBox.payloadStart + 8 + i * 12;
    stsc.push({ first: buf.readUInt32BE(o), perChunk: buf.readUInt32BE(o + 4) });
  }

  const samples = [];
  let sample = 0;
  for (let chunk = 0; chunk < chunkOffsets.length && sample < sampleCount; chunk += 1) {
    let entry = stsc[0];
    for (const e of stsc) if (e.first <= chunk + 1) entry = e;
    let pos = chunkOffsets[chunk];
    for (let k = 0; k < entry.perChunk && sample < sampleCount; k += 1) {
      samples.push({ offset: pos, size: sizes[sample] });
      pos += sizes[sample];
      sample += 1;
    }
  }
  return { samples, chunkOffsets, sizes };
}

// Return the raw sample bytes of every track in decode order.
export function extractSamples(buf, start = 0, end = buf.length) {
  const top = boxes(buf, start, end);
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) throw new Error('no moov');
  const tracks = [];
  for (const trak of children(buf, moov).filter((b) => b.type === 'trak')) {
    const mdia = children(buf, trak).find((b) => b.type === 'mdia');
    const minf = children(buf, mdia).find((b) => b.type === 'minf');
    const stbl = children(buf, minf).find((b) => b.type === 'stbl');
    const { samples } = readTables(buf, stbl);
    tracks.push(samples.map((s) => Buffer.from(buf.subarray(s.offset, s.offset + s.size))));
  }
  return tracks;
}

// Absolute [start, end) of every sample of every track.
export function sampleSpans(buf, start = 0, end = buf.length) {
  const top = boxes(buf, start, end);
  const moov = top.find((b) => b.type === 'moov');
  const out = [];
  for (const trak of children(buf, moov).filter((b) => b.type === 'trak')) {
    const mdia = children(buf, trak).find((b) => b.type === 'mdia');
    const minf = children(buf, mdia).find((b) => b.type === 'minf');
    const stbl = children(buf, minf).find((b) => b.type === 'stbl');
    const { samples } = readTables(buf, stbl);
    for (const s of samples) out.push([s.offset, s.offset + s.size]);
  }
  return out;
}

export function trackInfo(buf, start = 0, end = buf.length) {
  const top = boxes(buf, start, end);
  const moov = top.find((b) => b.type === 'moov');
  const out = [];
  for (const trak of children(buf, moov).filter((b) => b.type === 'trak')) {
    const mdia = children(buf, trak).find((b) => b.type === 'mdia');
    const minf = children(buf, mdia).find((b) => b.type === 'minf');
    const stbl = children(buf, minf).find((b) => b.type === 'stbl');
    const t = readTables(buf, stbl);
    out.push({ count: t.samples.length, first: t.samples[0], chunkCount: t.chunkOffsets.length });
  }
  return out;
}

export function topTypes(buf) {
  return boxes(buf).map((b) => b.type);
}

export function fileBoxes(path) {
  const buf = fs.readFileSync(path);
  return boxes(buf);
}
