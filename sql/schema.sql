-- GIF host database schema (Neon Postgres).
-- Run this once in the Neon SQL editor, or let the server create it on start.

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
