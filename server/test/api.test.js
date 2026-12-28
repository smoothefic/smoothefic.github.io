// End-to-end API tests in MOCK mode (no Neon, no GitHub, no secrets).

import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { createGitHubStorage } from '../src/github.js';
import { createRateLimiter } from '../src/ratelimit.js';
import { parseGifHeader } from '../src/gif.js';
import { TINY_GIF } from './fixtures.js';
import { makePng, makeMp4, makeWebm } from './media-fixtures.js';

async function startServer(envOverrides = {}, limiterLimit = 100) {
  const storageDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'smoothefic-api-'));
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'smoothefic-tmp-'));
  const config = loadConfig({
    MOCK_MODE: '1',
    MOCK_STORAGE_DIR: storageDir,
    TEMP_DIR: tempDir,
    PUBLIC_GIF_BASE_URL: 'http://127.0.0.1/mock-gifs',
    ALLOWED_ORIGIN: 'https://smoothefic.github.io',
    MAX_UPLOAD_MB: '1',
    RATE_LIMIT_PER_HOUR: '10',
    ...envOverrides,
  });
  const store = createStore(config);
  await store.init();
  const github = createGitHubStorage(config);
  const limiter = createRateLimiter({ limit: limiterLimit });
  const app = createApp({ config, store, github, rateLimiter: limiter });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = async () => {
    await new Promise((resolve) => server.close(resolve));
    await store.close();
    await fsp.rm(storageDir, { recursive: true, force: true });
    await fsp.rm(tempDir, { recursive: true, force: true });
  };
  return { base, close, config, storageDir, tempDir };
}

function upload(base, buffer, filename, headers = {}) {
  const form = new FormData();
  form.append('file', new Blob([buffer]), filename);
  return fetch(`${base}/api/upload`, { method: 'POST', body: form, headers });
}

async function withMediaDir(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'smoothefic-media-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

async function fetchGif(base, body) {
  const res = await fetch(`${base}/mock-gifs/gifs/${body.gif.id}.gif`);
  assert.equal(res.status, 200);
  return Buffer.from(await res.arrayBuffer());
}

test('health endpoint reports mock mode and size limit', async () => {
  const s = await startServer();
  try {
    const res = await fetch(`${s.base}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.mockMode, true);
    assert.equal(body.maxUploadMb, 1);
    assert.equal(body.maxVideoSeconds, 30);
    assert.equal(body.maxConvertedMb, 100);
    assert.equal(body.gifMaxWidth, 480);
    assert.equal(body.gifFps, 15);
    assert.match(body.acceptedExtensions, /\.mp4/);
  } finally {
    await s.close();
  }
});

test('POST /api/upload stores a real GIF, returns direct link, embed and page path', async () => {
  const s = await startServer();
  try {
    const res = await upload(s.base, TINY_GIF, 'party.gif');
    assert.equal(res.status, 201);
    const body = await res.json();

    assert.match(body.gif.id, /^[a-z2-9]{8}$/);
    assert.equal(body.gif.filename, 'party.gif');
    assert.equal(body.gif.size, TINY_GIF.length);
    assert.equal(body.gif.width, 1);
    assert.equal(body.gif.height, 1);
    assert.equal(body.gif.views, 0);
    assert.equal(body.gif.githubPath, `gifs/${body.gif.id}.gif`);
    assert.equal(body.directUrl, `http://127.0.0.1/mock-gifs/gifs/${body.gif.id}.gif`);
    assert.equal(body.pagePath, `/g/${body.gif.id}`);
    assert.ok(body.embed.startsWith(`<img src="${body.directUrl}" alt="party.gif"`));

    // The file is served from the mock storage and has the same bytes.
    const mockRes = await fetch(`${s.base}/mock-gifs/gifs/${body.gif.id}.gif`);
    assert.equal(mockRes.status, 200);
    assert.deepEqual(Buffer.from(await mockRes.arrayBuffer()), TINY_GIF);

    // Temp upload file is deleted after the upload.
    assert.deepEqual(await fsp.readdir(s.tempDir), []);
  } finally {
    await s.close();
  }
});

test('upload rejects fake files, wrong extensions, unsupported types, empty files and missing files', async () => {
  const s = await startServer();
  try {
    const notGif = await upload(s.base, Buffer.from('<html>hello</html>'), 'fake.gif');
    assert.equal(notGif.status, 400);
    assert.equal((await notGif.json()).error.code, 'NOT_A_GIF');

    // A GIF renamed to .png / .jpeg is not a real image.
    const gifAsPng = await upload(s.base, TINY_GIF, 'real.png');
    assert.equal(gifAsPng.status, 400);
    const gifAsPngBody = await gifAsPng.json();
    assert.equal(gifAsPngBody.error.code, 'BAD_MEDIA');
    assert.match(gifAsPngBody.error.message, /named "real\.png".*GIF.*\.gif/i);

    const gifAsJpeg = await upload(s.base, TINY_GIF, 'real.jpeg');
    assert.equal(gifAsJpeg.status, 400);
    assert.equal((await gifAsJpeg.json()).error.code, 'BAD_MEDIA');

    // A text file renamed to .mp4 is not a real video.
    const fakeVideo = await upload(s.base, Buffer.from('this is not a video, just text'), 'clip.mp4');
    assert.equal(fakeVideo.status, 400);
    const fakeVideoBody = await fakeVideo.json();
    assert.equal(fakeVideoBody.error.code, 'BAD_MEDIA');
    assert.match(fakeVideoBody.error.message, /not a real video/i);

    const fakeImage = await upload(s.base, Buffer.from('this is not an image'), 'photo.png');
    assert.equal(fakeImage.status, 400);
    assert.equal((await fakeImage.json()).error.code, 'BAD_MEDIA');

    const txt = await upload(s.base, TINY_GIF, 'notes.txt');
    assert.equal(txt.status, 400);
    const txtBody = await txt.json();
    assert.equal(txtBody.error.code, 'UNSUPPORTED_TYPE');
    assert.match(txtBody.error.message, /\.png/);

    const empty = await upload(s.base, Buffer.alloc(0), 'empty.gif');
    assert.equal(empty.status, 400);
    assert.equal((await empty.json()).error.code, 'EMPTY_FILE');

    const none = await fetch(`${s.base}/api/upload`, { method: 'POST', body: new FormData() });
    assert.equal(none.status, 400);
    assert.equal((await none.json()).error.code, 'NO_FILE');

    // Nothing should be left in temp storage, and nothing new in the gallery.
    assert.deepEqual(await fsp.readdir(s.tempDir), []);
    assert.equal((await (await fetch(`${s.base}/api/gifs`)).json()).gifs.length, 0);
  } finally {
    await s.close();
  }
});

test('upload rejects files over MAX_UPLOAD_MB with 413 FILE_TOO_LARGE', async () => {
  // 0.001 MB = 1048 bytes limit, so this test stays small.
  const s = await startServer({ MAX_UPLOAD_MB: '0.001' });
  try {
    const big = Buffer.concat([TINY_GIF, Buffer.alloc(4000, 0)]);
    const res = await upload(s.base, big, 'big.gif');
    assert.equal(res.status, 413);
    const body = await res.json();
    assert.equal(body.error.code, 'FILE_TOO_LARGE');
    assert.match(body.error.message, /maximum upload size/i);
    assert.deepEqual(await fsp.readdir(s.tempDir), []);
    // Gallery is still empty.
    const list = await (await fetch(`${s.base}/api/gifs`)).json();
    assert.equal(list.gifs.length, 0);
  } finally {
    await s.close();
  }
});

test('upload rate limit returns 429 RATE_LIMITED after the per-IP limit', async () => {
  const s = await startServer({}, 2);
  try {
    assert.equal((await upload(s.base, TINY_GIF, 'a.gif')).status, 201);
    assert.equal((await upload(s.base, TINY_GIF, 'b.gif')).status, 201);
    const third = await upload(s.base, TINY_GIF, 'c.gif');
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get('retry-after')) > 0);
    const body = await third.json();
    assert.equal(body.error.code, 'RATE_LIMITED');
  } finally {
    await s.close();
  }
});

test('GET /api/gifs is newest first and paged; GET /api/gifs/:id and view counter work', async () => {
  const s = await startServer();
  try {
    const ids = [];
    for (const name of ['one.gif', 'two.gif', 'three.gif']) {
      const res = await upload(s.base, TINY_GIF, name);
      assert.equal(res.status, 201);
      ids.push((await res.json()).gif.id);
    }

    const page1 = await (await fetch(`${s.base}/api/gifs?page=1&limit=2`)).json();
    assert.equal(page1.gifs.length, 2);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.gifs[0].id, ids[2]);
    assert.equal(page1.gifs[1].id, ids[1]);

    const page2 = await (await fetch(`${s.base}/api/gifs?page=2&limit=2`)).json();
    assert.equal(page2.gifs.length, 1);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.gifs[0].id, ids[0]);

    const defaults = await (await fetch(`${s.base}/api/gifs`)).json();
    assert.equal(defaults.limit, 24);

    const one = await fetch(`${s.base}/api/gifs/${ids[0]}`);
    assert.equal(one.status, 200);
    assert.equal((await one.json()).gif.filename, 'one.gif');

    const missing = await fetch(`${s.base}/api/gifs/nope`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, 'GIF_NOT_FOUND');

    const view1 = await (await fetch(`${s.base}/api/gifs/${ids[0]}/view`, { method: 'POST' })).json();
    const view2 = await (await fetch(`${s.base}/api/gifs/${ids[0]}/view`, { method: 'POST' })).json();
    assert.equal(view1.gif.views, 1);
    assert.equal(view2.gif.views, 2);
    assert.equal((await (await fetch(`${s.base}/api/gifs/${ids[0]}`)).json()).gif.views, 2);

    const viewMissing = await fetch(`${s.base}/api/gifs/nope/view`, { method: 'POST' });
    assert.equal(viewMissing.status, 404);
  } finally {
    await s.close();
  }
});

test('CORS allows the Pages origin and localhost, and blocks other origins', async () => {
  const s = await startServer();
  try {
    const allowed = await fetch(`${s.base}/api/gifs`, { headers: { Origin: 'https://smoothefic.github.io' } });
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://smoothefic.github.io');

    const local = await fetch(`${s.base}/api/gifs`, { headers: { Origin: 'http://localhost:5500' } });
    assert.equal(local.headers.get('access-control-allow-origin'), 'http://localhost:5500');

    const blocked = await fetch(`${s.base}/api/gifs`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(blocked.headers.get('access-control-allow-origin'), null);

    const preflightOk = await fetch(`${s.base}/api/upload`, { method: 'OPTIONS', headers: { Origin: 'https://smoothefic.github.io' } });
    assert.equal(preflightOk.status, 204);
    assert.equal(preflightOk.headers.get('access-control-allow-origin'), 'https://smoothefic.github.io');
    assert.match(preflightOk.headers.get('access-control-allow-methods'), /POST/);

    const preflightBad = await fetch(`${s.base}/api/upload`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    assert.equal(preflightBad.status, 403);
  } finally {
    await s.close();
  }
});

test('uploaded file names are cleaned: no folders, UTF-8 kept', async () => {
  const s = await startServer();
  try {
    const utf8 = await upload(s.base, TINY_GIF, 'caf\u00e9.gif');
    assert.equal(utf8.status, 201);
    assert.equal((await utf8.json()).gif.filename, 'caf\u00e9.gif');

    const pathy = await upload(s.base, TINY_GIF, ['..', '..', 'etc', 'passwd.gif'].join('/'));
    assert.equal(pathy.status, 201);
    const body = await pathy.json();
    assert.equal(body.gif.filename, 'passwd.gif');
    assert.equal(body.gif.githubPath, `gifs/${body.gif.id}.gif`);
  } finally {
    await s.close();
  }
});

test('a GIF filename with HTML characters is escaped in the embed snippet', async () => {
  const s = await startServer();
  try {
    const res = await upload(s.base, TINY_GIF, 'a"b<c>.gif');
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.ok(body.embed.includes('alt="a&quot;b&lt;c&gt;.gif"'), body.embed);
  } finally {
    await s.close();
  }
});

test('POST /api/upload converts a PNG image to a GIF and saves it like a normal upload', async () => {
  await withMediaDir(async (dir) => {
    const png = path.join(dir, 'photo.png');
    makePng(png, { width: 640, height: 480 });
    const s = await startServer();
    try {
      const res = await upload(s.base, await fsp.readFile(png), 'photo.png');
      assert.equal(res.status, 201);
      const body = await res.json();

      assert.match(body.gif.id, /^[a-z2-9]{8}$/);
      assert.equal(body.gif.filename, 'photo.gif');
      assert.equal(body.gif.width, 480);
      assert.equal(body.gif.height, 360);
      assert.equal(body.gif.githubPath, `gifs/${body.gif.id}.gif`);
      assert.equal(body.directUrl, `http://127.0.0.1/mock-gifs/gifs/${body.gif.id}.gif`);
      assert.equal(body.pagePath, `/g/${body.gif.id}`);
      assert.ok(body.embed.startsWith(`<img src="${body.directUrl}" alt="photo.gif"`));

      // The saved file is a real GIF with the reported size and dimensions.
      const saved = await fetchGif(s.base, body);
      assert.equal(saved.length, body.gif.size);
      const head = parseGifHeader(saved);
      assert.equal(head.valid, true);
      assert.equal(head.width, 480);
      assert.equal(head.height, 360);

      // It shows up in the gallery and on its page data endpoint.
      const list = await (await fetch(`${s.base}/api/gifs`)).json();
      assert.equal(list.gifs.length, 1);
      assert.equal(list.gifs[0].id, body.gif.id);
      const one = await (await fetch(`${s.base}/api/gifs/${body.gif.id}`)).json();
      assert.equal(one.gif.filename, 'photo.gif');

      // No temp files left behind.
      assert.deepEqual(await fsp.readdir(s.tempDir), []);
    } finally {
      await s.close();
    }
  });
});

test('POST /api/upload converts an MP4 video and a WebM video to GIFs', async () => {
  await withMediaDir(async (dir) => {
    const mp4 = path.join(dir, 'clip.mp4');
    const webm = path.join(dir, 'clip.webm');
    makeMp4(mp4, { seconds: 1, width: 1280, height: 720, fps: 24 });
    makeWebm(webm, { seconds: 1, width: 320, height: 240, fps: 15 });
    const s = await startServer();
    try {
      const mp4Res = await upload(s.base, await fsp.readFile(mp4), 'clip.mp4');
      assert.equal(mp4Res.status, 201);
      const mp4Body = await mp4Res.json();
      assert.equal(mp4Body.gif.filename, 'clip.gif');
      assert.equal(mp4Body.gif.width, 480);
      assert.equal(mp4Body.gif.height, 270);
      const mp4Gif = await fetchGif(s.base, mp4Body);
      assert.equal(mp4Gif.length, mp4Body.gif.size);
      assert.equal(parseGifHeader(mp4Gif).valid, true);

      const webmRes = await upload(s.base, await fsp.readFile(webm), 'clip.webm');
      assert.equal(webmRes.status, 201);
      const webmBody = await webmRes.json();
      assert.equal(webmBody.gif.filename, 'clip.gif');
      assert.equal(webmBody.gif.width, 320);
      assert.equal(webmBody.gif.height, 240);
      assert.equal(parseGifHeader(await fetchGif(s.base, webmBody)).valid, true);

      const list = await (await fetch(`${s.base}/api/gifs`)).json();
      assert.equal(list.gifs.length, 2);
      assert.deepEqual(await fsp.readdir(s.tempDir), []);
    } finally {
      await s.close();
    }
  });
});

test('POST /api/upload rejects a video that is longer than MAX_VIDEO_SECONDS with a clear message', async () => {
  await withMediaDir(async (dir) => {
    const mp4 = path.join(dir, 'long.mp4');
    makeMp4(mp4, { seconds: 2, width: 320, height: 240, fps: 10 });
    const s = await startServer({ MAX_VIDEO_SECONDS: '1' });
    try {
      const res = await upload(s.base, await fsp.readFile(mp4), 'long.mp4');
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.error.code, 'VIDEO_TOO_LONG');
      assert.match(body.error.message, /maximum video length is 1 seconds/i);
      assert.equal((await (await fetch(`${s.base}/api/gifs`)).json()).gifs.length, 0);
      assert.deepEqual(await fsp.readdir(s.tempDir), []);
    } finally {
      await s.close();
    }
  });
});

test('a broken converter or missing ffmpeg gives a JSON error and no temp files', async () => {
  await withMediaDir(async (dir) => {
    const png = path.join(dir, 'photo.png');
    makePng(png);
    const s = await startServer({ FFMPEG_PATH: path.join(dir, 'missing-ffmpeg') });
    try {
      const res = await upload(s.base, await fsp.readFile(png), 'photo.png');
      assert.equal(res.status, 500);
      const body = await res.json();
      assert.equal(body.error.code, 'FFMPEG_MISSING');
      assert.match(body.error.message, /converter/i);
      assert.deepEqual(await fsp.readdir(s.tempDir), []);
      assert.equal((await (await fetch(`${s.base}/api/gifs`)).json()).gifs.length, 0);
    } finally {
      await s.close();
    }
  });
});
