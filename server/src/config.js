import 'dotenv/config';
import os from 'node:os';
import path from 'node:path';

const GIF_PATH_PREFIX = 'gifs';

function toBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function trimSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

export function loadConfig(env = process.env) {
  const port = Number(env.PORT) || 8080;
  const mockMode = toBool(env.MOCK_MODE, false);
  const maxUploadMbRaw = Number(env.MAX_UPLOAD_MB);
  const maxUploadMb = Number.isFinite(maxUploadMbRaw) && maxUploadMbRaw > 0 ? Math.min(maxUploadMbRaw, 100) : 100;
  const rateLimitRaw = Number(env.RATE_LIMIT_PER_HOUR);
  const rateLimitPerHour = Number.isFinite(rateLimitRaw) && rateLimitRaw > 0 ? Math.floor(rateLimitRaw) : 10;

  // Image/video to GIF conversion settings.
  const maxVideoSecondsRaw = Number(env.MAX_VIDEO_SECONDS);
  const maxVideoSeconds = Number.isFinite(maxVideoSecondsRaw) && maxVideoSecondsRaw > 0 ? Math.min(Math.floor(maxVideoSecondsRaw), 300) : 30;
  const gifMaxWidthRaw = Number(env.GIF_MAX_WIDTH);
  const gifMaxWidth = Number.isFinite(gifMaxWidthRaw) && gifMaxWidthRaw >= 16 ? Math.min(Math.floor(gifMaxWidthRaw), 1920) : 480;
  const gifFpsRaw = Number(env.GIF_FPS);
  const gifFps = Number.isFinite(gifFpsRaw) && gifFpsRaw > 0 ? Math.min(Math.max(1, Math.round(gifFpsRaw * 100) / 100), 30) : 15;
  const maxConvertedMbRaw = Number(env.MAX_CONVERTED_MB);
  const maxConvertedMb = Number.isFinite(maxConvertedMbRaw) && maxConvertedMbRaw > 0 ? Math.min(maxConvertedMbRaw, 100) : 100;
  const convertTimeoutRaw = Number(env.CONVERT_TIMEOUT_MS);
  const convertTimeoutMs = Number.isFinite(convertTimeoutRaw) && convertTimeoutRaw >= 1000 ? Math.min(convertTimeoutRaw, 600000) : 120000;

  const mockStorageDir = path.resolve(env.MOCK_STORAGE_DIR || path.join(os.tmpdir(), 'smoothefic-mock-storage'));

  let publicGifBaseUrl = trimSlash(env.PUBLIC_GIF_BASE_URL);
  if (!publicGifBaseUrl) {
    if (mockMode) {
      publicGifBaseUrl = `http://localhost:${port}/mock-gifs`;
    } else {
      throw new Error('PUBLIC_GIF_BASE_URL is required (for example https://raw.githubusercontent.com/smoothefic/gif-storage/main).');
    }
  }

  return {
    port,
    mockMode,
    mockStorageDir,
    tempDir: env.TEMP_DIR ? path.resolve(env.TEMP_DIR) : path.join(os.tmpdir(), 'smoothefic-uploads'),
    databaseUrl: env.DATABASE_URL || '',
    githubToken: env.GITHUB_TOKEN || '',
    githubOwner: env.GITHUB_OWNER || 'smoothefic',
    githubRepo: env.GITHUB_REPO || '',
    githubBranch: env.GITHUB_BRANCH || 'main',
    publicGifBaseUrl,
    gifPathPrefix: GIF_PATH_PREFIX,
    allowedOrigins: String(env.ALLOWED_ORIGIN || '')
      .split(',')
      .map((s) => trimSlash(s.trim()))
      .filter(Boolean),
    maxUploadMb,
    maxUploadBytes: Math.floor(maxUploadMb * 1024 * 1024),
    rateLimitPerHour,
    maxVideoSeconds,
    gifMaxWidth,
    gifFps,
    maxConvertedMb,
    convertTimeoutMs,
    ffmpegPath: env.FFMPEG_PATH || '',
  };
}

export function validateRealConfig(config) {
  const missing = [];
  if (!config.databaseUrl) missing.push('DATABASE_URL');
  if (!config.githubToken) missing.push('GITHUB_TOKEN');
  if (!config.githubRepo) missing.push('GITHUB_REPO');
  if (missing.length) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}. Set them, or use MOCK_MODE=1 for a local mock run.`);
  }
}
