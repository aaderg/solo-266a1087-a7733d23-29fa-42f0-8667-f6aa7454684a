
const CHUNK = 256 * 1024;

/**
 * Serve a byte range of a clip's virtual stream.
 *
 * The virtual stream is described by `layout.segments`, each pointing either at
 * a byte range of the stored original or at an in-memory buffer.  We resolve the
 * requested [start, end) into per-segment reads of the real file, so a seek to
 * the middle of the media reads exactly the bytes that the equivalent whole-file
 * download would contain at those positions.
 */
export async function sendRange(req, res, session, layout, size, extraHeaders = {}) {
  if (size <= 0) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'internal', reason: 'clip has no bytes to serve' }));
    return;
  }

  let start = 0;
  let end = size; // exclusive
  let status = 200;
  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Type': 'video/mp4',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };

  const rangeHeader = req.headers.range;
  if (rangeHeader !== undefined) {
    const parsed = parseRange(rangeHeader, size);
    if (parsed === 'unsatisfiable') {
      res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' });
      res.end();
      return;
    }
    if (parsed) {
      ({ start, end } = parsed);
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end - 1}/${size}`;
    }
  }

  const length = end - start;
  headers['Content-Length'] = String(length);

  // A HEAD request (or empty range) gets headers only.
  if (req.method === 'HEAD' || length === 0) {
    res.writeHead(status, headers);
    res.end();
    return;
  }

  res.writeHead(status, headers);

  try {
    await pump(req, res, session, layout, start, end);
    if (!res.writableEnded) res.end();
  } catch (err) {
    // Client disconnect / aborted download: stop quietly once the connection is
    // gone, but a genuine I/O error should destroy the socket so the client
    // does not mistake a short body for a complete one.
    if (!res.destroyed && !res.writableEnded) res.destroy(err);
  }
}

function parseRange(header, size) {
  const m = /^\s*bytes\s*=\s*(.+)$/i.exec(header);
  if (!m) return null;
  const parts = m[1].split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  // Only a single range is supported; multi-range falls back to the whole file
  // (which is a valid response) rather than producing a multipart body.
  if (parts.length > 1) return null;
  const part = parts[0];
  const dash = part.indexOf('-');
  if (dash < 0) return null;
  const a = part.slice(0, dash).trim();
  const b = part.slice(dash + 1).trim();
  if (a === '') {
    if (b === '') return null;
    const suffix = Number(b);
    if (!Number.isSafeInteger(suffix) || suffix < 0) return null;
    if (suffix === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size };
  }
  const first = Number(a);
  if (!Number.isSafeInteger(first) || first < 0) return null;
  let last;
  if (b === '') {
    last = size - 1;
  } else {
    last = Number(b);
    if (!Number.isSafeInteger(last) || last < first) return 'unsatisfiable';
  }
  if (first >= size) return 'unsatisfiable';
  if (last >= size) last = size - 1;
  return { start: first, end: last + 1 };
}

async function writeChunk(res, buf) {
  if (res.write(buf)) return;
  await new Promise((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('client closed connection'));
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onError);
    };
    res.on('drain', onDrain);
    res.on('close', onClose);
    res.on('error', onError);
  });
}

async function pump(req, res, session, layout, start, end) {
  for (const seg of layout.segments) {
    const segEnd = seg.outStart + segLength(seg);
    if (segEnd <= start || seg.outStart >= end) continue;
    const from = Math.max(start, seg.outStart) - seg.outStart;
    const to = Math.min(end, segEnd) - seg.outStart;
    if (seg.buf) {
      const buf = seg.buf.subarray(from, to);
      let off = 0;
      while (off < buf.length) {
        if (res.destroyed) throw new Error('client closed connection');
        await writeChunk(res, buf.subarray(off, Math.min(off + CHUNK, buf.length)));
        off += CHUNK;
      }
      continue;
    }
    let pos = seg.srcStart + from;
    let remaining = to - from;
    while (remaining > 0) {
      if (res.destroyed) throw new Error('client closed connection');
      const want = Math.min(CHUNK, remaining);
      const buf = Buffer.allocUnsafe(want);
      let read = 0;
      while (read < want) {
        const { bytesRead } = await session.fh.read(buf, read, want - read, pos + read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      if (read !== want) throw new Error('stored file ended early while streaming');
      await writeChunk(res, buf);
      pos += want;
      remaining -= want;
      if (req.destroyed) throw new Error('client closed connection');
    }
  }
}

function segLength(seg) {
  return seg.buf ? seg.buf.length : seg.length;
}

export { parseRange };
