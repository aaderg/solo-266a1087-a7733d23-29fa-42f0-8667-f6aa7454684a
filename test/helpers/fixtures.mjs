// Build valid and deliberately corrupt MP4 fixtures from the checked-in
// samples.  Every helper returns a Buffer so tests can upload it directly.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boxes } from './mp4verify.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES = path.resolve(HERE, '..', 'fixtures');

export function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURES, name));
}

export function fixturePath(name) {
  return path.join(FIXTURES, name);
}

export function topBox(buf, type) {
  const b = boxes(buf).find((x) => x.type === type);
  if (!b) throw new Error(`no ${type}`);
  return b;
}

// Rewrite a 32-bit box size field.
export function setBoxSize(buf, box, size) {
  buf.writeUInt32BE(size, box.start);
}

// Convert a box header to the 64-bit largesize form.  Returns a new buffer.
export function withLargeSize(buf, type) {
  const b = topBox(buf, type);
  const head = Buffer.alloc(b.header === 16 ? 16 : 16);
  head.writeUInt32BE(1, 0);
  head.write(b.toString('latin1', b.start + 4, b.start + 8), 4, 'latin1');
  head.writeBigUInt64BE(BigInt(b.size + 8), 8);
  return Buffer.concat([buf.subarray(0, b.start), head, buf.subarray(b.payloadStart)]);
}

export function truncateAt(buf, n) {
  return buf.subarray(0, Math.max(0, n));
}

// Chop bytes from the middle while leaving the declared sizes unchanged, so the
// file is shorter than its boxes claim.  Removes the tail of the file by default
// (a truncated upload).
export function chopped(buf, keep) {
  return buf.subarray(0, keep);
}

// Produce an MP4 with a moov that is present but has its mdat removed.
export function withoutMdat(buf) {
  const m = topBox(buf, 'mdat');
  return Buffer.concat([buf.subarray(0, m.start), buf.subarray(m.end)]);
}

export function withoutMoov(buf) {
  const m = topBox(buf, 'moov');
  return Buffer.concat([buf.subarray(0, m.start), buf.subarray(m.end)]);
}

// Move the first chunk offset of the first track to a byte range that lies
// outside every mdat payload (here: inside the moov box itself).
export function sampleOffsetOutsideMdat(buf) {
  const out = Buffer.from(buf);
  // Find stco by scanning for the fourcc -- fixtures only have one stco per track.
  let pos = out.indexOf(Buffer.from('stco', 'latin1'));
  if (pos < 0) throw new Error('no stco');
  // pos points at the type field; table starts 12 bytes after box start.
  const boxStart = pos - 4;
  const count = out.readUInt32BE(boxStart + 12);
  if (count === 0) throw new Error('empty stco');
  out.writeUInt32BE(40, boxStart + 16); // inside moov/ftyp area
  return out;
}

// Declare a box size smaller than its header (size = 4).
export function boxSizeBelowHeader(buf, type = 'mdat') {
  const out = Buffer.from(buf);
  const b = topBox(out, type);
  out.writeUInt32BE(4, b.start);
  return out;
}

// Declare a box size that runs past the end of the file.
export function boxOverrunsFile(buf, type = 'mdat') {
  const out = Buffer.from(buf);
  const b = topBox(out, type);
  out.writeUInt32BE(b.size + 1024, b.start);
  return out;
}

// Overwrite the stsc entries' first_chunk to make the table inconsistent.
export function corruptStsc(buf) {
  const out = Buffer.from(buf);
  const pos = out.indexOf(Buffer.from('stsc', 'latin1'));
  if (pos < 0) throw new Error('no stsc');
  const boxStart = pos - 4;
  const count = out.readUInt32BE(boxStart + 12);
  if (count > 0) out.writeUInt32BE(0, boxStart + 16); // first_chunk = 0 (invalid)
  return out;
}
