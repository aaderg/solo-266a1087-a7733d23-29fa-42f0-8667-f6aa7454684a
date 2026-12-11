import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { tempDir, startArchive, upload, uploadBytes, getBytes, freePort } from './helpers/harness.mjs';
import { fixturePath, readFixture } from './helpers/fixtures.mjs';

test('after SIGKILL only clips with durable receipts come back', async () => {
  const dir = tempDir('clip-crash-');
  const port = await freePort();

  const first = await startArchive({ dataDir: dir, port });
  const a = await upload(first.base, fixturePath('fast.mp4'), 'durable.mp4');
  assert.equal(a.status, 201);
  const b = await upload(first.base, fixturePath('tail.mp4'), 'also-durable.mp4');
  assert.equal(b.status, 201);

  // Simulate an upload that crashed after writing its blob but before the
  // receipt was published: a blob with no matching meta file.
  const orphanId = 'deadbeefdeadbeefdeadbeef';
  await fsp.writeFile(path.join(dir, 'blobs', `${orphanId}.mp4`), readFixture('tail_big.mp4'));
  // And an unfinished upload in tmp/.
  await fsp.writeFile(path.join(dir, 'tmp', 'upload-crashed'), Buffer.from('partial media'));

  await first.kill9();

  const second = await startArchive({ dataDir: dir, port });
  try {
    const list = (await (await fetch(`${second.base}/api/clips`)).json()).clips;
    const ids = list.map((c) => c.id);
    assert.equal(list.length, 2, `expected exactly the two committed clips, got ${JSON.stringify(ids)}`);
    assert.ok(list.every((c) => c.id !== orphanId), 'orphan blob must not be listed');

    // Both committed clips still serve exactly the right bytes.
    for (const clip of list) {
      const { buf } = await getBytes(second.base + clip.url);
      assert.ok(buf.length > 0);
    }
    const fast = list.find((c) => c.name === 'durable.mp4');
    const served = (await getBytes(second.base + fast.url)).buf;
    assert.ok(served.equals(readFixture('fast.mp4')));

    // The orphan blob and the stale temp file have been cleaned up.
    const blobs = await fsp.readdir(path.join(dir, 'blobs'));
    assert.ok(!blobs.includes(`${orphanId}.mp4`), 'orphan blob should be garbage collected');
    const tmp = await fsp.readdir(path.join(dir, 'tmp'));
    assert.deepEqual(tmp, []);
  } finally {
    await second.stop();
  }
});

test('a receipt without a valid blob is dropped on restart', async () => {
  const dir = tempDir('clip-receipt-');
  const port = await freePort();
  const first = await startArchive({ dataDir: dir, port });
  const a = await upload(first.base, fixturePath('fast.mp4'), 'gone.mp4');
  assert.equal(a.status, 201);
  await first.stop();

  // Delete the blob out from under the receipt.
  await fsp.rm(path.join(dir, 'blobs', `${a.body.clip.id}.mp4`));

  const second = await startArchive({ dataDir: dir, port });
  try {
    const list = (await (await fetch(`${second.base}/api/clips`)).json()).clips;
    assert.equal(list.length, 0);
    const metas = await fsp.readdir(path.join(dir, 'meta'));
    assert.deepEqual(metas, []);
  } finally {
    await second.stop();
  }
});

test('truncated blob rejected by receipt size check', async () => {
  const dir = tempDir('clip-trunc-');
  const port = await freePort();
  const first = await startArchive({ dataDir: dir, port });
  const a = await upload(first.base, fixturePath('tail_big.mp4'), 'big.mp4');
  assert.equal(a.status, 201);
  await first.stop();

  const blob = path.join(dir, 'blobs', `${a.body.clip.id}.mp4`);
  const st = await fsp.stat(blob);
  await fsp.truncate(blob, st.size - 100);

  const second = await startArchive({ dataDir: dir, port });
  try {
    const list = (await (await fetch(`${second.base}/api/clips`)).json()).clips;
    assert.equal(list.length, 0, 'a clip whose blob no longer matches its receipt must not be served');
  } finally {
    await second.stop();
  }
});

test('server stays healthy after a batch of bad uploads', async () => {
  const dir = tempDir('clip-resilience-');
  const srv = await startArchive({ dataDir: dir });
  try {
    const good = await upload(srv.base, fixturePath('tail.mp4'), 'good.mp4');
    assert.equal(good.status, 201);

    for (let i = 0; i < 12; i += 1) {
      const junk = Buffer.alloc(512 + i * 37, 0x41);
      const r = await uploadBytes(srv.base, junk, `junk-${i}.mp4`);
      assert.equal(r.status, 415);
      assert.equal(r.body.error, 'invalid_mp4');
      assert.ok(Number.isInteger(r.body.byteOffset));
      assert.ok(typeof r.body.reason === 'string' && r.body.reason.length > 0);
    }

    const list = (await (await fetch(`${srv.base}/api/clips`)).json()).clips;
    assert.equal(list.length, 1);
    const served = (await getBytes(srv.base + list[0].url)).buf;
    assert.equal(served.length, readFixture('tail.mp4').length);
    const health = await fetch(`${srv.base}/api/health`);
    assert.equal(health.status, 200);
  } finally {
    await srv.stop();
  }
});
