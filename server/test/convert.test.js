// Unit tests for media detection and image/video -> GIF conversion (real ffmpeg).

import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { detectContentType, kindForExtension, kindForContent, getExtension } from '../src/media.js';
import {
  convertToGif,
  ConvertError,
  createSerialQueue,
  parseProbeOutput,
  qualitySteps,
  buildPaletteArgs,
  buildVideoToGifArgs,
  buildImageToGifArgs,
  resolveFfmpegPath,
} from '../src/convert.js';
import { parseGifHeader } from '../src/gif.js';
import { TINY_GIF } from './fixtures.js';
import { makePng, makeJpg, makeWebp, makeMp4, makeWebm } from './media-fixtures.js';

function testConfig(overrides = {}) {
  const base = loadConfig({ MOCK_MODE: '1' });
  return {
    ...base,
    maxVideoSeconds: 30,
    gifMaxWidth: 480,
    gifFps: 15,
    maxConvertedMb: 100,
    convertTimeoutMs: 60000,
    ffmpegPath: '',
    ...overrides,
  };
}

async function withDir(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'smoothefic-convert-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

async function readBytes(file) {
  return Buffer.from(await fsp.readFile(file));
}

test('detectContentType reads magic bytes, not the extension', () => {
  assert.equal(detectContentType(TINY_GIF), 'gif');
  assert.equal(detectContentType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), 'png');
  assert.equal(detectContentType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'jpeg');
  assert.equal(detectContentType(Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1')), 'webp');
  assert.equal(detectContentType(Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00', 'latin1')), 'mp4');
  assert.equal(detectContentType(Buffer.from('\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00', 'latin1')), 'mp4');
  assert.equal(detectContentType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81])), 'webm');

  assert.equal(detectContentType(Buffer.from('<html>not a gif</html>')), null);
  assert.equal(detectContentType(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1')), null);
  assert.equal(detectContentType(Buffer.alloc(0)), null);
  assert.equal(detectContentType(Buffer.from('GIF')), null);
});

test('extensions map to gif, image or video kinds; unknown extensions are rejected', () => {
  assert.equal(getExtension('photo.JPEG'), 'jpeg');
  assert.equal(kindForExtension('party.gif'), 'gif');
  assert.equal(kindForExtension('party.GIF'), 'gif');
  assert.equal(kindForExtension('photo.png'), 'image');
  assert.equal(kindForExtension('photo.jpg'), 'image');
  assert.equal(kindForExtension('photo.jpeg'), 'image');
  assert.equal(kindForExtension('photo.webp'), 'image');
  assert.equal(kindForExtension('clip.mp4'), 'video');
  assert.equal(kindForExtension('clip.webm'), 'video');
  assert.equal(kindForExtension('clip.mov'), 'video');
  assert.equal(kindForExtension('clip.m4v'), 'video');
  assert.equal(kindForExtension('notes.txt'), null);
  assert.equal(kindForExtension('cat.gif.exe'), null);
  assert.equal(kindForExtension(''), null);
  assert.equal(kindForContent('png'), 'image');
  assert.equal(kindForContent('mp4'), 'video');
  assert.equal(kindForContent('gif'), 'gif');
  assert.equal(kindForContent(null), null);
});

test('parseProbeOutput reads duration and finds the video track', () => {
  const out = [
    'Input #0, mov,mp4,m4a,3gp,3g2,mj2, from \'/tmp/x.mp4\':',
    '  Metadata:',
    '    major_brand     : isom',
    '  Duration: 00:00:12.34, start: 0.000000, bitrate: 1234 kb/s',
    '  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1280x720, 30 fps, 30 tbr, 15360 tbn',
    '  Stream #0:1[0x2](und): Audio: aac (LC), 44100 Hz, stereo, fltp, 128 kb/s',
  ].join('\n');
  const info = parseProbeOutput(out);
  assert.equal(info.hasVideo, true);
  assert.ok(Math.abs(info.durationSeconds - 12.34) < 0.0001);

  const audioOnly = parseProbeOutput('  Duration: 00:00:05.00, start: 0.0\n  Stream #0:0: Audio: aac, 44100 Hz, stereo');
  assert.equal(audioOnly.hasVideo, false);
  assert.equal(audioOnly.durationSeconds, 5);

  const noDuration = parseProbeOutput('  Stream #0:0: Video: vp8, yuv420p, 320x240');
  assert.equal(noDuration.hasVideo, true);
  assert.equal(noDuration.durationSeconds, null);
});

test('ffmpeg argument builders use the two-pass palette method and safe defaults', () => {
  const palette = buildPaletteArgs({ inputPath: 'in.mp4', palettePath: 'p.png', width: 480, fps: 15, maxSeconds: 30 });
  const p = palette.join(' ');
  assert.match(p, /palettegen/);
  assert.match(p, /fps=15/);
  assert.match(p, /scale='min\(480,iw\)':-2/);
  assert.ok(palette.includes('30'));
  assert.equal(palette[palette.length - 1], 'p.png');

  const gif = buildVideoToGifArgs({ inputPath: 'in.mp4', palettePath: 'p.png', outputPath: 'out.gif', width: 480, fps: 15, maxSeconds: 30 });
  const g = gif.join(' ');
  assert.match(g, /paletteuse/);
  assert.match(g, /fps=15/);
  assert.ok(gif.includes('-an'), 'audio is skipped');
  assert.equal(gif[gif.length - 1], 'out.gif');
  assert.deepEqual(gif.slice(gif.indexOf('-i'), gif.indexOf('-i') + 4), ['-i', 'in.mp4', '-i', 'p.png']);

  const img = buildImageToGifArgs({ inputPath: 'in.png', outputPath: 'out.gif', width: 480 });
  const s = img.join(' ');
  assert.match(s, /palettegen=max_colors=256/);
  assert.match(s, /-frames:v 1/);
  assert.equal(img[img.length - 1], 'out.gif');
});

test('qualitySteps keeps the default first, then smaller and slower, without duplicates', () => {
  assert.deepEqual(qualitySteps({ gifMaxWidth: 480, gifFps: 15 }), [
    { width: 480, fps: 15 },
    { width: 320, fps: 10 },
    { width: 240, fps: 8 },
  ]);
  assert.deepEqual(qualitySteps({ gifMaxWidth: 320, gifFps: 10 }), [
    { width: 320, fps: 10 },
    { width: 240, fps: 8 },
  ]);
  assert.deepEqual(qualitySteps({ gifMaxWidth: 200, gifFps: 8 }), [{ width: 200, fps: 8 }]);
});

test('createSerialQueue runs tasks one at a time, in order', async () => {
  const enqueue = createSerialQueue();
  const events = [];
  let active = 0;
  let maxActive = 0;
  const task = (name, ms, fail = false) => async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    events.push(`start ${name}`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    events.push(`end ${name}`);
    active -= 1;
    if (fail) throw new Error(`${name} failed`);
    return name;
  };
  const results = await Promise.allSettled([
    enqueue(task('a', 30)),
    enqueue(task('b', 5, true)),
    enqueue(task('c', 10)),
  ]);
  assert.equal(maxActive, 1);
  assert.deepEqual(events, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.equal(results[2].value, 'c');
});

test('a PNG image becomes a valid GIF, scaled to the max width', async () => {
  await withDir(async (dir) => {
    const input = path.join(dir, 'photo.png');
    const output = path.join(dir, 'photo.gif');
    makePng(input, { width: 640, height: 480 });
    const config = testConfig();

    const out = await convertToGif({ inputPath: input, kind: 'image', outputPath: output, config });
    assert.equal(out.width, 480);
    assert.equal(out.height, 360);
    assert.equal(out.attempts, 1);
    const bytes = await readBytes(output);
    assert.equal(bytes.length, out.size);
    const head = parseGifHeader(bytes);
    assert.equal(head.valid, true);
    assert.equal(head.width, 480);
    assert.equal(head.height, 360);
    // No palette file is left behind.
    assert.deepEqual((await fsp.readdir(dir)).sort(), ['photo.gif', 'photo.png']);
  });
});

test('JPG and WebP images become valid GIFs', async () => {
  await withDir(async (dir) => {
    const config = testConfig();
    for (const [name, make] of [['photo.jpg', makeJpg], ['photo.webp', makeWebp]]) {
      const input = path.join(dir, name);
      const output = path.join(dir, `${name}.gif`);
      make(input, { width: 320, height: 240 });
      assert.equal(detectContentType(await readBytes(input).then((b) => b.subarray(0, 16))), name.endsWith('.jpg') ? 'jpeg' : 'webp');
      const out = await convertToGif({ inputPath: input, kind: 'image', outputPath: output, config });
      assert.equal(out.width, 320);
      assert.equal(out.height, 240);
      const head = parseGifHeader(await readBytes(output));
      assert.equal(head.valid, true);
    }
  });
});

test('a wide image keeps its aspect ratio under the max width', async () => {
  await withDir(async (dir) => {
    const input = path.join(dir, 'wide.png');
    const output = path.join(dir, 'wide.gif');
    makePng(input, { width: 1000, height: 400 });
    const out = await convertToGif({ inputPath: input, kind: 'image', outputPath: output, config: testConfig() });
    assert.equal(out.width, 480);
    assert.equal(out.height, 192);
  });
});

test('a 720p MP4 video becomes an animated GIF with palette colours, max 480 px wide, no audio', async () => {
  await withDir(async (dir) => {
    const input = path.join(dir, 'clip.mp4');
    const output = path.join(dir, 'clip.gif');
    makeMp4(input, { seconds: 2, width: 1280, height: 720, fps: 30, audio: true });
    assert.equal(detectContentType((await readBytes(input)).subarray(0, 16)), 'mp4');

    const out = await convertToGif({ inputPath: input, kind: 'video', outputPath: output, config: testConfig() });
    assert.equal(out.width, 480);
    assert.equal(out.height, 270);
    assert.equal(out.attempts, 1);
    const bytes = await readBytes(output);
    assert.equal(bytes.length, out.size);
    assert.ok(out.size > 2000, `GIF should have real frames, got ${out.size} bytes`);
    const head = parseGifHeader(bytes);
    assert.equal(head.valid, true);
    assert.equal(head.width, 480);
    assert.equal(head.height, 270);
    // A GIF with more than one frame has several graphic control extensions (0x21 0xF9).
    let frames = 0;
    for (let i = 0; i + 2 < bytes.length; i++) {
      if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9 && bytes[i + 2] === 0x04) frames += 1;
    }
    assert.ok(frames >= 10, `expected an animated GIF, found ${frames} frame control blocks`);
  });
});

test('a WebM video becomes a valid GIF, and the frame rate is capped at 15 fps', async () => {
  await withDir(async (dir) => {
    const input = path.join(dir, 'clip.webm');
    const output = path.join(dir, 'clip.gif');
    makeWebm(input, { seconds: 2, width: 320, height: 240, fps: 30 });
    assert.equal(detectContentType((await readBytes(input)).subarray(0, 16)), 'webm');
    const out = await convertToGif({ inputPath: input, kind: 'video', outputPath: output, config: testConfig() });
    assert.equal(out.width, 320);
    assert.equal(out.height, 240);
    const bytes = await readBytes(output);
    assert.equal(parseGifHeader(bytes).valid, true);
    let frames = 0;
    for (let i = 0; i + 2 < bytes.length; i++) {
      if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9 && bytes[i + 2] === 0x04) frames += 1;
    }
    // 2 seconds at 15 fps = about 30 frames, not 60.
    assert.ok(frames >= 15 && frames <= 34, `expected about 30 frames, found ${frames}`);
  });
});

test('a video longer than the limit is rejected with a clear message that states the limit', async () => {
  await withDir(async (dir) => {
    const input = path.join(dir, 'long.mp4');
    const output = path.join(dir, 'long.gif');
    makeMp4(input, { seconds: 3, width: 320, height: 240, fps: 10 });
    await assert.rejects(
      () => convertToGif({ inputPath: input, kind: 'video', outputPath: output, config: testConfig({ maxVideoSeconds: 2 }) }),
      (err) => err instanceof ConvertError && err.code === 'VIDEO_TOO_LONG' && /3 seconds/.test(err.message) && /maximum video length is 2 seconds/.test(err.message),
    );
    assert.deepEqual(await fsp.readdir(dir), ['long.mp4']);
  });
});

test('damaged files fail with a clear error and leave no output behind', async () => {
  await withDir(async (dir) => {
    const config = testConfig();

    const badVideo = path.join(dir, 'bad.mp4');
    await fsp.writeFile(badVideo, Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00', 'latin1'), Buffer.alloc(2048, 0x41)]));
    await assert.rejects(
      () => convertToGif({ inputPath: badVideo, kind: 'video', outputPath: path.join(dir, 'bad.gif'), config }),
      (err) => err instanceof ConvertError && ['BAD_MEDIA', 'CONVERT_FAILED'].includes(err.code) && /damaged|supported|read/i.test(err.message),
    );

    const badImage = path.join(dir, 'bad.png');
    await fsp.writeFile(badImage, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(512, 0x41)]));
    await assert.rejects(
      () => convertToGif({ inputPath: badImage, kind: 'image', outputPath: path.join(dir, 'bad-img.gif'), config }),
      (err) => err instanceof ConvertError && err.code === 'CONVERT_FAILED' && /damaged|supported/i.test(err.message),
    );

    const left = (await fsp.readdir(dir)).sort();
    assert.deepEqual(left, ['bad.mp4', 'bad.png']);
  });
});

test('a missing ffmpeg binary gives FFMPEG_MISSING', async () => {
  await withDir(async (dir) => {
    const input = path.join(dir, 'photo.png');
    makePng(input);
    await assert.rejects(
      () => convertToGif({
        inputPath: input,
        kind: 'image',
        outputPath: path.join(dir, 'out.gif'),
        config: testConfig(),
        ffmpegPath: path.join(dir, 'no-such-ffmpeg'),
      }),
      (err) => err instanceof ConvertError && err.code === 'FFMPEG_MISSING',
    );
    assert.ok(resolveFfmpegPath({ ffmpegPath: '/x/ffmpeg' }) === '/x/ffmpeg');
    assert.ok(resolveFfmpegPath(testConfig()).length > 0, 'ffmpeg-static path resolves');
  });
});

test('a GIF over the converted size limit fails with CONVERTED_TOO_LARGE after lower-quality tries', async () => {
  await withDir(async (dir) => {
    const input = path.join(dir, 'photo.png');
    makePng(input, { width: 640, height: 480 });
    await assert.rejects(
      () => convertToGif({
        inputPath: input,
        kind: 'image',
        outputPath: path.join(dir, 'out.gif'),
        config: testConfig({ maxConvertedMb: 0.00001 }), // 10 bytes: nothing can fit
      }),
      (err) => err instanceof ConvertError && err.code === 'CONVERTED_TOO_LARGE' && /larger than .* MB/.test(err.message) && /lower quality/.test(err.message),
    );
    assert.deepEqual(await fsp.readdir(dir), ['photo.png']);
  });
});

test('the ffmpeg timeout gives CONVERT_TIMEOUT and kills the process', async () => {
  await withDir(async (dir) => {
    const input = path.join(dir, 'clip.mp4');
    makeMp4(input, { seconds: 2, width: 320, height: 240, fps: 10 });
    await assert.rejects(
      () => convertToGif({ inputPath: input, kind: 'video', outputPath: path.join(dir, 'out.gif'), config: testConfig({ convertTimeoutMs: 5 }) }),
      (err) => err instanceof ConvertError && err.code === 'CONVERT_TIMEOUT',
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(await fsp.readdir(dir), ['clip.mp4']);
  });
});
