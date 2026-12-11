import { fail } from './errors.js';
import { Mp4Error } from './errors.js';
import { parseHeader, readAt, walkTopLevel } from './container.js';
import { collectTrackTables, expandSamples } from './stbl.js';

function isContainerForTracking(type) {
  return (
    type === 'moov' ||
    type === 'trak' ||
    type === 'mdia' ||
    type === 'minf' ||
    type === 'stbl' ||
    type === 'edts' ||
    type === 'dinf' ||
    type === 'mvex' ||
    type === 'udta'
  );
}

// Validate every box header inside moov's tree.  Sample tables themselves are
// decoded elsewhere; containers are recursed so their declared lengths are all
// checked against the file.
async function validateMoovTree(fh, moov) {
  const visit = async (box) => {
    if (!isContainerForTracking(box.type)) return;
    let pos = box.offset + box.headerSize;
    while (pos < box.end) {
      if (box.end - pos < 8) {
        fail(`truncated box header at byte ${pos} inside '${box.type}'`, pos, 'TRUNCATED_BOX');
      }
      const head = await readAt(fh, Math.min(16, box.end - pos), pos);
      const child = parseHeader(head, pos, box.end, ` inside '${box.type}'`);
      await visit(child);
      pos = child.end;
    }
  };
  await visit(moov);
}

// Copy a box from the file and overwrite each chunk offset with its position in
// the virtual stream.  The returned buffer is exactly the box's original size.
async function patchMoov(fh, moov, tracks, shiftFor) {
  const payload = await readAt(fh, moov.size - moov.headerSize, moov.offset + moov.headerSize);
  const header = Buffer.alloc(moov.headerSize);
  {
    await fh.read(header, 0, moov.headerSize, moov.offset);
    const size32 = header.readUInt32BE(0);
    if (size32 === 1 && moov.size > 0xffffffff) {
      // keep the 64-bit header verbatim
      header.writeBigUInt64BE(BigInt(moov.size), 8);
    } else if (size32 !== 0) {
      header.writeUInt32BE(moov.size, 0);
    }
  }
  const shift = moov.headerSize;
  for (const t of tracks) {
    const { chunkOffsets } = t.table;
    // `tableOffset` is an absolute file position of the first chunk offset.
    // `payload` starts after the moov header, so subtract the box start (not the
    // payload start) to land inside the copied buffer.
    const base = chunkOffsets.tableOffset - moov.offset;
    for (let i = 0; i < chunkOffsets.offsets.length; i += 1) {
      const old = chunkOffsets.offsets[i];
      const next = old + shiftFor(old);
      if (chunkOffsets.type === 'stco') {
        if (next > 0xffffffff) {
          fail(`chunk offset ${old} grows past 32 bits after relocation`, chunkOffsets.tableOffset + i * 4, 'OFFSET_OVERFLOW');
        }
        payload.writeUInt32BE(next, base - moov.headerSize + i * 4);
      } else {
        payload.writeBigUInt64BE(BigInt(next), base - moov.headerSize + i * 8);
      }
    }
  }
  return Buffer.concat([header, payload]);
}

/**
 * Analyse a file and produce a description of the byte stream that should be
 * served for it.
 *
 * Result fields:
 *   fileSize    - size of the stored file
 *   faststart   - true when the file already has moov before every mdat
 *   layout      - { length, segments:[{outStart,length,srcStart|buf}] }
 */
export async function analyzeMp4(fh, fileSize) {
  if (fileSize < 8) {
    fail(`file is ${fileSize} byte(s); too short to contain a box header`, 0, 'TRUNCATED');
  }

  const boxes = await walkTopLevel(fh, fileSize, async (box) => {
    if (box.type === 'moov') {
      // Parse the nested tree now so structural errors point at real offsets.
      await validateMoovTree(fh, box);
    }
  });

  const moovs = boxes.filter((b) => b.type === 'moov');
  const mdats = boxes
    .filter((b) => b.type === 'mdat')
    .map((b) => ({ start: b.offset, headerSize: b.headerSize, end: b.end, payloadStart: b.offset + b.headerSize }));

  if (moovs.length === 0) fail('no moov box found in file', 0, 'MISSING_MOOV');
  if (moovs.length > 1) {
    fail(`found ${moovs.length} moov boxes; only one is supported`, moovs[1].offset, 'DUPLICATE_MOOV');
  }
  if (mdats.length === 0) fail('no mdat box found in file', 0, 'MISSING_MDAT');
  const moov = moovs[0];

  // Fragmented MP4 spreads media and sample tables across moof boxes.  This
  // archive serves self-contained non-fragmented files, so reject a fragmented
  // layout explicitly instead of silently producing a broken faststart view.
  const moof = boxes.find((b) => b.type === 'moof');
  if (moof) {
    fail(
      `fragmented MP4 is not supported: found a 'moof' box at byte ${moof.offset}; upload a non-fragmented file`,
      moof.offset,
      'FRAGMENTED_MP4',
    );
  }

  const tables = await collectTrackTables(fh, moov, fileSize);
  if (tables.length === 0) fail('moov contains no track sample tables', moov.offset, 'NO_TRACKS');
  const totalSamples = tables.reduce((n, t) => n + t.stsz.sampleCount, 0);
  if (totalSamples === 0) {
    fail('moov contains no samples (empty/fragmented file)', moov.offset, 'NO_SAMPLES');
  }
  const tracks = tables.map((t) => ({ ...expandSamples(t, mdats), table: t }));

  const faststart = !boxes.some((b) => b.type === 'mdat' && b.offset < moov.offset);
  if (faststart) {
    return {
      faststart: true,
      fileSize,
      boxes,
      mdats,
      tracks,
      layout: { length: fileSize, segments: [{ outStart: 0, srcStart: 0, length: fileSize }] },
    };
  }

  // ---- Virtual faststart layout -------------------------------------------
  // Order: non-media boxes that led the file, then moov, then every mdat that
  // used to precede moov, then the boxes that followed moov in original order.
  // Every box keeps its exact bytes; only moov's chunk-offset table is patched.
  const before = boxes.filter((b) => b.offset < moov.offset);
  const after = boxes.filter((b) => b.offset > moov.offset);
  const lead = before.filter((b) => b.type !== 'mdat');
  const movedMdats = before.filter((b) => b.type === 'mdat');
  const ordered = [...lead, moov, ...movedMdats, ...after];

  const newStart = new Map();
  {
    let cursor = 0;
    for (const b of ordered) {
      newStart.set(b.offset, cursor);
      cursor += b.size;
    }
  }
  // Chunk offsets stored in the original moov point into the original file.
  // Return the signed delta to add to any offset that falls inside an mdat, so
  // it points at the same media byte in the virtual stream.
  const shiftFor = (oldOffset) => {
    for (const m of mdats) {
      if (oldOffset >= m.payloadStart && oldOffset < m.end) {
        return newStart.get(m.start) + m.headerSize - m.payloadStart;
      }
    }
    fail(`cannot relocate byte ${oldOffset}: it is not inside any mdat`, oldOffset, 'SAMPLE_OUTSIDE_MDAT');
  };

  const moovBuffer = await patchMoov(fh, moov, tracks, shiftFor);

  const segments = [];
  let out = 0;
  const addOrig = (start, end) => {
    if (end <= start) return;
    segments.push({ outStart: out, srcStart: start, length: end - start });
    out += end - start;
  };
  for (const b of ordered) {
    if (b === moov) {
      segments.push({ outStart: out, buf: moovBuffer });
      out += moovBuffer.length;
    } else {
      addOrig(b.offset, b.end);
    }
  }

  return {
    faststart: false,
    fileSize,
    boxes,
    mdats,
    tracks,
    // `layout.length` equals fileSize for a virtual remux: every byte of the
    // stored file appears exactly once, only the box order changes.
    layout: { length: out, segments },
  };
}

export { Mp4Error };
export const __test = { patchMoov };
