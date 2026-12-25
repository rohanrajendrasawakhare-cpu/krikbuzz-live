// Contract / integration tests. Boots the Express app in-process against an
// in-memory DB with the simulator disabled, so everything is deterministic.
// Run with: npm test   (adds --experimental-sqlite).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// Configure BEFORE importing any module that reads config.
process.env.DB_PATH = ':memory:';
process.env.DISABLE_SIM = '1';
process.env.JWT_SECRET = 'test-secret';
process.env.LLM_PROVIDER = 'none';
process.env.ADMIN_EMAIL = 'admin@test.com';
process.env.ADMIN_PASSWORD = 'admin12345';
process.env.ADMIN_NAME = 'Tester Admin';

const { createApp } = await import('../server.js');
const { ensureAdmin } = await import('../src/auth.js');
const { db, now } = await import('../src/db.js');
const { insertBall } = await import('../src/repo.js');

let server, base;

before(async () => {
  ensureAdmin();
  // Seed a match + 3 balls so /balls has data.
  db.prepare(`INSERT INTO matches (id,name,team_a,team_b,status,session,created_at) VALUES ('demo','A vs B','A','B','live',1,?)`).run(now());
  for (let seq = 1; seq <= 3; seq++) {
    insertBall.run({
      match_id: 'demo', seq, session: 1, innings: 1, over: 1, ball_in_over: seq, legal: 1,
      batter: 'X', bowler: 'Y', total_runs: seq, bat_runs: seq, extras: 0, extras_type: null,
      is_wicket: 0, wicket_type: null, commentary: `ball ${seq}`,
      cum_runs: seq * (seq + 1) / 2, cum_wickets: 0, cum_legal: seq, created_at: now(),
    });
  }
  server = http.createServer(createApp());
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
});

after(() => server?.close());

const call = (p, { method = 'GET', body, token } = {}) =>
  fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

test('GET /api/health -> { status: "ok" }', async () => {
  const res = await call('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });
});

test('signup returns token + user; duplicate 409; weak password 400', async () => {
  const r1 = await call('/api/auth/signup', { method: 'POST', body: { email: 'fan@test.com', password: 'secret123', name: 'Fan' } });
  assert.equal(r1.status, 201);
  const j1 = await r1.json();
  assert.ok(j1.token && j1.user.email === 'fan@test.com' && j1.user.role === 'fan');

  const r2 = await call('/api/auth/signup', { method: 'POST', body: { email: 'fan@test.com', password: 'secret123', name: 'Fan' } });
  assert.equal(r2.status, 409);

  const r3 = await call('/api/auth/signup', { method: 'POST', body: { email: 'weak@test.com', password: '123', name: 'W' } });
  assert.equal(r3.status, 400);
});

test('login works and rejects bad credentials', async () => {
  const ok = await call('/api/auth/login', { method: 'POST', body: { email: 'fan@test.com', password: 'secret123' } });
  assert.equal(ok.status, 200);
  const bad = await call('/api/auth/login', { method: 'POST', body: { email: 'fan@test.com', password: 'nope' } });
  assert.equal(bad.status, 401);
});

test('GET /api/matches/:id/balls?since filters by seq and returns {balls}', async () => {
  const all = await (await call('/api/matches/demo/balls?since=0')).json();
  assert.equal(all.balls.length, 3);
  assert.equal(all.balls[0].seq, 1);
  assert.equal(all.balls[0].type, 'ball');

  const since2 = await (await call('/api/matches/demo/balls?since=2')).json();
  assert.equal(since2.balls.length, 1);
  assert.equal(since2.balls[0].seq, 3);
  // cumulative score is embedded and correct (1+2+3 = 6 after 3 balls)
  assert.equal(since2.balls[0].score.runs, 6);
});

test('roles enforced: fan gets 403 on admin-only simulate, admin does not', async () => {
  const fan = await (await call('/api/auth/login', { method: 'POST', body: { email: 'fan@test.com', password: 'secret123' } })).json();
  const resFan = await call('/api/matches/demo/simulate', { method: 'POST', token: fan.token, body: { action: 'status' } });
  assert.equal(resFan.status, 403);

  const admin = await (await call('/api/auth/login', { method: 'POST', body: { email: 'admin@test.com', password: 'admin12345' } })).json();
  assert.equal(admin.user.role, 'admin');
  const resAdmin = await call('/api/matches/demo/simulate', { method: 'POST', token: admin.token, body: { action: 'status' } });
  assert.notEqual(resAdmin.status, 403); // role passed (200/404 depending on live state)

  // missing token -> 401
  const resAnon = await call('/api/matches/demo/simulate', { method: 'POST', body: { action: 'status' } });
  assert.equal(resAnon.status, 401);
});

test('chat: clean passes, abuse is blocked with 422, rate limit 429', async () => {
  const u = await (await call('/api/auth/signup', { method: 'POST', body: { email: 'chat@test.com', password: 'secret123', name: 'Chatty' } })).json();
  const token = u.token;

  const ok = await call('/api/matches/demo/chat', { method: 'POST', token, body: { text: 'great shot!' } });
  assert.equal(ok.status, 201);

  const abusive = await call('/api/matches/demo/chat', { method: 'POST', token, body: { text: 'you are a bitch' } });
  assert.equal(abusive.status, 422);

  // already sent 1 clean (abusive was blocked before the limiter? no — limiter runs first).
  // Send until we exceed 5 per 10s. We've consumed 2 slots (ok + abusive). 3 more clean = 5 total, 6th = 429.
  let got429 = false;
  for (let i = 0; i < 6; i++) {
    const r = await call('/api/matches/demo/chat', { method: 'POST', token, body: { text: `msg ${i}` } });
    if (r.status === 429) { got429 = true; break; }
  }
  assert.ok(got429, 'expected a 429 after 5 messages in 10s');
});

test('ask refuses questions the data cannot answer', async () => {
  const u = await (await call('/api/auth/signup', { method: 'POST', body: { email: 'ask@test.com', password: 'secret123', name: 'Asker' } })).json();
  const res = await call('/api/matches/demo/ask', { method: 'POST', token: u.token, body: { question: 'what is the capital of France?' } });
  assert.equal(res.status, 200);
  const { answer } = await res.json();
  assert.match(answer, /don't have/i);
});
