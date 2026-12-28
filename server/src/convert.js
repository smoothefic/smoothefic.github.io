// Convert images and videos to GIF with ffmpeg.
// - Video: two-pass palette (palettegen -> paletteuse) so the colours do not look washed out.
// - Image: one frame -> a single-frame GIF.
// - Conversions run one at a time, so a small Render instance does not run out of memory.
// - If the GIF would be too big, it retries with a smaller width and lower frame rate.

import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import ffmpegStatic from 'ffmpeg-static';
import { parseGifHeader } from './gif.js';

const MAX_STDERR_CHARS = 32 * 1024;

export class ConvertError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ConvertError';
    this.code = code;
  }
}

export function resolveFfmpegPath(config = {}) {
  return config.ffmpegPath || process.env.FFMPEG_PATH || ffmpegStatic || '';
}

/**
 * Run ffmpeg and collect the end of its error output.
 * Resolves with { code, signal, stderr } for any exit code.
 * Rejects with ConvertError FFMPEG_MISSING when the binary cannot start,
 * or CONVERT_TIMEOUT when it runs longer than timeoutMs.
 */
export function runFfmpeg(args, { ffmpegPath, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const bin = ffmpegPath || resolveFfmpegPath();
    if (!bin) {
      reject(new ConvertError('FFMPEG_MISSING', 'The GIF converter is not available on the server. Try again later.'));
      return;
    }
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
      reject(spawnError(err));
      return;
    }

    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      reject(new ConvertError('CONVERT_TIMEOUT', 'Converting to GIF took too long. Try a shorter or smaller video.'));
    }, timeoutMs);

    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(spawnError(err));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code === null ? -1 : code, stderr });
    });
  });
}

function spawnError(err) {
  if (err && (err.code === 'ENOENT' || err.code === 'EACCES')) {
    return new ConvertError('FFMPEG_MISSING', 'The GIF converter is not available on the server. Try again later.');
  }
  return new ConvertError('CONVERT_FAILED', 'Could not start the GIF converter on the server. Try again in a moment.');
}

/** Read duration and "has a video track" from `ffmpeg -i` error output. */
export function parseProbeOutput(stderr) {
  const text = String(stderr || '');
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  const durationSeconds = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
  const hasVideo = /Stream #\d+:\d+[^\n]*Video:/.test(text);
  return { durationSeconds, hasVideo };
}

export function buildPaletteArgs({ inputPath, palettePath, width, fps, maxSeconds }) {
  return [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
    '-t', String(maxSeconds),
    '-i', inputPath,
    '-vf', `fps=${fps},scale='min(${width},iw)':-2:flags=lanczos,palettegen=stats_mode=diff`,
    '-frames:v', '1', '-update', '1',
    palettePath,
  ];
}

export function buildVideoToGifArgs({ inputPath, palettePath, outputPath, width, fps, maxSeconds }) {
  return [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
    '-t', String(maxSeconds),
    '-i', inputPath, '-i', palettePath,
    '-lavfi', `fps=${fps},scale='min(${width},iw)':-2:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
    '-an', '-loop', '0',
    outputPath,
  ];
}

export function buildImageToGifArgs({ inputPath, outputPath, width }) {
  return [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
    '-i', inputPath,
    '-vf', `scale='min(${width},iw)':-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=bayer:bayer_scale=5`,
    '-frames:v', '1', '-loop', '0',
    outputPath,
  ];
}

/**
 * Quality steps: the default width/fps first, then smaller and slower versions
 * when the GIF would be too big. Duplicates are removed.
 */
export function qualitySteps(config) {
  const width = config.gifMaxWidth;
  const fps = config.gifFps;
  const candidates = [
    { width, fps },
    { width: Math.min(320, width), fps: Math.min(10, fps) },
    { width: Math.min(240, width), fps: Math.min(8, fps) },
  ];
  const seen = new Set();
  return candidates.filter((step) => {
    const key = `${step.width}x${step.fps}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function runStep(args, opts) {
  const result = await runFfmpeg(args, opts);
  if (result.code !== 0) {
    const detail = result.stderr.trim().split('\n').slice(-3).join(' | ');
    if (detail) console.error('[convert] ffmpeg failed:', detail);
    throw new ConvertError('CONVERT_FAILED', 'Could not convert this file to a GIF. The file may be damaged, or its format or codec is not supported.');
  }
}

const READ_ERROR_RE = /Invalid data found|could not find codec parameters|moov atom not found|End of file|Error opening input/i;

/**
 * Convert one image or video file to a GIF at outputPath.
 * @returns {Promise<{width: number|null, height: number|null, size: number, attempts: number}>}
 */
export async function convertToGif({ inputPath, kind, outputPath, config, ffmpegPath }) {
  const opts = { ffmpegPath, timeoutMs: config.convertTimeoutMs };
  const maxBytes = Math.floor(config.maxConvertedMb * 1024 * 1024);
  const palettePath = `${outputPath}.palette.png`;
  let ok = false;

  try {
    if (kind === 'video') {
      // Probe first: is there a video track, and how long is it?
      const probe = await runFfmpeg(['-hide_banner', '-nostdin', '-i', inputPath], opts);
      const info = parseProbeOutput(probe.stderr);
      if (!info.hasVideo) {
        if (info.durationSeconds === null || READ_ERROR_RE.test(probe.stderr)) {
          throw new ConvertError('BAD_MEDIA', 'This video cannot be read. The file may be damaged, or its format is not supported.');
        }
        throw new ConvertError('BAD_MEDIA', 'This file has no video track, so it cannot be turned into a GIF.');
      }
      if (info.durationSeconds !== null && info.durationSeconds > config.maxVideoSeconds + 0.6) {
        const seconds = Math.round(info.durationSeconds * 10) / 10;
        throw new ConvertError(
          'VIDEO_TOO_LONG',
          `This video is ${seconds} seconds long. The maximum video length is ${config.maxVideoSeconds} seconds. Trim it and try again.`,
        );
      }
    }

    const steps = qualitySteps(config);
    let size = 0;
    let used = 0;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      used = i + 1;
      if (kind === 'video') {
        await runStep(buildPaletteArgs({ inputPath, palettePath, width: step.width, fps: step.fps, maxSeconds: config.maxVideoSeconds }), opts);
        await runStep(buildVideoToGifArgs({ inputPath, palettePath, outputPath, width: step.width, fps: step.fps, maxSeconds: config.maxVideoSeconds }), opts);
      } else {
        await runStep(buildImageToGifArgs({ inputPath, outputPath, width: step.width }), opts);
      }
      const stat = await fsp.stat(outputPath).catch(() => null);
      size = stat ? stat.size : 0;
      if (size > 0 && size <= maxBytes) break;
      // Too big: remove it and try the next, smaller step.
      await fsp.rm(outputPath, { force: true }).catch(() => {});
    }

    if (!size) {
      throw new ConvertError('CONVERT_FAILED', 'Could not convert this file to a GIF.');
    }
    if (size > maxBytes) {
      throw new ConvertError(
        'CONVERTED_TOO_LARGE',
        `The converted GIF would be larger than ${config.maxConvertedMb} MB, even at lower quality. Try a shorter or smaller video.`,
      );
    }

    const handle = await fsp.open(outputPath, 'r');
    const head = Buffer.alloc(10);
    let bytesRead = 0;
    try {
      ({ bytesRead } = await handle.read(head, 0, 10, 0));
    } finally {
      await handle.close();
    }
    const gifInfo = parseGifHeader(head.subarray(0, bytesRead));
    if (!gifInfo.valid) {
      throw new ConvertError('CONVERT_FAILED', 'The converted file is not a valid GIF.');
    }

    ok = true;
    return { width: gifInfo.width, height: gifInfo.height, size, attempts: used };
  } finally {
    await fsp.rm(palettePath, { force: true }).catch(() => {});
    if (!ok) await fsp.rm(outputPath, { force: true }).catch(() => {});
  }
}

/** Small FIFO queue: tasks run one at a time, in order. */
export function createSerialQueue() {
  let tail = Promise.resolve();
  return function enqueue(task) {
    const run = tail.then(task, task);
    tail = run.then(() => {}, () => {});
    return run;
  };
}
