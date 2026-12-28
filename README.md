# Smoothefic — free GIF links, no account

Anyone can upload a GIF without an account and get a direct link, an embed code and a page link.

- **Front end:** static HTML/CSS/JS in this repo, served by GitHub Pages. No build step.
- **Back end:** Node.js + Express in `server/`, deployed on Render's free web service.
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
│   ├── src/github.js   Git Data API upload (streamed blob -> tree -> commit -> ref)
│   ├── src/store.js    Neon Postgres store + in-memory mock store
│   ├── src/ratelimit.js per-IP upload rate limit
│   ├── tools/preview.mjs local preview server (serves site + proxies API)
│   └── test/           unit and API tests (node:test, mock mode)
└── README.md
```

## How an upload works

1. Browser sends `POST /api/upload` as multipart form data (field `file`).
2. Multer streams the request into a temp file in `TEMP_DIR` (default: OS temp folder). The file is never held in memory.
3. Server checks: has the file, name ends in `.gif`, file is not empty, file starts with `GIF87a` or `GIF89a`. Width and height are read from bytes 6–9. The file name is cleaned (no folders or control characters, UTF-8 kept).
4. Server makes an 8-character random id and writes `gifs/<id>.gif` into the storage repo with the GitHub **Git Data API** (the Contents API stops at about 1 MB):
   - `POST /git/blobs` with a streamed JSON body `{"content":"<base64>","encoding":"base64"}`.
     The base64 is produced chunk by chunk (64 KB) and the exact `Content-Length` is sent, so memory stays small.
   - `GET /git/ref/heads/<branch>` and `GET /git/commits/<sha>` to get the parent commit and tree.
   - `POST /git/trees` with `base_tree` + the new file.
   - `POST /git/commits`, then `PATCH /git/refs/heads/<branch>` (`force: false`).
   - Uploads in one server process run one at a time; a `422` (branch moved) is retried from a fresh ref. Network errors and 5xx are retried.
5. Server inserts the row into `gifs` and returns the direct link, embed code and page path.
6. Temp file is deleted in all cases.

Public URL = `PUBLIC_GIF_BASE_URL + "/gifs/<id>.gif"`.
With `PUBLIC_GIF_BASE_URL=https://raw.githubusercontent.com/smoothefic/gif-storage/main` the direct link is
`https://raw.githubusercontent.com/smoothefic/gif-storage/main/gifs/<id>.gif`.
`https://cdn.jsdelivr.net/gh/smoothefic/gif-storage@main` also works and is usually faster.

### Size limit and memory

- Hard limit: **100 MB per file** (`MAX_UPLOAD_MB`, capped at 100). GitHub rejects files over 100 MB. The server returns `413 FILE_TOO_LARGE`; the UI checks the same limit before upload.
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
| `POST` | `/api/upload` | Multipart form, field `file`. Returns `201`: `{ gif, directUrl, pagePath, embed }`. Errors: `400 NO_FILE`, `400 NOT_A_GIF`, `400 EMPTY_FILE`, `413 FILE_TOO_LARGE`, `429 RATE_LIMITED`, `500 UPLOAD_FAILED`. |
| `GET` | `/api/gifs?page=1&limit=24` | Newest first. `limit` max 50. Returns `{ gifs: [...], page, limit, hasMore }`. |
| `GET` | `/api/gifs/:id` | One GIF: `{ gif }`, or `404 GIF_NOT_FOUND`. |
| `POST` | `/api/gifs/:id/view` | Adds 1 view and returns `{ gif }`. |
| `GET` | `/api/health` | `{ ok, mockMode, maxUploadMb }`. |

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

**Render (backend):** New → Web Service → connect the site repo → Root Directory `server` → Build Command `npm install` → Start Command `npm start` → Instance Type Free → add the env vars from `render.env` (fill the two secrets) → deploy. Note the URL, for example `https://smoothefic-gifhost.onrender.com`.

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

`render.env` in the repo root holds all Render variables with the chosen values. Open Render → your service → Environment → **Add from .env**, paste its content, then replace the `DATABASE_URL` and `GITHUB_TOKEN` placeholders with your real values (or add those two by hand).

## What was tested (and what was not)

Tested locally in this workspace:

- 22 automated tests pass (`cd server && npm test`): GIF header checks (GIF87a, GIF89a, fake, short, empty), extension check, file name cleaning (UTF-8, folders, control characters), base64 streaming length and content match for many sizes, chunk sizes, the GitHub call sequence (blob → tree → commit → ref) with a fake fetch that checks the streamed body and `Content-Length`, retry on `422`, clear `404` error, mock storage, rate limiter, CORS rules, and end-to-end API tests: upload, reject non-GIF / wrong extension / empty / missing file, `413` over the size limit, `429` rate limit, newest-first paging, get by id, view counter, embed escaping, no temp files left behind.
- Real server process in mock mode with curl: upload, served GIF bytes match, gallery, view, 404, 101 MB rejected with `413`, 60 MB accepted (server memory stayed around 90–100 MB), temp folder empty after every request.
- Browser flow in the preview panel against the mock API: pick file, Upload, result panel with direct link / embed / page link, Copy button, gallery with lazy-loaded images that render, Random GIF button, `/g/<id>` page (name, size, dimensions, date, views, image), unknown id error, wrong file type error.
- The preview server serves `/g/<id>` through `404.html`, the same fallback GitHub Pages uses, so the page link path was checked.

Not tested for real (no credentials were used, no accounts or repos were created):

- Real Neon Postgres (the SQL and `pg` queries were not run against Neon; the table auto-create uses the same file as `sql/schema.sql`).
- Real GitHub API: token auth, the storage repo, branch updates, and the public raw/jsDelivr URL.
- Real Render free instance: cold start time, 15-minute sleep, and a real 100 MB upload end to end.
- GitHub Pages hosting itself (custom 404 behaviour was only simulated).

## What Smoothefic still needs to do

1. **Neon:** create a free project and database. Copy the connection string (it contains the password). In the Neon SQL editor, run `sql/schema.sql` (or let the server create the table on first start).
2. **GitHub storage repo:** in the `smoothefic` organization (https://github.com/smoothefic), create the public repo `gif-storage` with a `main` branch. Put a small `README.md` in it and commit it once so the branch has a first commit. Do not put site code there. Keep it under ~1 GB.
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
