import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import { analyzeMp4 } from './mp4/analyze.js';
import { Mp4Error } from './mp4/errors.js';

/**
 * Write an incoming request body to `tempPath`, fsyncing before returning.
 * Refuses to buffer more than `limit` bytes on disk.
 */
export async function receiveBody(req, tempPath, limit) {
  const fh = await fsp.open(tempPath, 'wx', 0o600);
  const hash = crypto.createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) {
        const err = new Error(`upload exceeds the ${limit}-byte limit`);
        err.code = 'UPLOAD_TOO_LARGE';
        throw err;
      }
      hash.update(chunk);
      await fh.write(chunk);
    }
    await fh.sync();
  } finally {
    await fh.close().catch(() => {});
  }
  return { size, sha256: hash.digest('hex') };
}

/**
 * Validate a fully written temp file.  Returns an analysis object or throws an
 * Mp4Error describing the first structural problem found.
 */
export async function validateFile(tempPath, fileSize) {
  const fh = await fsp.open(tempPath, 'r');
  try {
    return await analyzeMp4(fh, fileSize);
  } finally {
    await fh.close().catch(() => {});
  }
}

export function errorBody(err) {
  if (err instanceof Mp4Error) {
    return {
      status: 415,
      body: {
        error: 'invalid_mp4',
        reason: err.message,
        byteOffset: err.offset,
        code: err.code,
      },
    };
  }
  if (err && err.code === 'UPLOAD_TOO_LARGE') {
    return {
      status: 413,
      body: { error: 'too_large', reason: err.message, byteOffset: err.byteOffset ?? null },
    };
  }
  if (err && err.code === 'EMPTY_UPLOAD') {
    return {
      status: 400,
      body: { error: 'invalid_mp4', reason: 'uploaded file is empty', byteOffset: 0, code: 'EMPTY' },
    };
  }
  return null;
}
