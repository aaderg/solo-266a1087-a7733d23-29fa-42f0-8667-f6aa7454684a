import express from 'express';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Store } from './store.js';
import { receiveBody, validateFile, errorBody } from './ingest.js';
import { sendRange } from './range.js';
import { analyzeMp4 } from './mp4/analyze.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 8 * 1024 * 1024 * 1024);
const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, '..', 'data');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

// Re-analysis happens on every request (the layout is a pure function of the
// stored bytes); cache it so a slow download does not re-parse per range.
const analysisCache = new Map();

export async function createApp({ dataDir = DATA_DIR } = {}) {
  const store = new Store(dataDir);
  await store.init();

  const app = express();
  app.disable('x-powered-by');
  // JSON is only used by a couple of tiny endpoints; the upload body is a raw
  // byte stream and must not be consumed by a body parser.
  app.use((req, res, next) => {
    if (req.path === '/api/clips' && req.method === 'POST') return next();
    return express.json({ limit: '1mb' })(req, res, next);
  });

  app.get('/api/health', (req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/clips', (req, res) => {
    res.json({ clips: store.list() });
  });

  app.post('/api/clips', async (req, res) => {
    // The upload body is the raw file.  The name arrives percent-encoded in
    // X-File-Name (falling back to ?name=) so it can carry arbitrary UTF-8
    // without touching the byte stream.
    const name = pickName(req);

    const tempPath = store.newUploadPath();
    let received;
    try {
      received = await receiveBody(req, tempPath, MAX_UPLOAD_BYTES);
    } catch (err) {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
      const mapped = errorBody(err);
      if (mapped) return res.status(mapped.status).json(mapped.body);
      return res.status(400).json({ error: 'upload_failed', reason: err.message });
    }

    if (received.size === 0) {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
      const mapped = errorBody(Object.assign(new Error('empty upload'), { code: 'EMPTY_UPLOAD' }));
      return res.status(mapped.status).json(mapped.body);
    }

    let analysis;
    try {
      analysis = await validateFile(tempPath, received.size);
    } catch (err) {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
      const mapped = errorBody(err);
      if (mapped) return res.status(mapped.status).json(mapped.body);
      return res.status(500).json({ error: 'internal', reason: err.message });
    }

    let meta;
    try {
      meta = await store.commit(tempPath, {
        name,
        size: received.size,
        sha256: received.sha256,
        analysis,
      });
    } catch (err) {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
      return res.status(500).json({ error: 'commit_failed', reason: err.message });
    }
    analysisCache.set(meta.id, analysis);

    res.status(201).json({ clip: { ...meta, url: `/api/clips/${meta.id}/file` } });
  });

  app.delete('/api/clips/:id', async (req, res) => {
    const { id } = req.params;
    const ok = await store.delete(id);
    analysisCache.delete(id);
    if (!ok) return res.status(404).json({ error: 'not_found' });
    res.json({ deleted: id });
  });

  async function loadLayout(session) {
    const cached = analysisCache.get(session.meta.id);
    if (cached) return cached;
    const analysis = await analyzeSessionFile(session, analysisCache);
    return analysis;
  }

  async function serve(req, res) {
    const { id } = req.params;
    const download = req.path.endsWith('/download');
    const meta = store.get(id);
    if (!meta) return res.status(404).json({ error: 'not_found' });

    let session;
    try {
      session = await store.acquire(id);
    } catch {
      return res.status(404).json({ error: 'not_found' });
    }
    if (!session) return res.status(404).json({ error: 'not_found' });

    try {
      const analysis = await loadLayout(session);
      const extra = {};
      if (download) {
        extra['Content-Disposition'] = `attachment; filename="${encodeRFC5987(meta.name)}"; filename*=UTF-8''${encodeRFC5987(meta.name)}`;
      }
      await sendRange(req, res, session, analysis.layout, analysis.layout.length, extra);
    } finally {
      // The session (and therefore the on-disk blob) is released only after the
      // response body has been fully written or the client has gone away.
      await session.close();
    }
  }

  app.get('/api/clips/:id/file', serve);
  app.head('/api/clips/:id/file', serve);
  app.get('/api/clips/:id/download', serve);
  app.head('/api/clips/:id/download', serve);

  app.use(express.static(PUBLIC_DIR, { index: 'index.html', extensions: [] }));

  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'not_found' });
    return next();
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const status = err.status || err.statusCode || 500;
    res.status(status).json({
      error: 'request_failed',
      reason: err.expose ? err.message : 'internal error',
      byteOffset: null,
    });
  });

  app.locals.store = store;
  return { app, store };
}

async function analyzeSessionFile(session, cache) {
  // Re-derives the layout from the stored bytes.  Uploads populate the cache,
  // so this only runs for clips whose process has restarted.
  const analysis = await analyzeMp4(session.fh, session.meta.size);
  cache.set(session.meta.id, analysis);
  // Keep the cache bounded; it is only a convenience.
  if (cache.size > 256) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  return analysis;
}

function encodeRFC5987(str) {
  return encodeURIComponent(str).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

// Decode the percent-encoded upload filename from X-File-Name or ?name=.
function pickName(req) {
  const raw = req.get('x-file-name') || req.query.name || 'clip.mp4';
  try {
    return decodeURIComponent(String(raw));
  } catch {
    return String(raw);
  }
}

export async function startServer() {
  const { app, store } = await createApp({ dataDir: DATA_DIR });
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(PORT, HOST, () => resolve(s));
    s.once('error', reject);
  });
  const shutdown = (signal) => {
    console.log(`received ${signal}, shutting down`);
    server.close(() => process.exit(0));
    // Do not wait forever on stalled clients; in-flight uploads in tmp/ are
    // swept on the next start and uncommitted blobs are never visible.
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => console.error('unhandled rejection', err));
  console.log(`clip archive listening on http://${HOST}:${PORT} (data: ${store.dataDir})`);
  return { server, store };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
