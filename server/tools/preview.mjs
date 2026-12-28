// Local preview helper for testing the static site against a local API.
// It serves the site files from the project root, sends /api/* and /mock-gifs/*
// to the API server (default http://127.0.0.1:8080), uses same-origin API calls,
// and serves 404.html for /g/<id> the same way GitHub Pages does.
//
// Usage: start the API in mock mode first (MOCK_MODE=1 npm start), then:
//   npm run preview            (port 3000, API on 8080)
//   PREVIEW_PORT=3000 API_PORT=8080 npm run preview
// Open http://localhost:3000 in a browser.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = Number(process.env.PREVIEW_PORT) || 3000;
const API = { host: '127.0.0.1', port: Number(process.env.API_PORT) || 8080 };

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function proxy(req, res) {
  const p = http.request({ ...API, path: req.url, method: req.method, headers: req.headers }, (up) => {
    res.writeHead(up.statusCode || 502, up.headers);
    up.pipe(res);
  });
  p.on('error', () => {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'UPLOAD_FAILED', message: `API server not running on ${API.host}:${API.port}. Start it with MOCK_MODE=1 npm start.` } }));
  });
  req.pipe(p);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/mock-gifs/')) return proxy(req, res);

  // Same-origin API calls for the preview, so it works on any preview host.
  if (url.pathname === '/config.js') {
    res.writeHead(200, { 'Content-Type': TYPES['.js'], 'Cache-Control': 'no-store' });
    return res.end('window.GIFHOST_CONFIG = { API_BASE_URL: "", SITE_BASE_URL: "", MAX_UPLOAD_MB: 100, MAX_VIDEO_SECONDS: 30 };\n');
  }

  let rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  if (/^g\/[^/]+\/?$/.test(rel)) rel = '404.html';
  const file = path.resolve(ROOT, rel);
  if (!file.startsWith(ROOT + path.sep) && file !== ROOT) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('not found');
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[preview] site on http://localhost:${PORT} (API proxy -> http://${API.host}:${API.port})`);
});
