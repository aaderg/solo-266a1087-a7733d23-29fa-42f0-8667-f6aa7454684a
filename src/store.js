import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const META_VERSION = 1;

function randomId() {
  return crypto.randomBytes(12).toString('hex');
}

async function fsyncDir(dir) {
  let fh;
  try {
    fh = await fsp.open(dir, 'r');
    await fh.sync();
  } catch {
    // Directory fsync is not supported everywhere; durability still holds on
    // the platforms that matter here (Linux/overlayfs).
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function writeFileAtomic(target, data) {
  const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const fh = await fsp.open(tmp, 'wx', 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.rename(tmp, target);
  await fsyncDir(path.dirname(target));
}

function sanitizeName(name) {
  if (typeof name !== 'string') return 'clip.mp4';
  const base = path.basename(name).replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim();
  return base.slice(0, 200) || 'clip.mp4';
}

export function publicEntry(meta) {
  return {
    id: meta.id,
    name: meta.name,
    size: meta.size,
    storedSize: meta.storedSize,
    sha256: meta.sha256,
    faststart: meta.faststart,
    createdAt: meta.createdAt,
    url: `/api/clips/${meta.id}/file`,
    downloadUrl: `/api/clips/${meta.id}/download`,
  };
}

/**
 * On-disk archive.
 *
 *   data/blobs/<id>.mp4   exact uploaded bytes (the only copy of the media)
 *   data/meta/<id>.json   commit receipt; its presence is what makes a clip
 *                         visible and durable
 *   data/tmp/             uploads in progress
 *
 * A clip becomes visible only after its receipt has been fsynced and renamed
 * into place, so a hard kill can leave at most an orphan blob (garbage
 * collected at startup) or a stray temp file, never a half-registered clip.
 */
export class Store {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.blobDir = path.join(this.dataDir, 'blobs');
    this.metaDir = path.join(this.dataDir, 'meta');
    this.tmpDir = path.join(this.dataDir, 'tmp');
    this.clips = new Map();
    this.tmpCounter = 0;
  }

  blobPath(id) {
    return path.join(this.blobDir, `${id}.mp4`);
  }

  metaPath(id) {
    return path.join(this.metaDir, `${id}.json`);
  }

  async init() {
    await fsp.mkdir(this.blobDir, { recursive: true });
    await fsp.mkdir(this.metaDir, { recursive: true });
    await fsp.mkdir(this.tmpDir, { recursive: true });

    // Anything left in tmp/ belonged to an upload that never got a receipt.
    for (const name of await fsp.readdir(this.tmpDir)) {
      await fsp.rm(path.join(this.tmpDir, name), { force: true, recursive: true }).catch(() => {});
    }

    const metaNames = await fsp.readdir(this.metaDir);
    for (const name of metaNames) {
      if (!name.endsWith('.json')) {
        // Half-written receipt temp file from a crash mid-commit.
        await fsp.rm(path.join(this.metaDir, name), { force: true }).catch(() => {});
        continue;
      }
      const file = path.join(this.metaDir, name);
      let meta;
      try {
        meta = JSON.parse(await fsp.readFile(file, 'utf8'));
      } catch {
        await fsp.rm(file, { force: true }).catch(() => {});
        continue;
      }
      if (
        !meta ||
        meta.version !== META_VERSION ||
        typeof meta.id !== 'string' ||
        !Number.isSafeInteger(meta.size) ||
        typeof meta.name !== 'string'
      ) {
        await fsp.rm(file, { force: true }).catch(() => {});
        continue;
      }
      try {
        const st = await fsp.stat(this.blobPath(meta.id));
        if (!st.isFile() || st.size !== meta.size) {
          // The blob is missing or the wrong length: the receipt cannot be honoured.
          await fsp.rm(file, { force: true }).catch(() => {});
          continue;
        }
      } catch {
        await fsp.rm(file, { force: true }).catch(() => {});
        continue;
      }
      this.clips.set(meta.id, { meta, refs: 0, deleting: false });
    }

    // Remove blobs that have no receipt (interrupted commits, manual tampering).
    for (const name of await fsp.readdir(this.blobDir)) {
      const id = name.endsWith('.mp4') ? name.slice(0, -4) : name.replace(/\..*$/, '');
      if (!this.clips.has(id)) {
        await fsp.rm(path.join(this.blobDir, name), { force: true }).catch(() => {});
      }
    }
  }

  list() {
    const out = [];
    for (const { meta, deleting } of this.clips.values()) {
      if (!deleting) out.push(publicEntry(meta));
    }
    out.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '') || b.id.localeCompare(a.id));
    return out;
  }

  get(id) {
    const slot = this.clips.get(id);
    if (!slot || slot.deleting) return null;
    return slot.meta;
  }

  newUploadPath() {
    this.tmpCounter += 1;
    return path.join(this.tmpDir, `upload-${process.pid}-${Date.now()}-${this.tmpCounter}-${randomId()}`);
  }

  /**
   * Commit a fully written, fsynced temp file as a new clip.  `analysis` is the
   * validated MP4 description for that exact file.
   */
  async commit(tempPath, { name, size, sha256, analysis }) {
    const id = randomId();
    const meta = {
      version: META_VERSION,
      id,
      name: sanitizeName(name),
      size,
      storedSize: analysis.fileSize,
      sha256,
      faststart: analysis.faststart,
      createdAt: new Date().toISOString(),
    };

    // 1. Move the media into place and make the rename durable.
    await fsp.rename(tempPath, this.blobPath(id));
    await fsyncDir(this.blobDir);

    // 2. Only now publish the receipt.  The receipt is the commit point.
    await writeFileAtomic(this.metaPath(id), `${JSON.stringify(meta, null, 2)}\n`);
    this.clips.set(id, { meta, refs: 0, deleting: false });
    return meta;
  }

  /**
   * Acquire a read session.  The blob stays on disk (and every byte stays
   * readable) until the last in-flight session is released, even if the clip is
   * deleted while it is being streamed.
   */
  async acquire(id) {
    const slot = this.clips.get(id);
    if (!slot || slot.deleting) return null;
    slot.refs += 1;
    let fh;
    try {
      fh = await fsp.open(this.blobPath(id), 'r');
    } catch (err) {
      this.releaseSlot(slot);
      throw err;
    }
    const self = this;
    return {
      meta: slot.meta,
      fh,
      async close() {
        await fh.close().catch(() => {});
        await self.releaseSlot(slot);
      },
    };
  }

  async releaseSlot(slot) {
    slot.refs = Math.max(0, slot.refs - 1);
    if (slot.refs === 0 && slot.deleting && slot.pendingUnlink) {
      await this.finishDelete(slot);
    }
  }

  async finishDelete(slot) {
    const { meta } = slot;
    slot.pendingUnlink = false;
    await fsp.rm(this.blobPath(meta.id), { force: true }).catch(() => {});
    this.clips.delete(meta.id);
  }

  async delete(id) {
    const slot = this.clips.get(id);
    if (!slot || slot.deleting) return false;
    slot.deleting = true;
    slot.pendingUnlink = true;
    // Withdraw the receipt first so a restart while readers drain does not
    // resurrect the clip.
    await fsp.rm(this.metaPath(id), { force: true }).catch(() => {});
    await fsyncDir(this.metaDir);
    if (slot.refs === 0) {
      await this.finishDelete(slot);
    }
    return true;
  }

  /** Total bytes occupied by stored originals plus bookkeeping. */
  async diskUsage() {
    let total = 0;
    const walk = async (dir) => {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else {
          try {
            total += (await fsp.stat(p)).size;
          } catch {
            /* raced with delete */
          }
        }
      }
    };
    await walk(this.dataDir);
    return total;
  }

  storedOriginalBytes() {
    let total = 0;
    for (const { meta } of this.clips.values()) total += meta.size;
    return total;
  }
}
