# Smoothefic — free GIF links, no account

Anyone can upload a GIF, an image or a video without an account and get a GIF direct link, an embed code and a page link. Images and videos are converted to GIF on the server.

- **Front end:** static HTML/CSS/JS in this repo, served by GitHub Pages. No build step.
- **Back end:** Node.js + Express in `server/`, deployed on Render's free web service.
- **Converter:** `ffmpeg` from the `ffmpeg-static` npm package (ships a Linux binary; no system install needed).
- **Database:** Neon Postgres (free plan), one row per GIF.
- **Files:** stored in a separate public GitHub repo under the `smoothefic` organization, through the GitHub API.

## Repo layout (and why)

Two repos are used:

1. **Site repo** = `smoothefic/smoothefic.github.io` (this repo). It holds the static site at the root (so GitHub Pages can serve the repo root without any build) and the backend in `server/` (Render's root directory is `server`). Because the repo is named `smoothefic.github.io`, the site is at `https://smoothefic.github.io/`.
2. **GIF storage repo** = `smoothefic/gif-storage` = GIF files only, in `gifs/<id>.gif`. It exists so the storage size is easy to see and stay under ~1 GB, commits stay small, and the fine-grained GitHub token only needs write access to the file storage, not to the site code.

This folder:

```
├── index.html          home page: upload + newest GIFs gallery
├── g.html              GIF page served at /g.html?id=<id>
├── 404.html            same GIF page; GitHub Pages serves it for /g/<id>
├── config.js           front-end config (API base URL) — the ONE place to change it
├── app.js              upload (XHR + progress bar), copy buttons, gallery
├── g.js                GIF page logic and markup (details, view count, links)
├── styles.css          dark UI, works on phones
├── render.env          ready-to-fill env file for Render (placeholders only; never commit real secrets)
├── sql/schema.sql      Neon table SQL (run it in the Neon console)
├── server/
│   ├── package.json
│   ├── .env.example
│   ├── src/index.js    entry point (listen on PORT)
│   ├── src/app.js      Express app and routes
│   ├── src/config.js   env vars
│   ├── src/gif.js      GIF header check (GIF87a / GIF89a), dimensions, size math
│   ├── src/media.js    accepted extensions and content-based file type detection
│   ├── src/convert.js  image/video -> GIF with ffmpeg (two-pass palette, one at a time)
│   ├── src/github.js   Git Data API upload (streamed blob -> tree -> commit -> ref)
│   ├── src/store.js    Neon Postgres store + in-memory mock store
│   ├── src/ratelimit.js per-IP upload rate limit
│   ├── tools/preview.mjs local preview server (serves site + proxies API)
│   └── test/           unit and API tests (node:test, mock mode)
└── README.md
```

## How an upload works

1. Browser sends `POST /api/upload` as multipart form data (field `file`).
2. Multer streams the request into a temp file in `TEMP_DIR` (default: OS temp folder). The file is never held in memory. The 100 MB limit is enforced while the file arrives (`413 FILE_TOO_LARGE`).
3. Server checks the file: not empty, extension in the accepted list (`.gif`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.mp4`, `.webm`, `.mov`, `.m4v`), and the real content matches the extension (GIF / PNG / JPEG / WebP / MP4 / WebM magic bytes). A fake or renamed file is rejected. The file name is cleaned (no folders or control characters, UTF-8 kept).
4. If it is a `.gif`, it goes on as-is (must start with `GIF87a` or `GIF89a`; width and height come from bytes 6–9). If it is an image or video, the server converts it to a temp `.gif` (see "Images and videos" below) and uses that file instead. The saved name ends in `.gif` (`clip.mp4` -> `clip.gif`).
5. Server makes an 8-character random id and writes `gifs/<id>.gif` into the storage repo with the GitHub **Git Data API** (the Contents API stops at about 1 MB):
   - `POST /git/blobs` with a streamed JSON body `{"content":"<base64>","encoding":"base64"}`.
     The base64 is produced chunk by chunk (64 KB) and the exact `Content-Length` is sent, so memory stays small.
   - `GET /git/ref/heads/<branch>` and `GET /git/commits/<sha>` to get the parent commit and tree.
   - `POST /git/trees` with `base_tree` + the new file.
   - `POST /git/commits`, then `PATCH /git/refs/heads/<branch>` (`force: false`).
   - Uploads in one server process run one at a time; a `422` (branch moved) is retried from a fresh ref. Network errors and 5xx are retried.
6. Server inserts the row into `gifs` and returns the direct link, embed code and page path.
7. All temp files (upload, converted GIF, palette) are deleted in all cases: success or error.

Public URL = `PUBLIC_GIF_BASE_URL + "/gifs/<id>.gif"`.
With `PUBLIC_GIF_BASE_URL=https://raw.githubusercontent.com/smoothefic/gif-storage/main` the direct link is
`https://raw.githubusercontent.com/smoothefic/gif-storage/main/gifs/<id>.gif`.
`https://cdn.jsdelivr.net/gh/smoothefic/gif-storage@main` also works and is usually faster.

### Images and videos (converted to GIF)

| Setting | Default | Env var | Notes |
| --- | --- | --- | --- |
| Accepted upload types | GIF, PNG, JPG, JPEG, WebP, MP4, WebM, MOV, M4V | - | Checked by extension **and** by real content. |
| Max upload size | **100 MB** | `MAX_UPLOAD_MB` | Same limit for GIF, image and video files. |
| Max video length | **30 seconds** | `MAX_VIDEO_SECONDS` | Longer videos get `400 VIDEO_TOO_LONG` with the limit in the message. The UI also checks the length in the browser before upload. |
| GIF width | **480 px max** | `GIF_MAX_WIDTH` | Smaller inputs keep their size; aspect ratio is kept. |
| GIF frame rate | **15 fps max** | `GIF_FPS` | Higher frame rate videos are thinned to 15 fps. |
| Max converted GIF size | **100 MB** | `MAX_CONVERTED_MB` | If the GIF is too big, the server retries at 320 px / 10 fps, then 240 px / 8 fps. If it still does not fit: `413 CONVERTED_TOO_LARGE`. |
| Conversion timeout | **120 s** | `CONVERT_TIMEOUT_MS` | A conversion that runs longer is stopped (`504 CONVERT_TIMEOUT`). |
| Concurrency | 1 at a time | - | A small in-process queue serialises conversions, so two big videos do not run together on the 512 MB instance. |
| ffmpeg location | `ffmpeg-static` binary | `FFMPEG_PATH` | Optional override, for example a system ffmpeg. |

How the conversion works (`server/src/convert.js`):

- **Video:** two-pass palette method. Pass 1 runs `fps`, `scale=min(W,iw):-2` and `palettegen=stats_mode=diff` into a temp palette PNG. Pass 2 runs `fps`, `scale` and `paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle` with that palette into a GIF (`-loop 0`, `-an` = no audio). `-t MAX_VIDEO_SECONDS` caps the input. This keeps the colours correct instead of looking washed out.
- **Image:** one frame (`-frames:v 1 -loop 0`): `scale`, `palettegen=max_colors=256`, `paletteuse`. The result is a single-frame GIF.
- Before converting a video, `ffmpeg -i` output is read to confirm there is a video track and to get the duration. If the duration is known and longer than `MAX_VIDEO_SECONDS`, the upload is rejected before any conversion. If a WebM has no duration in its header (common for screen recordings), it is converted with the 30 s cap instead.
- Memory stays low: all files are on disk, ffmpeg reads the temp file and writes a temp `.gif`, and Node only keeps small buffers. Video is decoded at 480 px / 15 fps by the filters, so a 10 s 720p clip uses about 70 MB RSS in total (Node + ffmpeg).
- The UI shows "Converting to GIF…" after the file is sent and keeps the Upload button disabled (text "Converting…") until the GIF is ready. The browser waits up to 5 minutes for the response, so a sleeping Render instance can wake up first.

### Size limit and memory

- Hard limit: **100 MB per file** (`MAX_UPLOAD_MB`, capped at 100). GitHub rejects files over 100 MB. The server returns `413 FILE_TOO_LARGE`; the UI checks the same limit before upload. Converted GIFs are checked against `MAX_CONVERTED_MB` (100 MB) too.
- The upload is streamed to disk, then streamed to GitHub as base64 (about 1.34× the file size on the wire, sent in 64 KB chunks), so the 512 MB Render instance does not hold the file in memory.
- A 100 MB GIF becomes a ~140 MB request body to GitHub. That is within GitHub's blob API (files up to 100 MB) but it can take a while on the free instance, and Render's proxy needs the request body in one go. If very large uploads time out in practice, lower `MAX_UPLOAD_MB` (for example to 25 or 50) and set the same value in `config.js`, so the browser check matches the server limit. Nothing else needs to change.

### Render free tier notes

- The service listens on `process.env.PORT` and sleeps after 15 minutes without traffic. The first request after sleep can take 30–60 seconds. The UI shows "Waking the server…" and a retry hint.
- The rate limit counter lives in memory, so it resets when the instance sleeps or restarts.
- View counts are incremented once per page load (`POST /api/gifs/:id/view`). There is no de-duplication.
- Uploads per IP per hour: 10 (`RATE_LIMIT_PER_HOUR`). Failed uploads count too.

## API

Base URL = the Render URL. All errors look like `{"error":{"code":"...","message":"..."}}`.

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/api/upload` | Multipart form, field `file`. Accepts GIF, images (PNG/JPG/JPEG/WebP) and videos (MP4/WebM/MOV/M4V). Returns `201`: `{ gif, directUrl, pagePath, embed }`. Errors: `400 NO_FILE`, `400 EMPTY_FILE`, `400 UNSUPPORTED_TYPE`, `400 NOT_A_GIF`, `400 BAD_MEDIA`, `400 VIDEO_TOO_LONG`, `413 FILE_TOO_LARGE`, `413 CONVERTED_TOO_LARGE`, `422 CONVERT_FAILED`, `429 RATE_LIMITED`, `500 FFMPEG_MISSING`, `500 UPLOAD_FAILED`, `504 CONVERT_TIMEOUT`. |
| `GET` | `/api/gifs?page=1&limit=24` | Newest first. `limit` max 50. Returns `{ gifs: [...], page, limit, hasMore }`. |
| `GET` | `/api/gifs/:id` | One GIF: `{ gif }`, or `404 GIF_NOT_FOUND`. |
| `POST` | `/api/gifs/:id/view` | Adds 1 view and returns `{ gif }`. |
| `GET` | `/api/health` | `{ ok, mockMode, maxUploadMb, maxVideoSeconds, maxConvertedMb, gifMaxWidth, gifFps, acceptedExtensions }`. |

GIF object:

```json
{
  "id": "k7m2p9qa",
  "filename": "party.gif",
  "size": 482113,
  "width": 480,
  "height": 270,
  "githubPath": "gifs/k7m2p9qa.gif",
  "publicUrl": "https://raw.githubusercontent.com/smoothefic/gif-storage/main/gifs/k7m2p9qa.gif",
  "views": 3,
  "createdAt": "2026-12-28T10:15:00.000Z"
}
```

Upload response:

```json
{
  "gif": { "...": "GIF object" },
  "directUrl": "https://raw.githubusercontent.com/smoothefic/gif-storage/main/gifs/k7m2p9qa.gif",
  "pagePath": "/g/k7m2p9qa",
  "embed": "<img src=\"https://raw.githubusercontent.com/smoothefic/gif-storage/main/gifs/k7m2p9qa.gif\" alt=\"party.gif\" loading=\"lazy\">"
}
```

CORS: only `ALLOWED_ORIGIN` plus `http://localhost` / `http://127.0.0.1` (any port) get CORS headers.

## Environment variables (Render service)

Set these in Render → your service → Environment. Example values:

| Variable | Example | Notes |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql://user:pass@ep-xxx.us-east-2.aws.neon.tech/neondb?sslmode=require` | Neon connection string. |
| `GITHUB_TOKEN` | `github_pat_11ABC...` | Fine-grained token, **Contents: Read and write** on the GIF storage repo only. |
| `GITHUB_OWNER` | `smoothefic` | Owner of the storage repo (the organization). |
| `GITHUB_REPO` | `gif-storage` | The GIF storage repo (not the site repo). |
| `GITHUB_BRANCH` | `main` | Branch that receives commits. |
| `PUBLIC_GIF_BASE_URL` | `https://raw.githubusercontent.com/smoothefic/gif-storage/main` | No trailing slash. Or `https://cdn.jsdelivr.net/gh/smoothefic/gif-storage@main`. |
| `ALLOWED_ORIGIN` | `https://smoothefic.github.io` | Comma-separated list of browser origins. Add your exact Pages origin. `localhost` is always allowed. |
| `MAX_UPLOAD_MB` | `100` | Optional. Default 100. Values over 100 are clamped to 100. |
| `RATE_LIMIT_PER_HOUR` | `10` | Optional. Default 10. |
| `MOCK_MODE` | `0` | Leave unset or `0` on Render. `1` = local mock mode (no Neon, no GitHub). |
| `MAX_VIDEO_SECONDS` | `30` | Optional. Longest video accepted for conversion (max 300). |
| `GIF_MAX_WIDTH` | `480` | Optional. Max GIF width in px. Smaller inputs are not scaled up. |
| `GIF_FPS` | `15` | Optional. Max GIF frame rate for videos. |
| `MAX_CONVERTED_MB` | `100` | Optional. Max converted GIF size (capped at 100). |
| `CONVERT_TIMEOUT_MS` | `120000` | Optional. Per-ffmpeg-run timeout. |
| `FFMPEG_PATH` | empty | Optional. Use another ffmpeg binary instead of the `ffmpeg-static` one. |
| `PORT` | set by Render | Do not set by hand on Render. |

The server creates the `gifs` table on start if it is missing (`CREATE TABLE IF NOT EXISTS`). `sql/schema.sql` is the same SQL for the Neon console.

## Run locally

Needs Node.js 20 or newer.

```bash
cd server
npm install

# 1) Tests (mock mode, no secrets needed)
npm test

# 2) Start the API in mock mode: files go to ./.mock-storage, served at /mock-gifs,
#    metadata lives in memory. No Neon, no GitHub.
MOCK_MODE=1 PORT=8080 npm start

# 3) In a second terminal: serve the site on http://localhost:3000 and proxy /api + /mock-gifs
npm run preview
```

Open `http://localhost:3000`. Upload a GIF, use the gallery, click a card to open `/g/<id>`.

You can also serve the repo root with any static server (for example `python3 -m http.server 5500`) while `config.js` points `API_BASE_URL` at `http://localhost:8080`; localhost origins are always allowed by CORS. The GIF page is then at `/g.html?id=<id>`.

Real mode locally: copy `server/.env.example` to `server/.env`, fill in the values, then `npm start` in `server/`.

### Test a large file

```bash
# Make a 60 MB file with a GIF header and upload it (mock mode):
node -e "const fs=require('fs');const fd=fs.openSync('/tmp/big.gif','w');fs.writeSync(fd,Buffer.from('GIF89a'));const b=Buffer.alloc(1024*1024,7);for(let i=0;i<60;i++)fs.writeSync(fd,b);fs.closeSync(fd)"
curl -s -F "file=@/tmp/big.gif;filename=big.gif" http://localhost:8080/api/upload
```

## Deploy with free plans

**Render (backend):** New → Web Service → connect the site repo → Root Directory `server` → Build Command `npm install` → Start Command `npm start` → Instance Type Free → add the env vars from `render.env` (fill the two secrets) → deploy. Note the URL, for example `https://smoothefic-github-io.onrender.com`.

`npm install` downloads the `ffmpeg-static` Linux binary (about 80 MB) into `node_modules`; no extra Render setting is needed. If a build log says ffmpeg could not be downloaded, deploy again (it is a download from GitHub releases during install).

**Front end:** edit `config.js` in the site repo:

```js
window.GIFHOST_CONFIG = {
  API_BASE_URL: "https://smoothefic-gifhost.onrender.com",
  SITE_BASE_URL: "",
  MAX_UPLOAD_MB: 100,
};
```

Commit and push. GitHub Pages → branch `main`, folder `/ (root)`. Site URL: `https://smoothefic.github.io/`.
`ALLOWED_ORIGIN` on Render is `https://smoothefic.github.io` (the origin has no path). Page links like `https://smoothefic.github.io/g/<id>` work through `404.html`.

`render.env` in the repo root holds all Render variables with the chosen values. Open Render → your service → Environment → **Add from .env**, paste its content, then replace the `DATABASE_URL` and `GITHUB_TOKEN` placeholders with your real values (or add those two by hand). The conversion settings (`MAX_VIDEO_SECONDS`, `GIF_MAX_WIDTH`, `GIF_FPS`, `MAX_CONVERTED_MB`, `CONVERT_TIMEOUT_MS`, `FFMPEG_PATH`) are optional: the defaults apply when they are not set on Render.

## What was tested (and what was not)

Tested locally in this workspace:

- 42 automated tests pass (`cd server && npm test`): the original GIF upload tests, plus content detection by magic bytes, extension rules, ffprobe-output parsing, palette argument checks, quality fallback steps, the serial queue, real ffmpeg conversions (PNG, JPG, WebP, animated 720p MP4, WebM, frame count ~15 fps, too-long video rejected with the limit, damaged files, missing ffmpeg, converted-size limit, timeout), and API tests for PNG/MP4/WebM uploads, too-long videos, fake `.mp4` / `.png`, unsupported types and missing ffmpeg, with checks that the saved bytes are a real GIF and that the temp folder is empty afterwards.
- Local mock server with curl: PNG, JPG, WebP, 3 s MP4, 2 s WebM, animated GIF, MOV-extension MP4 (all `201`, saved bytes are `GIF89a` with the reported size), bad `.mp4` renamed from text (`400 BAD_MEDIA`), 31 s video (`400 VIDEO_TOO_LONG`), fake `.gif` (`400 NOT_A_GIF`); temp folder empty after every upload.
- Browser flow in the preview panel against the mock API: new hint text and accept list, picking a 10 s 720p MP4 shows "Converting to GIF…" with the button disabled (text "Converting…"), then the normal result screen (direct link, embed, page link) and the gallery card; PNG upload works the same way; a 31 s video is stopped in the browser with "This video is 31.0 seconds long. The maximum video length is 30 seconds…".
- 10 s 1280x720 30 fps H.264 video (3.8 MB) on this machine: conversion took **about 1.8 s** (two ffmpeg passes), produced a 2.05 MB 480x270 GIF, peak memory about **71 MB RSS** for Node + ffmpeg together. The same clip on Render's free instance took about **34 s** (see the live run below).
- Live end-to-end run after the Render deploy (commit `0d1b21f`; `/api/health` showed the new limits): a 3 s 640x360 MP4 became a 480x270 GIF in about **10.5 s**, a 10 s 1280x720 MP4 became a 2.05 MB 480x270 GIF in about **34 s**, and a PNG became a GIF in about 3 s. The direct `raw.githubusercontent.com` link returned the GIF bytes, `/g/<id>` served the GIF page, and the gallery listed the new GIFs next to the older ones. A fake `.mp4` got `400 BAD_MEDIA` and a 31 s video got `400 VIDEO_TOO_LONG` on the live API.

Original checks (still true):

- GIF header checks (GIF87a, GIF89a, fake, short, empty), extension check, file name cleaning (UTF-8, folders, control characters), base64 streaming length and content match for many sizes, chunk sizes, the GitHub call sequence (blob → tree → commit → ref) with a fake fetch that checks the streamed body and `Content-Length`, retry on `422`, clear `404` error, mock storage, rate limiter, CORS rules, and end-to-end API tests: upload, reject fake / empty / missing file, `413` over the size limit, `429` rate limit, newest-first paging, get by id, view counter, embed escaping, no temp files left behind.
- Real server process in mock mode with curl: upload, served GIF bytes match, gallery, view, 404, 101 MB rejected with `413`, 60 MB accepted (server memory stayed around 90–100 MB), temp folder empty after every request.
- Browser flow in the preview panel against the mock API: pick file, Upload, result panel with direct link / embed / page link, Copy button, gallery with lazy-loaded images that render, Random GIF button, `/g/<id>` page (name, size, dimensions, date, views, image), unknown id error, wrong file type error.
- The preview server serves `/g/<id>` through `404.html`, the same fallback GitHub Pages uses, so the page link path was checked.

Not tested for real (no credentials were used, no accounts or repos were created):

- Real Neon Postgres (the SQL and `pg` queries were not run against Neon; the table auto-create uses the same file as `sql/schema.sql`).
- Real GitHub API: token auth, the storage repo, branch updates, and the public raw/jsDelivr URL.
- Real Render free instance: cold start time, 15-minute sleep, and a real 100 MB upload end to end. Single image/video conversions were tested live (timings above); a 100 MB file was not.
- A real phone .mov (HEVC/H.265) file: the tests used H.264 MP4, VP8 WebM and synthetic MOV-extension MP4. iPhones record HEVC by default; ffmpeg-static includes an HEVC decoder, but this was not tried with a real phone file.
- GitHub Pages hosting itself (custom 404 behaviour was only simulated).

## What Smoothefic still needs to do

1. **Neon:** create a free project and database. Copy the connection string (it contains the password). In the Neon SQL editor, run `sql/schema.sql` (or let the server create the table on first start).
2. **GitHub storage repo:** `smoothefic/gif-storage` is already created (public, `main` branch, one `README.md` commit). Do not put site code there. Keep it under ~1 GB.
3. **GitHub token:** create a fine-grained personal access token (Settings → Developer settings → Fine-grained tokens):
   - Resource owner: `smoothefic`
   - Repository access: Only select repositories → `gif-storage`
   - Permissions: Contents → Read and write
   - Copy the token.
4. **Site repo:** `smoothefic/smoothefic.github.io` is already created and holds this code on `main`. After step 5, set `API_BASE_URL` in `config.js` to the Render URL and push again.
5. **Render:** New → Web Service → connect the site repo → Root Directory `server`, Build Command `npm install`, Start Command `npm start`, Instance Type Free. Add env vars from `render.env` (use **Add from .env**), then put your real `DATABASE_URL` and `GITHUB_TOKEN` in place of the placeholders. Deploy and copy the service URL.
6. **Point the site at the API:** set `API_BASE_URL` in `config.js` to the Render URL, commit, push.
7. **GitHub Pages:** site repo → Settings → Pages. If Pages is not on yet: Source: Deploy from a branch → `main`, folder `/ (root)` → Save. Wait for the deploy. The site is at `https://smoothefic.github.io/`.
8. **Check:** open the Pages URL, upload a GIF, check the direct link (`raw.githubusercontent.com/...`) loads, open the page link `/g/<id>`, and check the gallery. If the first request is slow, Render was asleep.
