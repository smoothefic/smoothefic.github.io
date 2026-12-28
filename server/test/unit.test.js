import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { parseGifHeader, blobJsonLength, hasGifExtension } from '../src/gif.js';
import { createBlobBodyStream, GitHubStorage, GitHubError, MockGitHubStorage } from '../src/github.js';
import { createRateLimiter } from '../src/ratelimit.js';
import { isOriginAllowed, generateId, cleanFilename } from '../src/app.js';
import { MemoryStore } from '../src/store.js';
import { TINY_GIF } from './fixtures.js';

test('parseGifHeader accepts GIF89a and GIF87a and reads dimensions', () => {
  const a = parseGifHeader(TINY_GIF);
  assert.equal(a.valid, true);
  assert.equal(a.width, 1);
  assert.equal(a.height, 1);

  const gif87 = Buffer.from(TINY_GIF);
  gif87.write('GIF87a', 0, 'ascii');
  gif87.writeUInt16LE(320, 6);
  gif87.writeUInt16LE(240, 8);
  const b = parseGifHeader(gif87);
  assert.equal(b.valid, true);
  assert.equal(b.width, 320);
  assert.equal(b.height, 240);
});

test('parseGifHeader rejects empty, short and non-GIF data', () => {
  assert.equal(parseGifHeader(Buffer.alloc(0)).valid, false);
  assert.equal(parseGifHeader(Buffer.from('GIF8')).valid, false);
  assert.equal(parseGifHeader(Buffer.from('PNG\r\n\x1a\n0000', 'ascii')).valid, false);
  assert.equal(parseGifHeader(Buffer.from('<html>not a gif</html>')).valid, false);
});

test('hasGifExtension is case-insensitive and strict', () => {
  assert.equal(hasGifExtension('cat.gif'), true);
  assert.equal(hasGifExtension('CAT.GIF'), true);
  assert.equal(hasGifExtension('cat.gif.exe'), false);
  assert.equal(hasGifExtension('cat.png'), false);
  assert.equal(hasGifExtension(''), false);
});

test('blobJsonLength matches the streamed body for several sizes', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'smoothefic-unit-'));
  try {
    for (const size of [1, 2, 3, 4, 5, 100, 65535, 65536, 70000, 300000]) {
      const data = Buffer.alloc(size);
      for (let i = 0; i < size; i++) data[i] = (i * 31 + 7) & 0xff;
      const file = path.join(dir, `f-${size}.bin`);
      await fsp.writeFile(file, data);

      const chunks = [];
      for await (const chunk of createBlobBodyStream(file)) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      assert.equal(body.length, blobJsonLength(size), `length for size ${size}`);

      const parsed = JSON.parse(body.toString('ascii'));
      assert.equal(parsed.encoding, 'base64');
      assert.equal(parsed.content, data.toString('base64'), `base64 content for size ${size}`);
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('createBlobBodyStream keeps memory small and streams in chunks', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'smoothefic-unit-'));
  try {
    const file = path.join(dir, 'big.bin');
    await fsp.writeFile(file, Buffer.alloc(2 * 1024 * 1024, 0x41));
    const stream = createBlobBodyStream(file);
    let count = 0;
    let maxChunk = 0;
    let total = 0;
    for await (const chunk of stream) {
      count += 1;
      maxChunk = Math.max(maxChunk, chunk.length);
      total += chunk.length;
    }
    assert.ok(count > 20, 'should yield many chunks');
    assert.ok(maxChunk <= 128 * 1024, `chunks stay small, got ${maxChunk}`);
    assert.equal(total, blobJsonLength(2 * 1024 * 1024));
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('GitHubStorage.putGif runs blob -> tree -> commit -> ref and streams the blob body', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'smoothefic-unit-'));
  const originalFetch = globalThis.fetch;
  const calls = [];
  let blobBody = null;
  try {
    const file = path.join(dir, 'x.gif');
    await fsp.writeFile(file, TINY_GIF);

    globalThis.fetch = async (url, init) => {
      const u = new URL(url);
      const key = `${init.method} ${u.pathname}`;
      calls.push({ key, headers: init.headers, body: typeof init.body === 'string' ? init.body : null });
      const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

      if (key.endsWith('/git/blobs')) {
        blobBody = await new Response(init.body).text();
        // Content-Length must match the streamed bytes, or GitHub/Render trims the body.
        assert.equal(Number(init.headers['Content-Length']), Buffer.byteLength(blobBody));
        return json(201, { sha: 'blobsha' });
      }
      if (key.includes('/git/ref/heads/')) return json(200, { object: { sha: 'parentcommit' } });
      if (key.includes('/git/commits/parentcommit')) return json(200, { sha: 'parentcommit', tree: { sha: 'basetree' } });
      if (key.endsWith('/git/trees')) return json(201, { sha: 'newtree' });
      if (key.endsWith('/git/commits')) return json(201, { sha: 'newcommit' });
      if (init.method === 'PATCH' && key.includes('/git/refs/heads/')) return json(200, { object: { sha: 'newcommit' } });
      return json(500, { message: 'unexpected call' });
    };

    const storage = new GitHubStorage({
      githubOwner: 'smoothefic',
      githubRepo: 'gif-storage',
      githubBranch: 'main',
      githubToken: 'tok_test',
      gifPathPrefix: 'gifs',
      publicGifBaseUrl: 'https://raw.githubusercontent.com/smoothefic/gif-storage/main',
    });
    const out = await storage.putGif({ id: 'abc12345', filePath: file, size: TINY_GIF.length });

    assert.equal(out.path, 'gifs/abc12345.gif');
    assert.equal(out.publicUrl, 'https://raw.githubusercontent.com/smoothefic/gif-storage/main/gifs/abc12345.gif');
    assert.deepEqual(
      calls.map((c) => c.key.replace('/repos/smoothefic/gif-storage', '')),
      [
        'POST /git/blobs',
        'GET /git/ref/heads/main',
        'GET /git/commits/parentcommit',
        'POST /git/trees',
        'POST /git/commits',
        'PATCH /git/refs/heads/main',
      ],
    );
    assert.equal(JSON.parse(blobBody).content, TINY_GIF.toString('base64'));
    assert.equal(calls[0].headers.Authorization, 'Bearer tok_test');

    const treeBody = JSON.parse(calls[3].body);
    assert.deepEqual(treeBody, { base_tree: 'basetree', tree: [{ path: 'gifs/abc12345.gif', mode: '100644', type: 'blob', sha: 'blobsha' }] });
    const commitBody = JSON.parse(calls[4].body);
    assert.deepEqual(commitBody.parents, ['parentcommit']);
    assert.equal(commitBody.tree, 'newtree');
    assert.deepEqual(JSON.parse(calls[5].body), { sha: 'newcommit', force: false });
  } finally {
    globalThis.fetch = originalFetch;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
