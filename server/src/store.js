// GIF metadata store: Neon Postgres in real mode, in-memory array in mock mode.

import pg from 'pg';

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS gifs (
  id           TEXT PRIMARY KEY,
  filename     TEXT NOT NULL,
  size_bytes   BIGINT NOT NULL,
  width        INTEGER,
  height       INTEGER,
  github_path  TEXT NOT NULL,
  public_url   TEXT NOT NULL,
  views        BIGINT NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gifs_created_at_idx ON gifs (created_at DESC);
`;

function mapRow(row) {
  return {
    id: row.id,
    filename: row.filename,
    size: Number(row.size_bytes),
    width: row.width,
    height: row.height,
    githubPath: row.github_path,
    publicUrl: row.public_url,
    views: Number(row.views),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
  };
}

export class PgStore {
  constructor(config) {
    this.pool = new pg.Pool({
      connectionString: config.databaseUrl,
      ssl: /sslmode=disable/.test(config.databaseUrl) ? false : { rejectUnauthorized: false },
      max: 3,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000,
    });
    this.pool.on('error', (err) => {
      console.error('[db] idle client error:', err.message);
    });
  }

  async init() {
    await this.pool.query(CREATE_TABLE_SQL);
  }

  async insertGif(gif) {
    const { rows } = await this.pool.query(
      `INSERT INTO gifs (id, filename, size_bytes, width, height, github_path, public_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [gif.id, gif.filename, gif.size, gif.width, gif.height, gif.githubPath, gif.publicUrl],
    );
    return mapRow(rows[0]);
  }

  async listGifs({ limit, offset }) {
    const { rows } = await this.pool.query(
      'SELECT * FROM gifs ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2',
      [limit, offset],
    );
    return rows.map(mapRow);
  }

  async getGif(id) {
    const { rows } = await this.pool.query('SELECT * FROM gifs WHERE id = $1', [id]);
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async incrementViews(id) {
    const { rows } = await this.pool.query('UPDATE gifs SET views = views + 1 WHERE id = $1 RETURNING *', [id]);
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async close() {
    await this.pool.end();
  }
}

export class MemoryStore {
  constructor() {
    this.rows = [];
    this.clock = 0;
  }

  async init() {}

  async insertGif(gif) {
    if (this.rows.some((r) => r.id === gif.id)) {
      const err = new Error('duplicate id');
      err.code = '23505';
      throw err;
    }
    this.clock += 1;
    const row = {
      id: gif.id,
      filename: gif.filename,
      size: gif.size,
      width: gif.width,
      height: gif.height,
      githubPath: gif.githubPath,
      publicUrl: gif.publicUrl,
      views: 0,
      createdAt: new Date(Date.now() + this.clock).toISOString(),
    };
    this.rows.push(row);
    return { ...row };
  }

  async listGifs({ limit, offset }) {
    return this.rows
      .slice()
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1))
      .slice(offset, offset + limit)
      .map((r) => ({ ...r }));
  }

  async getGif(id) {
    const row = this.rows.find((r) => r.id === id);
    return row ? { ...row } : null;
  }

  async incrementViews(id) {
    const row = this.rows.find((r) => r.id === id);
    if (!row) return null;
    row.views += 1;
    return { ...row };
  }

  async close() {}
}

export function createStore(config) {
  return config.mockMode ? new MemoryStore() : new PgStore(config);
}
