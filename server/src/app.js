// Express app for the Smoothefic GIF API.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import express from 'express';
import multer from 'multer';
import { parseGifHeader } from './gif.js';
import { createRateLimiter } from './ratelimit.js';
import { kindForExtension, kindForContent, detectContentType, ACCEPTED_EXTENSIONS_TEXT } from './media.js';
import { ConvertError, convertToGif, createSerialQueue, resolveFfmpegPath } from './convert.js';

const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const DEFAULT_PAGE_LIMIT = 24;
const MAX_PAGE_LIMIT = 50;

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function generateId(length = 8) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  return out;
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Browsers send UTF-8 file names, but the multipart parser reads them as latin1.
// Fix names like "cafÃ©.gif" -> "café.gif", remove folders and control characters.
export function cleanFilename(raw) {
  let name = String(raw || 'upload.gif');
  if (/[\u0080-\u00ff]/.test(name)) {
    const decoded = Buffer.from(name, 'latin1').toString('utf8');
    if (!decoded.includes('\ufffd')) name = decoded;
  }
  name = name.replace(/\\/g, '/').split('/').pop().replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return name.slice(0, 200) || 'upload.gif';
}

function isLocalOrigin(origin) {
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

export function isOriginAllowed(origin, allowedOrigins) {
  if (!origin) return false;
  if (isLocalOrigin(origin)) return true;
  return allowedOrigins.includes(origin.replace(/\/+$/, ''));
}

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

// A converted image or video is saved under a .gif name: clip.mp4 -> clip.gif
function toGifName(filename) {
  return String(filename || 'upload').replace(/\.[a-z0-9]+$/i, '.gif');
}

// ConvertError -> HTTP error with a friendly message.
const CONVERT_ERROR_STATUS = {
  VIDEO_TOO_LONG: 400,
  BAD_MEDIA: 400,
  CONVERTED_TOO_LARGE: 413,
  CONVERT_TIMEOUT: 504,
  CONVERT_FAILED: 422,
  FFMPEG_MISSING: 500,
};

function convertErrorToHttp(err) {
  if (err instanceof ConvertError) {
    return new HttpError(CONVERT_ERROR_STATUS[err.code] || 500, err.code, err.message);
  }
  console.error('[server] conversion error:', err && err.stack ? err.stack : err);
  return new HttpError(500, 'CONVERT_FAILED', 'Conversion failed on the server. Try again in a moment.');
}

async function readHead(filePath, size, length = 32) {
  const head = Buffer.alloc(length);
  const handle = await fsp.open(filePath, 'r');
  let bytesRead = 0;
  try {
    ({ bytesRead } = await handle.read(head, 0, Math.min(length, size), 0));
  } finally {
    await handle.close();
  }
  return head.subarray(0, bytesRead);
}

export function createApp({ config, store, github, rateLimiter } = {}) {
  const app = express();
  app.disable('x-powered-by');
  // Render sits behind one proxy; trust it so req.ip is the visitor IP.
  app.set('trust proxy', 1);

  const uploadLimiter = rateLimiter || createRateLimiter({ limit: config.rateLimitPerHour, windowMs: 60 * 60 * 1000 });
  // Image/video conversions run one at a time, so two big videos do not exhaust memory.
  const convertQueue = createSerialQueue();
  const ffmpegPath = resolveFfmpegPath(config);

  // CORS: only the configured site origin plus localhost for tests.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, config.allowedOrigins)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
      res.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      res.set('Access-Control-Allow-Headers', 'Content-Type');
      res.set('Access-Control-Max-Age', '86400');
    }
    if (req.method === 'OPTIONS') {
      return res.status(origin && isOriginAllowed(origin, config.allowedOrigins) ? 204 : 403).end();
    }
    return next();
  });

  if (config.mockMode) {
    app.use('/mock-gifs', express.static(config.mockStorageDir, { index: false }));
  }

  try {
    fs.mkdirSync(config.tempDir, { recursive: true });
  } catch {
    // multer will report a clear error if the temp folder is not writable
  }

  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, config.tempDir),
      filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.upload`),
    }),
    limits: {
      fileSize: config.maxUploadBytes,
      files: 1,
      fields: 5,
      parts: 10,
    },
  });

  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      mockMode: !!config.mockMode,
      maxUploadMb: config.maxUploadMb,
      maxVideoSeconds: config.maxVideoSeconds,
      maxConvertedMb: config.maxConvertedMb,
      gifMaxWidth: config.gifMaxWidth,
      gifFps: config.gifFps,
      acceptedExtensions: ACCEPTED_EXTENSIONS_TEXT,
    });
  });

  // POST /api/upload  (multipart form field "file")
  app.post(
    '/api/upload',
    uploadLimiter,
    (req, res, next) => {
      upload.single('file')(req, res, (err) => {
        if (!err) return next();
        if (err instanceof multer.MulterError) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({
              error: {
                code: 'FILE_TOO_LARGE',
                message: `This file is larger than ${config.maxUploadMb} MB. The maximum upload size is ${config.maxUploadMb} MB.`,
              },
            });
          }
          return res.status(400).json({
            error: { code: 'UPLOAD_FAILED', message: `Upload failed: ${err.message}. Send the file as form field "file".` },
          });
        }
        return next(err);
      });
    },
    asyncHandler(async (req, res) => {
      const file = req.file;
      if (!file) {
        throw new HttpError(400, 'NO_FILE', 'Choose a GIF, image or video file first. Send it as form field "file".');
      }
      let convertedPath = null;
      try {
        const filename = cleanFilename(file.originalname);
        if (file.size === 0) {
          throw new HttpError(400, 'EMPTY_FILE', 'This file is empty.');
        }
        const kind = kindForExtension(filename);
        if (!kind) {
          throw new HttpError(
            400,
            'UNSUPPORTED_TYPE',
            `Only GIF, image and video files are accepted (${ACCEPTED_EXTENSIONS_TEXT}).`,
          );
        }

        const head = await readHead(file.path, file.size, 32);
        const contentType = detectContentType(head);

        // gifPath is the file that is saved to the storage repo; for images and
        // videos it is the converted temp file.
        let gifPath = file.path;
        let gifSize = file.size;
        let gifFilename = filename;
        let info;

        if (kind === 'gif') {
          info = parseGifHeader(head.subarray(0, Math.min(head.length, 10)));
          if (!info.valid) {
            throw new HttpError(400, 'NOT_A_GIF', info.reason || 'This is not a real GIF.');
          }
        } else {
          // Image or video: check the real content, then convert to GIF.
          if (contentType === 'gif') {
            throw new HttpError(
              400,
              'BAD_MEDIA',
              `This file is named "${filename}" but its content is a GIF. Rename it to end in .gif and upload it again.`,
            );
          }
          if (kindForContent(contentType) !== kind) {
            throw new HttpError(
              400,
              'BAD_MEDIA',
              kind === 'image'
                ? `"${filename}" is not a real image. PNG, JPG and WebP images are accepted.`
                : `"${filename}" is not a real video. MP4, MOV, WebM and M4V videos are accepted.`,
            );
          }

          convertedPath = `${file.path}.gif`;
          const startedAt = Date.now();
          let conversion;
          try {
            conversion = await convertQueue(() => convertToGif({
              inputPath: file.path,
              kind,
              outputPath: convertedPath,
              config,
              ffmpegPath,
            }));
          } catch (err) {
            throw convertErrorToHttp(err);
          }
          gifPath = convertedPath;
          gifSize = conversion.size;
          gifFilename = toGifName(filename);
          info = { width: conversion.width, height: conversion.height };
          console.log(
            `[server] converted ${kind} "${filename}" to ${gifSize} bytes in ${Date.now() - startedAt} ms ` +
              `(${conversion.attempts} pass(es), ${info.width}x${info.height})`,
          );
        }

        let saved = null;
        let row = null;
        let lastDbError = null;
        for (let attempt = 0; attempt < 3 && !row; attempt++) {
          const id = generateId();
          saved = await github.putGif({ id, filePath: gifPath, size: gifSize });
          try {
            row = await store.insertGif({
              id,
              filename: gifFilename,
              size: gifSize,
              width: info.width,
              height: info.height,
              githubPath: saved.path,
              publicUrl: saved.publicUrl,
            });
          } catch (err) {
            if (err && err.code === '23505') {
              // Rare id collision; try another id.
              lastDbError = err;
              continue;
            }
            throw err;
          }
        }
        if (!row) throw lastDbError || new Error('Could not save the GIF record.');

        res.status(201).json({
          gif: row,
          directUrl: row.publicUrl,
          pagePath: `/g/${row.id}`,
          embed: `<img src="${escapeAttr(row.publicUrl)}" alt="${escapeAttr(row.filename)}" loading="lazy">`,
        });
      } finally {
        await fsp.unlink(file.path).catch(() => {});
        if (convertedPath) await fsp.unlink(convertedPath).catch(() => {});
      }
    }),
  );

  // GET /api/gifs?page=1&limit=24  (newest first)
  app.get(
    '/api/gifs',
    asyncHandler(async (req, res) => {
      const pageRaw = Number.parseInt(String(req.query.page ?? '1'), 10);
      const limitRaw = Number.parseInt(String(req.query.limit ?? String(DEFAULT_PAGE_LIMIT)), 10);
      const page = Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1;
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, MAX_PAGE_LIMIT) : DEFAULT_PAGE_LIMIT;
      const offset = (page - 1) * limit;

      const rows = await store.listGifs({ limit: limit + 1, offset });
      const hasMore = rows.length > limit;
      const gifs = hasMore ? rows.slice(0, limit) : rows;
      res.json({ gifs, page, limit, hasMore });
    }),
  );

  // GET /api/gifs/:id
  app.get(
    '/api/gifs/:id',
    asyncHandler(async (req, res) => {
      const gif = await store.getGif(req.params.id);
      if (!gif) throw new HttpError(404, 'GIF_NOT_FOUND', 'No GIF exists with this id.');
      res.json({ gif });
    }),
  );

  // POST /api/gifs/:id/view
  app.post(
    '/api/gifs/:id/view',
    asyncHandler(async (req, res) => {
      const gif = await store.incrementViews(req.params.id);
      if (!gif) throw new HttpError(404, 'GIF_NOT_FOUND', 'No GIF exists with this id.');
      res.json({ gif });
    }),
  );

  app.use('/api', (req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unknown API route.' } });
  });

  // Error handler.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'UPLOAD_FAILED', message: 'Request body is too large.' } });
    }
    console.error('[server] unhandled error:', err && err.stack ? err.stack : err);
    return res.status(500).json({
      error: { code: 'UPLOAD_FAILED', message: 'The upload failed on the server. Try again in a moment.' },
    });
  });

  return app;
}
