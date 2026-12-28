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

test('GitHubStorage.putGif retries when the branch moved (422) and gives a clear error on 404', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'smoothefic-unit-'));
  const originalFetch = globalThis.fetch;
  try {
    const file = path.join(dir, 'x.gif');
    await fsp.writeFile(file, TINY_GIF);
    const storage = new GitHubStorage({
      githubOwner: 'smoothefic',
      githubRepo: 'gif-storage',
      githubBranch: 'main',
      githubToken: 'tok',
      gifPathPrefix: 'gifs',
      publicGifBaseUrl: 'https://raw.githubusercontent.com/smoothefic/gif-storage/main',
    });

    let patches = 0;
    globalThis.fetch = async (url, init) => {
      const key = `${init.method} ${new URL(url).pathname}`;
      const json = (status, data) => new Response(JSON.stringify(data), { status });
      if (key.endsWith('/git/blobs')) return json(201, { sha: 'b' });
      if (key.includes('/git/ref/heads/')) return json(200, { object: { sha: 'c1' } });
      if (key.includes('/git/commits/c1')) return json(200, { tree: { sha: 't0' } });
      if (key.endsWith('/git/trees')) return json(201, { sha: 't1' });
      if (key.endsWith('/git/commits')) return json(201, { sha: 'c2' });
      if (init.method === 'PATCH') {
        patches += 1;
        if (patches === 1) return json(422, { message: 'Update is not a fast forward' });
        return json(200, {});
      }
      return json(500, {});
    };
    const ok = await storage.putGif({ id: 'id1', filePath: file, size: TINY_GIF.length });
    assert.equal(ok.path, 'gifs/id1.gif');
    assert.equal(patches, 2);

    globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    await assert.rejects(
      () => storage.putGif({ id: 'id2', filePath: file, size: TINY_GIF.length }),
      (err) => err instanceof GitHubError && err.status === 404 && /GITHUB_REPO/.test(err.message),
    );
  } finally {
    globalThis.fetch = originalFetch;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('MockGitHubStorage copies the file and returns a mock URL', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'smoothefic-mock-'));
  try {
    const file = path.join(dir, 'src.gif');
    await fsp.writeFile(file, TINY_GIF);
    const storage = new MockGitHubStorage({ mockStorageDir: dir, gifPathPrefix: 'gifs', publicGifBaseUrl: 'http://localhost:8080/mock-gifs' });
    const out = await storage.putGif({ id: 'zzz', filePath: file, size: TINY_GIF.length });
    assert.equal(out.publicUrl, 'http://localhost:8080/mock-gifs/gifs/zzz.gif');
    assert.deepEqual(fs.readFileSync(path.join(dir, 'gifs', 'zzz.gif')), TINY_GIF);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('cleanFilename fixes UTF-8 names, removes folders and control characters', () => {
  assert.equal(cleanFilename('party.gif'), 'party.gif');
  assert.equal(cleanFilename('caf\u00c3\u00a9.gif'), 'caf\u00e9.gif'); // latin1-read UTF-8
  assert.equal(cleanFilename(['..', '..', 'etc', 'passwd.gif'].join('/')), 'passwd.gif');
  assert.equal(cleanFilename('C:\\Users\\me\\clip.gif'), 'clip.gif');
  assert.equal(cleanFilename('bad\u0000name\u001f.gif'), 'badname.gif');
  assert.equal(cleanFilename(''), 'upload.gif');
  assert.equal(cleanFilename('x'.repeat(300) + '.gif').length, 200);
});

test('rate limiter allows N requests, then returns 429 with Retry-After', () => {
  let now = 1000;
  const limiter = createRateLimiter({ limit: 2, windowMs: 60000, now: () => now });
  function run() {
    let status = 200;
    let headers = {};
    let body = null;
    const req = { ip: '1.2.3.4', socket: {} };
    const res = {
      set(k, v) { headers[k] = v; return this; },
      status(s) { status = s; return this; },
      json(b) { body = b; return this; },
    };
    let nextCalled = false;
    limiter(req, res, () => { nextCalled = true; });
    return { status, headers, body, nextCalled };
  }
  assert.equal(run().nextCalled, true);
  assert.equal(run().nextCalled, true);
  const third = run();
  assert.equal(third.nextCalled, false);
  assert.equal(third.status, 429);
  assert.equal(third.body.error.code, 'RATE_LIMITED');
  assert.ok(Number(third.headers['Retry-After']) > 0);
  now += 61000;
  assert.equal(run().nextCalled, true);
});

test('CORS origin check allows configured sites and localhost only', () => {
  const allowed = ['https://smoothefic.github.io'];
  assert.equal(isOriginAllowed('https://smoothefic.github.io', allowed), true);
  assert.equal(isOriginAllowed('https://smoothefic.github.io/', allowed), true);
  assert.equal(isOriginAllowed('http://localhost', allowed), true);
  assert.equal(isOriginAllowed('http://localhost:5500', allowed), true);
  assert.equal(isOriginAllowed('http://127.0.0.1:3000', allowed), true);
  assert.equal(isOriginAllowed('https://evil.example', allowed), false);
  assert.equal(isOriginAllowed('http://localhost.evil.example', allowed), false);
  assert.equal(isOriginAllowed('', allowed), false);
});

test('generateId returns 8 URL-safe characters and MemoryStore keeps rows', async () => {
  const id = generateId();
  assert.match(id, /^[a-z2-9]{8}$/);
  const store = new MemoryStore();
  await store.init();
  const row = await store.insertGif({ id: 'a', filename: 'a.gif', size: 10, width: 1, height: 1, githubPath: 'gifs/a.gif', publicUrl: 'http://x/gifs/a.gif' });
  assert.equal(row.views, 0);
  await assert.rejects(() => store.insertGif({ id: 'a', filename: 'a.gif', size: 10, width: 1, height: 1, githubPath: 'gifs/a.gif', publicUrl: 'http://x/gifs/a.gif' }), /duplicate/);
  const view = await store.incrementViews('a');
  assert.equal(view.views, 1);
  assert.equal(await store.getGif('missing'), null);
});

test('Readable stream sanity: no open handles left by createBlobBodyStream', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'smoothefic-unit-'));
  try {
    const file = path.join(dir, 'x.gif');
    await fsp.writeFile(file, TINY_GIF);
    const s = createBlobBodyStream(file);
    assert.ok(s instanceof Readable);
    s.resume();
    await new Promise((resolve) => s.on('end', resolve));
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
