// Generate small real image and video files with the bundled ffmpeg.
// Used by the tests (and handy for local checks).

import { spawnSync } from 'node:child_process';
import ffmpegStatic from 'ffmpeg-static';

const FFMPEG = process.env.FFMPEG_PATH || ffmpegStatic;

function ff(args) {
  const res = spawnSync(FFMPEG, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`ffmpeg failed (${res.status}): ${res.stderr || ''}`);
  }
}

export function makePng(file, { width = 320, height = 240 } = {}) {
  ff(['-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=1`, '-frames:v', '1', file]);
}

export function makeJpg(file, { width = 320, height = 240 } = {}) {
  ff(['-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=1`, '-frames:v', '1', '-q:v', '3', file]);
}

export function makeWebp(file, { width = 320, height = 240 } = {}) {
  ff(['-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=1`, '-frames:v', '1', '-c:v', 'libwebp', '-q:v', '75', file]);
}

export function makeMp4(file, { seconds = 2, width = 1280, height = 720, fps = 30, audio = false } = {}) {
  const args = ['-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=${fps}`];
  if (audio) args.push('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100');
  args.push('-t', String(seconds), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p');
  if (audio) args.push('-c:a', 'aac', '-shortest');
  else args.push('-an');
  args.push(file);
  ff(args);
}

export function makeWebm(file, { seconds = 1, width = 320, height = 240, fps = 15 } = {}) {
  ff([
    '-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=${fps}`,
    '-t', String(seconds),
    '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '200k',
    '-an', file,
  ]);
}

export { FFMPEG };
