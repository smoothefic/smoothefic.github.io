// GitHub storage.
// Real mode: streams each GIF into the storage repo with the Git Data API:
//   create blob (streamed base64 JSON) -> create tree -> create commit -> update ref.
// The Contents API is limited to ~1 MB per file; the Git blob API accepts up to 100 MB.
// Mock mode: copies the file to a local folder served from /mock-gifs.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { blobJsonLength } from './gif.js';

const API_VERSION = '2022-11-28';
const RAW_CHUNK = 3 * 21845; // 65535 bytes (a multiple of 3, so base64 chunks line up)

export class GitHubError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

/**
 * Build a readable stream for the JSON body {"content":"<base64>","encoding":"base64"}.
 * Memory use stays at about one 64 KB chunk plus its base64 copy.
 */
export function createBlobBodyStream(filePath) {
  async function* generate() {
    yield Buffer.from('{"content":"', 'ascii');
    const handle = await fsp.open(filePath, 'r');
    try {
      const chunk = Buffer.alloc(RAW_CHUNK);
      let carry = Buffer.alloc(0);
      for (;;) {
        const { bytesRead } = await handle.read(chunk, 0, RAW_CHUNK, null);
        if (bytesRead === 0) break;
        const part = chunk.subarray(0, bytesRead);
        const data = carry.length ? Buffer.concat([carry, part]) : part;
        const usable = data.length - (data.length % 3);
        if (usable > 0) {
          yield Buffer.from(data.subarray(0, usable).toString('base64'), 'ascii');
        }
        carry = usable === data.length ? Buffer.alloc(0) : Buffer.from(data.subarray(usable));
      }
      if (carry.length > 0) {
        yield Buffer.from(carry.toString('base64'), 'ascii');
      }
    } finally {
      await handle.close();
    }
    yield Buffer.from('","encoding":"base64"}', 'ascii');
  }
  return Readable.from(generate());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status) {
  return status === 0 || status >= 500 || status === 429;
}

function describeGitHubError(status, detail) {
  let hint = '';
  if (status === 401) hint = ' The GitHub token is missing or invalid.';
  else if (status === 403) hint = ' The GitHub token has no write access to the storage repo, or a limit is reached.';
  else if (status === 404) hint = ' Check GITHUB_OWNER, GITHUB_REPO and GITHUB_BRANCH.';
  else if (status === 422) hint = ' GitHub rejected the file or the ref update.';
  return `GitHub API request failed (HTTP ${status}).${hint} ${detail || ''}`.trim();
}

export class GitHubStorage {
  constructor(config) {
    this.owner = config.githubOwner;
    this.repo = config.githubRepo;
    this.branch = config.githubBranch;
    this.token = config.githubToken;
    this.prefix = config.gifPathPrefix;
    this.baseUrl = config.publicGifBaseUrl;
    this._queue = Promise.resolve();
  }

  publicUrlFor(id) {
    return `${this.baseUrl}/${this.prefix}/${id}.gif`;
  }

  repoPathFor(id) {
    return `${this.prefix}/${id}.gif`;
  }

  async _request(method, urlPath, { body, headers = {}, retries = 2 } = {}) {
    const url = `https://api.github.com${urlPath}`;
    let lastError = new GitHubError('GitHub API request failed (HTTP 0).', 0);
    for (let attempt = 0; attempt <= retries; attempt++) {
      let res;
      try {
        res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': API_VERSION,
            'User-Agent': 'smoothefic-server',
            ...headers,
          },
          body,
          duplex: body && typeof body !== 'string' ? 'half' : undefined,
        });
      } catch (err) {
        // Network error (DNS, reset, timeout).
        lastError = new GitHubError(`Could not reach GitHub: ${err.message}`, 0);
        if (attempt < retries) {
          await sleep(400 * (attempt + 1));
          continue;
        }
        throw lastError;
      }

      if (res.ok) {
        return res.status === 204 ? null : res.json();
      }

      const text = await res.text().catch(() => '');
      let detail = text;
      try {
        const parsed = JSON.parse(text);
        detail = parsed.message || text;
      } catch {
        // keep raw text
      }
      lastError = new GitHubError(describeGitHubError(res.status, detail), res.status);
      if (isRetryableStatus(res.status) && attempt < retries) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      throw lastError;
    }
    throw lastError;
  }

  // Stream the base64 body to the Git blob API. The body is one-shot, so each retry
  // opens a fresh stream from the temp file.
  async _createBlob(filePath, size) {
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': String(blobJsonLength(size)),
    };
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this._request('POST', `/repos/${this.owner}/${this.repo}/git/blobs`, {
          body: Readable.toWeb(createBlobBodyStream(filePath)),
          headers,
          retries: 0,
        });
      } catch (err) {
        lastError = err;
        // A network error has status 0. 5xx and 429 can be retried. Other 4xx are final.
        if (!isRetryableStatus(err.status) || attempt === 2) throw err;
        await sleep(500 * (attempt + 1));
      }
    }
    throw lastError;
  }

  // One upload at a time in this process, so branch updates do not race each other.
  _serialize(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.catch(() => {});
    return run;
  }

  async putGif({ id, filePath, size }) {
    return this._serialize(async () => {
      const repoPath = this.repoPathFor(id);
      const blob = await this._createBlob(filePath, size);
      if (!blob || !blob.sha) throw new GitHubError('GitHub did not return a blob SHA.', 0);

      const base = `/repos/${this.owner}/${this.repo}`;
      const branch = encodeURIComponent(this.branch);
      let lastConflict = null;

      for (let attempt = 0; attempt < 4; attempt++) {
        const ref = await this._request('GET', `${base}/git/ref/heads/${branch}`);
        const parentSha = ref.object.sha;
        const parent = await this._request('GET', `${base}/git/commits/${parentSha}`);
        const tree = await this._request('POST', `${base}/git/trees`, {
          body: JSON.stringify({
            base_tree: parent.tree.sha,
            tree: [{ path: repoPath, mode: '100644', type: 'blob', sha: blob.sha }],
          }),
          headers: { 'Content-Type': 'application/json' },
        });
        const commit = await this._request('POST', `${base}/git/commits`, {
          body: JSON.stringify({
            message: `Add ${repoPath}`,
            tree: tree.sha,
            parents: [parentSha],
          }),
          headers: { 'Content-Type': 'application/json' },
        });
        try {
          await this._request('PATCH', `${base}/git/refs/heads/${branch}`, {
            body: JSON.stringify({ sha: commit.sha, force: false }),
            headers: { 'Content-Type': 'application/json' },
            retries: 0,
          });
          return { path: repoPath, publicUrl: this.publicUrlFor(id), sha: blob.sha };
        } catch (err) {
          // 422 = the branch moved while we worked (another commit). Retry from a fresh ref.
          if (err.status === 422 || err.status === 409) {
            lastConflict = err;
            await sleep(300 * (attempt + 1));
            continue;
          }
          throw err;
        }
      }
      throw lastConflict || new GitHubError('Could not update the branch: too many concurrent commits.', 422);
    });
  }
}

export class MockGitHubStorage {
  constructor(config) {
    this.dir = config.mockStorageDir;
    this.prefix = config.gifPathPrefix;
    this.baseUrl = config.publicGifBaseUrl;
  }

  publicUrlFor(id) {
    return `${this.baseUrl}/${this.prefix}/${id}.gif`;
  }

  async putGif({ id, filePath }) {
    const dir = path.join(this.dir, this.prefix);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.copyFile(filePath, path.join(dir, `${id}.gif`));
    return { path: `${this.prefix}/${id}.gif`, publicUrl: this.publicUrlFor(id), sha: 'mock' };
  }
}

export function createGitHubStorage(config) {
  return config.mockMode ? new MockGitHubStorage(config) : new GitHubStorage(config);
}
