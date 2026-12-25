// REST API implementing the required contract. Mounted at /api.
import { Router } from 'express';
import { db, now } from './db.js';
import {
  requireAuth, requireRole, createUser, getUserByEmail, verifyPassword,
  signToken, publicUser,
} from './auth.js';
import { getState, snapshot } from './matchstate.js';
import { ballsSince, toBallMessage, getLeaderboard } from './repo.js';
import { parseBucket, BUCKET_LABELS } from './scoring.js';
import { matchFacts } from './stats.js';
import { askMatch, moderate } from './ai.js';
import { broadcast } from './hub.js';
import { startSimulator, stopSimulator } from './simulator.js';

export const api = Router();

const isEmail = (s) => typeof s === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);

// --------------------------------------------------------------- health
api.get('/health', (_req, res) => res.json({ status: 'ok' }));

// --------------------------------------------------------------- auth
api.post('/auth/signup', (req, res) => {
  const { email, password, name } = req.body || {};
  if (!isEmail(email)) return res.status(400).json({ error: 'valid email required' });
  if (typeof password !== 'string' || password.length < 6) return res.status(400).json({ error: 'password must be at least 6 characters' });
  if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'name required' });
  if (getUserByEmail(email)) return res.status(409).json({ error: 'email already registered' });

  const user = createUser({ email, password, name, role: 'fan' });
  return res.status(201).json({ token: signToken(user), user: publicUser(user) });
});

api.post('/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  if (!isEmail(email) || typeof password !== 'string') return res.status(400).json({ error: 'email and password required' });
  const user = getUserByEmail(email);
  if (!user || !verifyPassword(password, user.password)) return res.status(401).json({ error: 'invalid credentials' });
  return res.json({ token: signToken(user), user: publicUser(user) });
});

api.get('/auth/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

// --------------------------------------------------------------- matches
const qMatches = db.prepare(`SELECT id, name, team_a, team_b, status, session FROM matches`);

api.get('/matches', (_req, res) => {
  const rows = qMatches.all().map((m) => {
    const snap = snapshot(m.id);
    return {
      id: m.id, name: m.name, teamA: m.team_a, teamB: m.team_b,
      status: snap?.status ?? m.status,
      score: snap?.score ?? null,
      latestSeq: snap?.latestSeq ?? 0,
    };
  });
  res.json({ matches: rows });
});

api.get('/matches/:id', (req, res) => {
  const snap = snapshot(req.params.id);
  if (!snap) return res.status(404).json({ error: 'match not found' });
  res.json(snap);
});

// GET /api/matches/:id/balls?since=<seq> -> every ball after seq
api.get('/matches/:id/balls', (req, res) => {
  const since = Number(req.query.since || 0) || 0;
  const balls = ballsSince(req.params.id, since).map(toBallMessage);
  res.json({ balls });
});

// --------------------------------------------------------------- predictions
const insertPrediction = db.prepare(
  `INSERT INTO predictions (match_id, session, user_id, innings, over, bucket, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?)`
);

api.post('/matches/:id/predictions', requireAuth, (req, res) => {
  const matchId = req.params.id;
  const s = getState(matchId);
  if (!s) return res.status(404).json({ error: 'match not found' });

  const innings = Number(req.body?.innings);
  const over = Number(req.body?.over);
  const bucket = parseBucket(req.body?.bucket);
  if (!Number.isInteger(innings) || !Number.isInteger(over) || bucket === null) {
    return res.status(400).json({ error: 'innings, over and bucket (0-5 | 6-10 | 11+) required' });
  }

  // The window is open ONLY for the single over in state.openPrediction. The
  // moment the over starts, openPrediction becomes null and this 423s — that
  // is exactly the "locked when the over starts" rule.
  const open = s.openPrediction;
  if (!open || open.innings !== innings || open.over !== over) {
    return res.status(423).json({ error: 'predictions for this over are locked or not open' });
  }

  try {
    insertPrediction.run(matchId, s.session, req.user.id, innings, over, bucket, now());
  } catch (e) {
    // UNIQUE(match_id, session, user_id, innings, over) -> one prediction per fan per over
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ error: 'you already predicted this over' });
    throw e;
  }
  return res.status(201).json({ ok: true, innings, over, bucket, bucketLabel: BUCKET_LABELS[bucket] });
});

api.get('/matches/:id/leaderboard', (req, res) => {
  res.json({ leaderboard: getLeaderboard(req.params.id) });
});

// --------------------------------------------------------------- chat
const insertChat = db.prepare(`INSERT INTO chat (match_id, user_id, name, text, created_at) VALUES (?, ?, ?, ?, ?)`);
const qChat = db.prepare(`SELECT id, name, text, created_at FROM chat WHERE match_id = ? AND id > ? ORDER BY id ASC LIMIT 200`);

// In-memory sliding-window rate limiter: 5 messages / 10s per user.
const RATE_MAX = 5, RATE_WINDOW_MS = 10_000;
const chatHits = new Map(); // userId -> number[] timestamps
function rateLimited(userId) {
  const t = now();
  const hits = (chatHits.get(userId) || []).filter((ts) => t - ts < RATE_WINDOW_MS);
  if (hits.length >= RATE_MAX) { chatHits.set(userId, hits); return true; }
  hits.push(t);
  chatHits.set(userId, hits);
  return false;
}

api.get('/matches/:id/chat', (req, res) => {
  const since = Number(req.query.since || 0) || 0;
  res.json({ messages: qChat.all(req.params.id, since) });
});

api.post('/matches/:id/chat', requireAuth, async (req, res) => {
  const text = (req.body?.text ?? '').toString().trim();
  if (!text) return res.status(400).json({ error: 'text required' });
  if (text.length > 280) return res.status(400).json({ error: 'message too long (max 280 chars)' });

  if (rateLimited(req.user.id)) {
    return res.status(429).json({ error: 'slow down — max 5 messages per 10 seconds' });
  }

  const verdict = await moderate(text);
  if (verdict.blocked) return res.status(422).json({ error: `message blocked: ${verdict.reason}` });

  const info = insertChat.run(req.params.id, req.user.id, req.user.name, text, now());
  const message = { id: Number(info.lastInsertRowid), name: req.user.name, text, created_at: now() };
  broadcast(req.params.id, { type: 'chat', ...message });
  return res.status(201).json({ message });
});

// --------------------------------------------------------------- ask the match
api.post('/matches/:id/ask', requireAuth, async (req, res) => {
  const question = (req.body?.question ?? '').toString().trim();
  if (!question) return res.status(400).json({ error: 'question required' });
  const facts = matchFacts(req.params.id);
  const answer = await askMatch(question, facts);
  return res.json({ answer });
});

// --------------------------------------------------------------- admin: simulate
api.post('/matches/:id/simulate', requireAuth, requireRole('admin'), (req, res) => {
  const action = (req.body?.action || 'status').toString();
  if (action === 'restart') {
    stopSimulator();
    const state = startSimulator(req.params.id);
    return res.json({ ok: true, action, session: state.session });
  }
  const snap = snapshot(req.params.id);
  if (!snap) return res.status(404).json({ error: 'match not found' });
  return res.json({ ok: true, action: 'status', state: snap });
});
