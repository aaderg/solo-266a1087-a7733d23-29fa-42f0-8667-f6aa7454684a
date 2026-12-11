// Parser-level tests that do not need a running server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyzeMp4 } from '../src/mp4/analyze.js';
import { extractSamples } from './helpers/mp4verify.mjs';
import { readFixture, fixturePath } from './helpers/fixtures.mjs';

async function analyzeBytes(buf) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mp4-analyze-'));
  const file = path.join(dir, 'in.mp4');
  await fsp.writeFile(file, buf);
  const fh = await fsp.open(file, 'r');
  try {
    return await analyzeMp4(fh, buf.length);
  } finally {
    await fh.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

function assemble(layout, source) {
  const parts = layout.segments.map((s) => s.buf ?? source.subarray(s.srcStart, s.srcStart + s.length));
  return Buffer.concat(parts);
}

test('faststart analysis returns the identity layout', async () => {
  const src = readFixture('fast.mp4');
  const a = await analyzeBytes(src);
  assert.equal(a.faststart, true);
  assert.equal(a.layout.length, src.length);
  assert.equal(a.layout.segments.length, 1);
  assert.ok(assemble(a.layout, src).equals(src));
});

test('moov-at-end analysis is a permutation of the same bytes', async () => {
  const src = readFixture('tail.mp4');
  const a = await analyzeBytes(src);
  assert.equal(a.faststart, false);
  assert.equal(a.layout.length, src.length);
  const out = assemble(a.layout, src);
  // The media bytes (everything except the moov box) appear unchanged; only the
  // chunk-offset table inside moov is patched.
  const { boxes } = await import('./helpers/mp4verify.mjs');
  const srcMoov = boxes(src).find((b) => b.type === 'moov');
  const outMoov = boxes(out).find((b) => b.type === 'moov');
  const srcRest = Buffer.concat([src.subarray(0, srcMoov.start), src.subarray(srcMoov.end)]);
  const outRest = Buffer.concat([out.subarray(0, outMoov.start), out.subarray(outMoov.end)]);
  assert.ok(outRest.equals(srcRest), 'all non-moov bytes must be served verbatim');
  assert.deepEqual(extractSamples(out), extractSamples(src));
});

test('multiple mdats are handled and samples stay inside them', async () => {
  // Split tail.mp4's single mdat at a chunk boundary.  Truly cutting a sample in
  // half would make the file invalid, so split before the chunk that starts
  // after the midpoint.
  const src = readFixture('tail.mp4');
  const { boxes, children } = await import('./helpers/mp4verify.mjs');
  const mdat = boxes(src).find((b) => b.type === 'mdat');
  const moov = boxes(src).find((b) => b.type === 'moov');
  // Split at a point where no sample spans the cut.  Chunks are interleaved in
  // this file, so look for a gap between the end of one sample and the start of
  // the next across both tracks.
  const { sampleSpans } = await import('./helpers/mp4verify.mjs');
  const spans = sampleSpans(src);
  const midTarget = mdat.payloadStart + Math.floor((mdat.end - mdat.payloadStart) / 2);
  // Split inside a gap between samples: choose a boundary where every sample
  // ends at or before it or starts at or after it.
  const occupied = (pos) => spans.some(([s, e]) => s < pos && pos < e);
  let cut = mdat.end;
  for (let p = midTarget; p < mdat.end; p += 1) {
    if (!occupied(p)) {
      cut = p;
      break;
    }
  }
  assert.ok(cut < mdat.end && !occupied(cut), 'could not find a gap to split the mdat');
  const firstLen = cut - mdat.payloadStart;
  const secondLen = mdat.end - cut;

  const addHeader = (len) => {
    const h = Buffer.alloc(8);
    h.writeUInt32BE(len + 8, 0);
    h.write('mdat', 4, 'latin1');
    return h;
  };
  const split = Buffer.concat([
    src.subarray(0, mdat.start),
    addHeader(firstLen),
    src.subarray(mdat.payloadStart, cut),
    addHeader(secondLen),
    src.subarray(cut, mdat.end),
    src.subarray(mdat.end),
  ]);
  // The extra 8-byte header shifts everything after the cut, so rewrite chunk
  // offsets that point past it.
  const { boxes: reBoxes, children: reChildren } = await import('./helpers/mp4verify.mjs');
  const splitMoov = reBoxes(split).find((b) => b.type === 'moov');
  for (const trak of reChildren(split, splitMoov).filter((b) => b.type === 'trak')) {
    const mdia = reChildren(split, trak).find((b) => b.type === 'mdia');
    const minf = reChildren(split, mdia).find((b) => b.type === 'minf');
    const stbl = reChildren(split, minf).find((b) => b.type === 'stbl');
    const stco = reChildren(split, stbl).find((b) => b.type === 'stco');
    const n = split.readUInt32BE(stco.payloadStart + 4);
    for (let i = 0; i < n; i += 1) {
      const at = stco.payloadStart + 8 + i * 4;
      const v = split.readUInt32BE(at);
      if (v >= cut) split.writeUInt32BE(v + 8, at);
    }
  }

  const a = await analyzeBytes(split);
  assert.equal(a.faststart, false);
  const out = assemble(a.layout, split);
  assert.deepEqual(extractSamples(out), extractSamples(split));
});

test('64-bit largesize mdat is handled', async () => {
  // Only valid when the box is last, so use the moov-at-end layout where mdat
  // precedes moov... instead insert the enlarged mdat in place and re-declare
  // all subsequent offsets by shifting the remaining bytes forward 8.
  const src = readFixture('tail.mp4');
  const { boxes } = await import('./helpers/mp4verify.mjs');
  const mdat = boxes(src).find((b) => b.type === 'mdat');
  const header = Buffer.alloc(16);
  header.writeUInt32BE(1, 0);
  header.write('mdat', 4, 'latin1');
  header.writeBigUInt64BE(BigInt(mdat.size + 8), 8);
  // Grow the mdat header in place (it gains 8 bytes), pushing the trailing moov
  // back.  Chunk offsets are relative to the file start and unaffected because
  // the mdat payload moves with its header size.
  const grown = Buffer.concat([src.subarray(0, mdat.start), header, src.subarray(mdat.payloadStart)]);
  // The mdat payload now starts 8 bytes later than before, so shift every chunk
  // offset by 8 to keep it pointing at the same media bytes.
  const mod = Buffer.from(grown);
  const pos = mod.indexOf(Buffer.from('stco', 'latin1'));
  const boxStart = pos - 4;
  const count = mod.readUInt32BE(boxStart + 12);
  for (let i = 0; i < count; i += 1) {
    const at = boxStart + 16 + i * 4;
    mod.writeUInt32BE(mod.readUInt32BE(at) + 8, at);
  }
  // Second track's stco.
  const pos2 = mod.indexOf(Buffer.from('stco', 'latin1'), pos + 4);
  const boxStart2 = pos2 - 4;
  const count2 = mod.readUInt32BE(boxStart2 + 12);
  for (let i = 0; i < count2; i += 1) {
    const at = boxStart2 + 16 + i * 4;
    mod.writeUInt32BE(mod.readUInt32BE(at) + 8, at);
  }

  const a = await analyzeBytes(mod);
  const out = assemble(a.layout, mod);
  assert.deepEqual(extractSamples(out), extractSamples(mod));
});

test('box sizes equal to zero (to end of file) are accepted', async () => {
  const src = readFixture('fast.mp4');
  // Only valid when the box really is last; fast.mp4's mdat is last.
  const { boxes } = await import('./helpers/mp4verify.mjs');
  const mdat = boxes(src).find((b) => b.type === 'mdat');
  assert.equal(mdat.end, src.length);
  const mod = Buffer.from(src);
  mod.writeUInt32BE(0, mdat.start);
  const a = await analyzeBytes(mod);
  assert.equal(a.faststart, true);
  assert.equal(a.layout.length, src.length);
});
