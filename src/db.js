// SQLite persistence layer (synchronous — Node's built-in node:sqlite).
// Synchronous reads/writes are a feature here: because Node is single-threaded
// and these calls never yield, the WebSocket reconnect-replay (read missed
// balls, then register for live) is race-free — no ball can be inserted between
// the read and the registration within the same event-loop tick.
//
// node:sqlite is a core module (no native compilation needed). It currently
// requires the --experimental-sqlite flag, which our npm scripts pass.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

if (config.dbPath !== ':memory:') {
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
}

export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL;'); // better concurrency for reads during writes
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  email       TEXT UNIQUE NOT NULL,
  password    TEXT NOT NULL,              -- bcrypt hash
  name        TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'fan', -- 'fan' | 'admin'
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS matches (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  team_a      TEXT NOT NULL,
  team_b      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'live',
  session     INTEGER NOT NULL DEFAULT 1, -- bumped each time the demo match loops
  created_at  INTEGER NOT NULL
);

-- Every delivery. seq is a per-match, strictly increasing integer (the contract
-- key used by ?since= and the WebSocket). It never resets, even when the demo
-- match loops, so replay semantics stay simple.
CREATE TABLE IF NOT EXISTS balls (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id      TEXT NOT NULL REFERENCES matches(id),
  seq           INTEGER NOT NULL,
  session       INTEGER NOT NULL,
  innings       INTEGER NOT NULL,
  over          INTEGER NOT NULL,          -- 1-based over this ball belongs to
  ball_in_over  INTEGER NOT NULL,          -- legal ball number within the over (0 for extras)
  legal         INTEGER NOT NULL,          -- 1 if a legal delivery (counts toward the over)
  batter        TEXT NOT NULL,
  bowler        TEXT NOT NULL,
  total_runs    INTEGER NOT NULL,          -- runs added to team score (incl. extras)
  bat_runs      INTEGER NOT NULL,          -- runs credited to the batter (off the bat)
  extras        INTEGER NOT NULL DEFAULT 0,
  extras_type   TEXT,                      -- 'wide' | 'noball' | null
  is_wicket     INTEGER NOT NULL DEFAULT 0,
  wicket_type   TEXT,
  commentary    TEXT NOT NULL DEFAULT '',
  -- cumulative innings score AFTER this ball, so every ball message (live or
  -- replayed) is self-contained and a reconnecting client is correct to the ball.
  cum_runs      INTEGER NOT NULL DEFAULT 0,
  cum_wickets   INTEGER NOT NULL DEFAULT 0,
  cum_legal     INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  UNIQUE(match_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls(match_id, seq);
CREATE INDEX IF NOT EXISTS idx_balls_over ON balls(match_id, session, innings, over);

CREATE TABLE IF NOT EXISTS predictions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id    TEXT NOT NULL REFERENCES matches(id),
  session     INTEGER NOT NULL,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  innings     INTEGER NOT NULL,
  over        INTEGER NOT NULL,
  bucket      INTEGER NOT NULL,            -- 0 => '0-5', 1 => '6-10', 2 => '11+'
  points      INTEGER,                     -- null until the over is scored
  created_at  INTEGER NOT NULL,
  -- one prediction per fan per over (per match session)
  UNIQUE(match_id, session, user_id, innings, over)
);

CREATE TABLE IF NOT EXISTS chat (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id    TEXT NOT NULL REFERENCES matches(id),
  user_id     INTEGER NOT NULL REFERENCES users(id),
  name        TEXT NOT NULL,
  text        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_match ON chat(match_id, id);
`);

export const now = () => Date.now();
