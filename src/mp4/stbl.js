import { fail } from './errors.js';
import { readAt, walkChildren } from './container.js';

const MAX_ENTRIES = 50_000_000;

function u32(buf, off) {
  return buf.readUInt32BE(off);
}

function u64(buf, off) {
  const v = buf.readBigUInt64BE(off);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
    fail(`64-bit value ${v} at byte ${off} is not addressable`, off, 'BAD_TABLE');
  }
  return Number(v);
}

function entryCount(body, countOff, minEntrySize, availableFrom, label) {
  if (countOff + 4 > body.length) fail(`truncated ${label} box`, countOff, 'BAD_TABLE');
  const count = u32(body, countOff);
  const available = body.length - availableFrom;
  if (count * minEntrySize > available) {
    fail(
      `${label} declares ${count} entries needing ${count * minEntrySize} bytes but only ${available} are present`,
      countOff,
      'BAD_TABLE',
    );
  }
  return count;
}

// Parse an in-memory stbl payload.  `payloadStart` is the absolute file offset
// of the first byte of that payload, so child-box positions can be reported and
// chunk-offset tables can be patched in place.
export function parseStbl(stbl, payloadStart) {
  let stsz = null;
  let chunkOffsets = null;
  let stsc = null;
  let p = 0;
  while (p + 8 <= stbl.length) {
    const size = u32(stbl, p);
    const type = stbl.toString('latin1', p + 4, p + 8);
    if (size < 8 || p + size > stbl.length) {
      fail(`bad child box '${type}' inside stbl at byte ${payloadStart + p}`, payloadStart + p, 'BAD_TABLE');
    }
    const body = stbl.subarray(p + 8, p + size);
    const bo = payloadStart + p + 8;
    const version = body[0];
    if (type === 'stsz') {
      if (version !== 0) fail(`unsupported stsz version ${version}`, bo, 'BAD_TABLE');
      if (body.length < 12) fail('truncated stsz box', bo, 'BAD_TABLE');
      const sampleSize = u32(body, 4);
      const sampleCount = u32(body, 8);
      if (sampleSize === 0 && sampleCount * 4 > body.length - 12) {
        fail(
          `stsz declares ${sampleCount} sample sizes but only ${body.length - 12} byte(s) are present`,
          bo,
          'BAD_TABLE',
        );
      }
      stsz = { sampleSize, sampleCount, sizes: sampleSize === 0 ? body.subarray(12) : null };
    } else if (type === 'stco' || type === 'co64') {
      if (version !== 0) fail(`unsupported ${type} version ${version}`, bo, 'BAD_TABLE');
      const width = type === 'stco' ? 4 : 8;
      const count = entryCount(body, 4, width, 8, type);
      const offsets = new Array(count);
      for (let i = 0; i < count; i += 1) {
        offsets[i] = width === 4 ? u32(body, 8 + i * 4) : u64(body, 8 + i * 8);
      }
      chunkOffsets = { type, offsets, tableOffset: bo + 8 };
    } else if (type === 'stsc') {      if (version !== 0) fail(`unsupported stsc version ${version}`, bo, 'BAD_TABLE');
      const count = entryCount(body, 4, 12, 8, 'stsc');
      const entries = new Array(count);
      let prev = 0;
      for (let i = 0; i < count; i += 1) {
        const first = u32(body, 8 + i * 12);
        const perChunk = u32(body, 12 + i * 12);
        const sdi = u32(body, 16 + i * 12);
        if (first < 1 || first <= prev) {
          fail(`stsc entry ${i} has invalid first_chunk ${first}`, bo + 8 + i * 12, 'BAD_TABLE');
        }
        if (perChunk < 1) fail(`stsc entry ${i} declares zero samples per chunk`, bo + 12 + i * 12, 'BAD_TABLE');
        if (sdi !== 1) fail(`stsc entry ${i} uses unsupported sample_description_index ${sdi}`, bo + 16 + i * 12, 'BAD_TABLE');
        prev = first;
        entries[i] = { first, perChunk };
      }
      stsc = entries;
    }
    p += size;
  }
  if (!stsz) fail('track sample table is missing stsz', payloadStart, 'MISSING_STSZ');
  if (!chunkOffsets) fail('track sample table is missing stco/co64', payloadStart, 'MISSING_STCO');
  if (!stsc) fail('track sample table is missing stsc', payloadStart, 'MISSING_STSC');
  return { stsz, chunkOffsets, stsc };
}

// Walk a file on disk and collect every stbl payload found under moov,
// following only the boxes that contain sample tables.
export async function collectTrackTables(fh, moov, fileSize) {
  const found = [];
  const readStbl = async (box) => {
    found.push({ box, data: await readAt(fh, box.size - box.headerSize, box.offset + box.headerSize) });
  };
  const walk = async (start, end) => {
    await walkChildren(fh, start, end, fileSize, async (box) => {
      if (box.type === 'trak' || box.type === 'mdia' || box.type === 'minf') {
        await walk(box.offset + box.headerSize, box.end);
      } else if (box.type === 'stbl') {
        await readStbl(box);
      }
    });
  };
  await walk(moov.offset + moov.headerSize, moov.end);
  return found.map(({ box, data }) => ({ box, ...parseStbl(data, box.offset + box.headerSize) }));
}

// Expand a track into per-sample {offset,size} in decode order and validate
// that every sample lies wholly inside one of the file's mdat payloads.
export function expandSamples(tbl, mdats) {
  const { stsz, chunkOffsets, stsc } = tbl;
  const n = stsz.sampleCount;
  const offsets = chunkOffsets.offsets;
  const samples = new Array(n);
  const chunkOf = new Int32Array(n);
  const indexInChunk = new Int32Array(n);

  if (n > 0 && offsets.length === 0) {
    fail('track declares samples but its chunk offset table is empty', tbl.box.offset, 'BAD_SAMPLE_TABLE');
  }

  const sizeAt = (i) => {
    if (stsz.sampleSize !== 0) return stsz.sampleSize;
    return u32(stsz.sizes, i * 4);
  };

  let sample = 0;
  let sc = 0;
  for (let chunk = 0; chunk < offsets.length && sample < n; chunk += 1) {
    while (sc + 1 < stsc.length && stsc[sc + 1].first <= chunk + 1) sc += 1;
    const perChunk = stsc[sc].perChunk;
    let pos = offsets[chunk];
    for (let k = 0; k < perChunk && sample < n; k += 1) {
      const size = sizeAt(sample);
      samples[sample] = { offset: pos, size };
      chunkOf[sample] = chunk;
      indexInChunk[sample] = k;
      pos += size;
      sample += 1;
    }
  }
  if (sample < n) {
    fail(`track declares ${n} samples but its chunk map covers only ${sample}`, tbl.box.offset, 'BAD_SAMPLE_TABLE');
  }

  for (let i = 0; i < n; i += 1) {
    const s = samples[i];
    if (s.size < 0) fail(`sample ${i} has negative size`, tbl.box.offset, 'BAD_SAMPLE_TABLE');
    const containing = mdats.find((m) => s.offset >= m.payloadStart && s.offset + s.size <= m.end);
    if (!containing) {
      const where = mdats.length
        ? mdats.map((m) => `[${m.payloadStart}, ${m.end})`).join(', ')
        : 'none';
      fail(
        `sample ${i} of track at byte ${tbl.box.offset} spans bytes [${s.offset}, ${s.offset + s.size}) which is outside every mdat payload (${where})`,
        s.offset,
        'SAMPLE_OUTSIDE_MDAT',
      );
    }
  }
  return { samples, chunkOf, indexInChunk };
}

export { u32 };
