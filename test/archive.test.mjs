import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  tempDir,
  startArchive,
  upload,
  uploadBytes,
  getBytes,
  getRange,
  freePort,
} from './helpers/harness.mjs';
import { readFixture, fixturePath } from './helpers/fixtures.mjs';
import { extractSamples, topTypes, trackInfo } from './helpers/mp4verify.mjs';

let srv;
let dataDir;

before(async () => {
  dataDir = tempDir();
  srv = await startArchive({ dataDir });
});

after(async () => {
  await srv?.stop();
});

async function uploadAndGet(name) {
  const r = await upload(srv.base, fixturePath(name), name);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.clip;
}

test('faststart file is served byte-for-byte unchanged', async () => {
  const clip = await uploadAndGet('fast.mp4');
  assert.equal(clip.faststart, true);
  const { status, buf } = await getBytes(srv.base + clip.url);
  assert.equal(status, 200);
  assert.ok(buf.equals(readFixture('fast.mp4')), 'served bytes must equal the uploaded file');
});

test('moov-at-end file is served with moov in front and identical samples', async () => {
  const clip = await uploadAndGet('tail.mp4');
  assert.equal(clip.faststart, false);
  const original = readFixture('tail.mp4');
  const { status, buf } = await getBytes(srv.base + clip.url);
  assert.equal(status, 200);
  assert.equal(buf.length, original.length, 'virtual stream must have the same length');

  const types = topTypes(buf);
  assert.ok(types.indexOf('moov') < types.indexOf('mdat'), `moov must precede mdat, got ${types}`);

  const a = extractSamples(original);
  const b = extractSamples(buf);
  assert.equal(a.length, b.length);
  for (let t = 0; t < a.length; t += 1) {
    assert.equal(a[t].length, b[t].length, `track ${t} sample count`);
    for (let i = 0; i < a[t].length; i += 1) {
      assert.ok(a[t][i].equals(b[t][i]), `track ${t} sample ${i} bytes differ`);
    }
  }
});

test('each track sample count survives the rewrite', async () => {
  const clip = await uploadAndGet('tail_big.mp4');
  const { buf } = await getBytes(srv.base + clip.url);
  const info = trackInfo(buf);
  assert.equal(info[0].count, 240);
});

test('download endpoint returns the moov-first representation', async () => {
  const clip = await uploadAndGet('audioonly.mp4');
  const res = await fetch(`${srv.base}/api/clips/${clip.id}/download`);
  assert.equal(res.status, 200);
  const cd = res.headers.get('content-disposition') || '';
  assert.match(cd, /attachment/);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.ok(topTypes(buf).indexOf('moov') < topTypes(buf).indexOf('mdat'));
  assert.deepEqual(extractSamples(buf), extractSamples(readFixture('audioonly.mp4')));
});

test('range requests match the equivalent slice of the whole download', async () => {
  const clip = await uploadAndGet('tail.mp4');
  const whole = (await getBytes(srv.base + clip.url)).buf;
  const size = whole.length;
  const probes = [
    [0, 0],
    [0, 1],
    [1, 100],
    [31, 32],
    [32, 40],
    [3653, 3670], // across the ftyp/free/moov boundary area
    [4060, 4060 + 6685], // an entire video sample
    [Math.floor(size / 2), Math.floor(size / 2) + 4095],
    [size - 1, size - 1],
  ];
  for (const [start, end] of probes) {
    const r = await getRange(srv.base + clip.url, start, end);
    assert.equal(r.status, 206, `status for ${start}-${end}`);
    assert.equal(r.headers.get('content-range'), `bytes ${start}-${end}/${size}`);
    assert.ok(r.buf.equals(whole.subarray(start, end + 1)), `range ${start}-${end} mismatch`);
  }

  const suffix = await fetch(srv.base + clip.url, { headers: { Range: 'bytes=-777' } });
  const sbuf = Buffer.from(await suffix.arrayBuffer());
  assert.equal(suffix.status, 206);
  assert.ok(sbuf.equals(whole.subarray(size - 777)));

  const beyond = await fetch(srv.base + clip.url, { headers: { Range: `bytes=${size + 10}-` } });
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers.get('content-range'), `bytes */${size}`);
});

test('HEAD returns the right length without a body', async () => {
  const clip = await uploadAndGet('fast.mp4');
  const res = await fetch(srv.base + clip.url, { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(Number(res.headers.get('content-length')), readFixture('fast.mp4').length);
  const body = await res.arrayBuffer();
  assert.equal(body.byteLength, 0);
});

test('rejects a box whose declared size is below its header', async () => {
  const bad = readFixture('tail.mp4');
  bad.writeUInt32BE(4, 40); // mdat box start
  const r = await uploadBytes(srv.base, bad, 'bad-small.mp4');
  assert.equal(r.status, 415);
  assert.equal(r.body.error, 'invalid_mp4');
  assert.equal(r.body.byteOffset, 40);
  assert.match(r.body.reason, /smaller than its 8-byte header/);
});

test('rejects a box that runs past the end of the file', async () => {
  const good = readFixture('tail.mp4');
  const bad = Buffer.from(good);
  bad.writeUInt32BE(bad.length + 5000, 40);
  const r = await uploadBytes(srv.base, bad, 'bad-overrun.mp4');
  assert.equal(r.status, 415);
  assert.equal(r.body.byteOffset, 40);
  assert.match(r.body.reason, /declares size/);
});

test('rejects a truncated file', async () => {
  const bad = readFixture('tail.mp4').subarray(0, 60000);
  const r = await uploadBytes(srv.base, bad, 'bad-trunc.mp4');
  assert.equal(r.status, 415);
  assert.equal(r.body.error, 'invalid_mp4');
  assert.ok(Number.isInteger(r.body.byteOffset));
  assert.ok(r.body.byteOffset > 0);
});

test('rejects a file with no moov', async () => {
  const good = readFixture('tail.mp4');
  const { boxes } = await import('./helpers/mp4verify.mjs');
  const moov = boxes(good).find((b) => b.type === 'moov');
  const bad = Buffer.concat([good.subarray(0, moov.start), good.subarray(moov.end)]);
  const r = await uploadBytes(srv.base, bad, 'bad-nomoov.mp4');
  assert.equal(r.status, 415);
  assert.match(r.body.reason, /no moov box/);
});

test('rejects a file with no mdat', async () => {
  const good = readFixture('tail.mp4');
  const { boxes } = await import('./helpers/mp4verify.mjs');
  const mdat = boxes(good).find((b) => b.type === 'mdat');
  const bad = Buffer.concat([good.subarray(0, mdat.start), good.subarray(mdat.end)]);
  const r = await uploadBytes(srv.base, bad, 'bad-nomdat.mp4');
  assert.equal(r.status, 415);
  assert.match(r.body.reason, /no mdat box/);
});

test('rejects a sample whose offset falls outside every mdat', async () => {
  const buf = Buffer.from(readFixture('tail.mp4'));
  const pos = buf.indexOf(Buffer.from('stco', 'latin1'));
  const boxStart = pos - 4;
  buf.writeUInt32BE(40, boxStart + 16); // first chunk offset -> inside ftyp
  const r = await uploadBytes(srv.base, buf, 'bad-sample.mp4');
  assert.equal(r.status, 415);
  assert.equal(r.body.error, 'invalid_mp4');
  assert.equal(r.body.byteOffset, 40);
  assert.match(r.body.reason, /outside every mdat/);
});

test('rejects an empty upload', async () => {
  const r = await uploadBytes(srv.base, Buffer.alloc(0), 'empty.mp4');
  assert.equal(r.status, 400);
});

test('rejects fragmented MP4 explicitly', async () => {
  const r = await uploadBytes(srv.base, readFixture('frag.mp4'), 'frag.mp4');
  assert.equal(r.status, 415);
  assert.match(r.body.reason, /fragmented/);
});

test('a rejected upload leaves the existing library untouched', async () => {
  const beforeList = (await (await fetch(`${srv.base}/api/clips`)).json()).clips;
  const good = readFixture('fast.mp4');
  const bad = Buffer.from(good);
  bad.writeUInt32BE(2, 40);
  const r = await uploadBytes(srv.base, bad, 'broken.mp4');
  assert.equal(r.status, 415);
  const afterList = (await (await fetch(`${srv.base}/api/clips`)).json()).clips;
  assert.deepEqual(afterList, beforeList);
  // And the server still serves existing clips.
  const ok = await getBytes(srv.base + beforeList[0].url);
  assert.ok(ok.buf.length > 0);
});

test('deleting a clip while a slow reader is mid-download still delivers it', async () => {
  const clip = await uploadAndGet('tail_big.mp4');
  const expected = (await getBytes(srv.base + clip.url)).buf;

  const ac = new AbortController();
  const res = await fetch(srv.base + clip.url, { signal: ac.signal });
  const reader = res.body.getReader();
  const chunks = [];
  // Read the first chunk only, then delete while the stream is open.
  const first = await reader.read();
  chunks.push(Buffer.from(first.value));

  const del = await fetch(`${srv.base}/api/clips/${clip.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);

  // The clip disappears from the listing immediately.
  const list = (await (await fetch(`${srv.base}/api/clips`)).json()).clips;
  assert.ok(!list.some((c) => c.id === clip.id));

  // But the in-flight response completes with every byte.
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  const got = Buffer.concat(chunks);
  assert.equal(got.length, expected.length);
  assert.ok(got.equals(expected), 'in-flight download must be complete and intact');

  // After the reader finishes, the blob is gone from disk.
  const blobs = await fsp.readdir(path.join(dataDir, 'blobs'));
  assert.ok(!blobs.includes(`${clip.id}.mp4`), 'blob should be removed after the last reader');
});

test('deleting a clip with no readers frees its space immediately', async () => {
  const clip = await uploadAndGet('audioonly.mp4');
  const del = await fetch(`${srv.base}/api/clips/${clip.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  const blobs = await fsp.readdir(path.join(dataDir, 'blobs'));
  assert.ok(!blobs.includes(`${clip.id}.mp4`));
  const res = await fetch(srv.base + clip.url);
  assert.equal(res.status, 404);
});

test('usage stays within stored originals plus 8 MiB', async () => {
  // Fresh instance so the measurement is deterministic.
  const dir = tempDir('clip-usage-');
  const local = await startArchive({ dataDir: dir });
  try {
    const files = ['fast.mp4', 'tail.mp4', 'audioonly.mp4', 'tail_big.mp4'];
    let originalBytes = 0;
    for (const f of files) {
      const r = await upload(local.base, fixturePath(f), f);
      assert.equal(r.status, 201);
      originalBytes += fs.statSync(fixturePath(f)).size;
    }
    // Exercise the read path so any lazy caches would materialise.
    const clips = (await (await fetch(`${local.base}/api/clips`)).json()).clips;
    for (const c of clips) {
      await getBytes(local.base + c.url);
      await getRange(local.base + c.url, 100, 200);
    }
    const du = dirSize(dir);
    assert.ok(
      du <= originalBytes + 8 * 1024 * 1024,
      `disk usage ${du} exceeds originals ${originalBytes} + 8MiB`,
    );
  } finally {
    await local.stop();
  }
});

function dirSize(dir) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirSize(p);
    else total += fs.statSync(p).size;
  }
  return total;
}
