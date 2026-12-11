import { fail } from './errors.js';

export const TOP_HEADER = 8;
export const LARGE_HEADER = 16;
export const MAX_SAFE = Number.MAX_SAFE_INTEGER;

// Boxes whose payload is a plain sequence of child boxes and which matter for
// locating the sample tables.  Other boxes are skipped, never recursed into.
export const RECURSE_CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);

// Read up to `length` bytes at `position`.  Short reads are reported to the
// caller (the file may be truncated), never silently zero-filled.
export async function readAt(fh, length, position) {
  const buf = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(buf, done, length - done, position + done);
    if (bytesRead === 0) break;
    done += bytesRead;
  }
  return done === length ? buf : buf.subarray(0, done);
}

export function fourcc(buf, offset) {
  return buf.toString('latin1', offset, offset + 4);
}

function printable(name) {
  return /^[\x20-\x7e]{4}$/.test(name);
}

// Parse a box header at `offset`, validating its declared size against both the
// header length and the end of the file.
export function parseHeader(buf, offset, fileSize, where) {
  if (buf.length < TOP_HEADER) {
    fail(
      `truncated box header at byte ${offset}${where}: need ${TOP_HEADER} bytes, only ${buf.length} available`,
      offset,
      'TRUNCATED_BOX',
    );
  }
  const size32 = buf.readUInt32BE(0);
  const type = fourcc(buf, 4);
  if (!printable(type)) {
    fail(
      `invalid box type at byte ${offset}: bytes ${JSON.stringify(buf.toString('latin1', 4, 8))} are not printable`,
      offset,
      'BAD_BOX_TYPE',
    );
  }
  let headerSize = TOP_HEADER;
  let size = size32;
  if (size32 === 1) {
    if (buf.length < LARGE_HEADER) {
      fail(
        `truncated 64-bit box header for '${type}' at byte ${offset}: only ${buf.length} bytes available`,
        offset,
        'TRUNCATED_BOX',
      );
    }
    headerSize = LARGE_HEADER;
    const large = buf.readBigUInt64BE(8);
    if (large > BigInt(MAX_SAFE)) {
      fail(`box '${type}' at byte ${offset} declares an unrepresentable size ${large}`, offset, 'BOX_TOO_LARGE');
    }
    size = Number(large);
  } else if (size32 === 0) {
    // size 0 means "to end of file"
    size = fileSize - offset;
  }
  if (size < headerSize) {
    fail(
      `box '${type}' at byte ${offset} declares size ${size}, smaller than its ${headerSize}-byte header`,
      offset,
      'BOX_TOO_SMALL',
    );
  }
  if (offset + size > fileSize) {
    fail(
      `box '${type}' at byte ${offset} declares size ${size} but only ${fileSize - offset} byte(s) remain (overrun at byte ${offset + size})`,
      offset,
      'BOX_OVERRUN',
    );
  }
  return { offset, type, headerSize, size, end: offset + size };
}

// Walk the children of a container payload.  `onBox` may return a promise.
export async function walkChildren(fh, start, end, fileSize, onBox) {
  let pos = start;
  while (pos < end) {
    if (end - pos < TOP_HEADER) {
      fail(
        `truncated box header at byte ${pos}: ${end - pos} trailing byte(s) inside container`,
        pos,
        'TRUNCATED_BOX',
      );
    }
    const head = await readAt(fh, Math.min(LARGE_HEADER, end - pos), pos);
    const box = parseHeader(head, pos, end, ' (inside container)');
    await onBox(box);
    pos = box.end;
  }
}

// Iterate the top-level boxes of a file, validating each declared length.
export async function walkTopLevel(fh, fileSize, onBox) {
  const boxes = [];
  let pos = 0;
  while (pos < fileSize) {
    if (fileSize - pos < TOP_HEADER) {
      fail(
        `truncated box header at byte ${pos}: only ${fileSize - pos} byte(s) remain`,
        pos,
        'TRUNCATED_BOX',
      );
    }
    const head = await readAt(fh, Math.min(LARGE_HEADER, fileSize - pos), pos);
    const box = parseHeader(head, pos, fileSize, '');
    boxes.push(box);
    await onBox(box);
    pos = box.end;
  }
  return boxes;
}

export async function readPayload(fh, box) {
  return readAt(fh, box.size - box.headerSize, box.offset + box.headerSize);
}

export function u32(buf, off) {
  return buf.readUInt32BE(off);
}
