# Architecture — Krikbuzz Live

## 1. One process, by design

```
                         ┌───────────────────────────────────────────┐
                         │               Node process                 │
   Browser (SPA/PWA) ──▶ │  Express ── /api/*  REST                    │
        │   HTTP         │          └─ static  public/ (SPA, PWA)      │
        │                │                                            │
        │   WebSocket ──▶│  Hub (ws)  rooms: matchId -> Set<socket>   │
        │   /ws?since=   │     ▲ broadcast()                          │
        │                │     │                                      │
        │                │  Simulator  ── every ~2s: make a ball ──┐  │
        │                │     │                                   │  │
        │                │  node:sqlite  users / balls / preds / chat │
        │                │     │                                   │  │
        │                │  AI adapter (Groq/Gemini/OpenRouter | fallback)
                         └───────────────────────────────────────────┘
```

A persistent WebSocket hub and a forever-looping simulator both need a long-lived process, which
rules out stateless serverless. Everything therefore lives in one Node service; the client is
static files served by the same Express app. This keeps the live link trivial to operate and keeps
all state in one place.

## 2. Data model (`src/db.js`)

- **users** — `id, email (unique), password (bcrypt), name, role('fan'|'admin')`.
- **matches** — `id, name, team_a, team_b, status, session`. `session` is bumped each time the
  demo match loops, so a fresh match reuses id `demo` without resetting sequence numbers.
- **balls** — the event log. `seq` is a **per-match, strictly increasing integer** (the contract
  key behind `?since=` and the WebSocket). Each row stores the delivery (`legal`, `bat_runs`,
  `total_runs`, `extras`, `is_wicket`, …) **and the cumulative innings score after that ball**
  (`cum_runs/cum_wickets/cum_legal`). Storing the cumulative score makes every ball message — live
  or replayed — self-contained and correct to the ball.
- **predictions** — `UNIQUE(match_id, session, user_id, innings, over)` enforces *one prediction
  per fan per over*. `points` is `NULL` until the over is scored.
- **chat** — per-match messages.

`node:sqlite` is used synchronously. Because Node is single-threaded, a synchronous read/write
never interleaves with another — which is what makes reconnect-replay race-free (below).

## 3. Realtime: fan-out + reconnect replay (M3)

**Fan-out.** The simulator makes a ball, persists it, then calls `broadcast(matchId, msg)`, which
writes the JSON to every open socket in that match's room. With fewer than a second of work this is
well under the 1s budget; the test is 50 clients receiving every ball within 1s.

**Reconnect replay** (`src/hub.js`):

1. The client always remembers the highest `seq` it has applied.
2. On (re)connect it opens `/ws?matchId=demo&since=<lastSeq>`.
3. The server:
   a. sends a one-off `snapshot` (current scoreboard) so a brand-new client is instantly correct;
   b. **synchronously** reads `balls WHERE seq > since ORDER BY seq` and writes them in order;
   c. adds the socket to the live room and sends `ready`.
4. TCP preserves per-socket write order, so replayed balls always precede live balls.

Why there is no race: steps (b) and (c) run to completion inside one synchronous event-loop tick.
The simulator — the only writer — runs on the same thread via timers, so it cannot insert a ball
between the read and the room-join. No gaps, no duplicates, no reordering. The client also drops any
`seq <= lastSeq` as a belt-and-braces de-dupe across overlapping reconnects.

A fresh client avoids replaying the whole history by seeding its feed from
`GET /balls?since=latestSeq-40` and then connecting with `since=latestSeq` (live only).

## 4. The simulator (M2)

A single `setTimeout` chain drives a state machine per match:

```
startInnings → openOver (prediction window opens) ─wait PREDICTION_WINDOW_MS─▶
  lockAndBowl (window closes) → bowlBall ×6 (every BALL_INTERVAL_MS) → scoreOver →
    openOver … → finishInnings → (innings 2 | finishMatch) → loop with a new session
```

- A ball every `BALL_INTERVAL_MS` (default 2000ms < the 3s requirement). The short prediction
  window between overs is the only pause and is kept under 3s.
- Legal-ball bookkeeping: wides/no-balls don't advance the over; wickets and the 10-wicket / 20-over
  limits end an innings; strike rotates on odd runs and at over end.
- The scoreboard is always computed from legal balls only; run rate = runs / (legalBalls / 6).

Admin `POST /simulate {action:"restart"}` stops the timers and starts a fresh session — the only
privileged write path, guarded by `requireRole('admin')`.

## 5. Predictions & scoring (M4)

- `state.openPrediction = {innings, over}` marks the single over currently accepting predictions.
  When the over's first ball is bowled it becomes `null`, so `POST /predictions` for that over
  returns **423 Locked** — that *is* the "locked when the over starts" rule. A duplicate returns
  **409** via the UNIQUE constraint.
- When an over ends, `scoreOver` sums that over's `total_runs`, maps to a bucket, and awards
  **10** for the exact bucket / **3** for an adjacent one to every still-unscored prediction
  (idempotent: only `points IS NULL` rows are touched). The leaderboard is then broadcast.

## 6. AI, grounded (M6, G2)

- **Commentary never blocks the feed.** Each ball gets an instant deterministic line
  (`fallbackCommentary`) and is broadcast immediately. If a key is configured, `llmCommentary`
  runs *after* the broadcast and, when it resolves, emits a `commentary` patch the client swaps in.
  An 8s timeout and try/catch mean a slow or failing LLM can never stall cricket.
- **Ask-the-match can't invent numbers.** `src/stats.js` computes every figure (score, wickets,
  overs, run rate, top scorer, top bowler, fours/sixes, target) straight from stored balls. Those
  facts are the only input to the model, with a system prompt forbidding any number not in `FACTS`
  and mandating a fixed refusal otherwise. With no key, answers come directly from the facts via
  rule-based intent matching. Either way the model only ever phrases numbers we computed.
- **Moderation** short-circuits on an obvious wordlist, then (if a key exists) asks the model for a
  BLOCK/OK verdict; blocked messages return **422**. If the moderator errors, legitimate chat is not
  blocked.
- **Innings summary (G2)** produces 3 grounded highlights at each innings end, broadcast as a
  `summary` message.

## 7. Scaling — what breaks first, and the path past it

**First bottleneck at ~100k fans:** the single process fanning out every ball. One thread has to
serialise the message and `send()` to 100k sockets every ~2s, and one box has a hard socket/CPU/RAM
ceiling. The simulator and SQLite are fine at this point; the write path is tiny.

**Horizontal plan (G1 hook points):**

1. Run **N hub instances** behind a WebSocket-aware load balancer; fans shard across them.
2. Replace the in-process `broadcast()` with **Redis pub/sub**: the simulator (one leader)
   `PUBLISH match:demo <ball>`; every instance subscribes and fans out only to *its* local sockets.
   `src/hub.js` is the single swap point — `broadcast` becomes "publish to Redis", and a subscriber
   calls the existing local fan-out.
3. Move **SQLite → Postgres** so all instances share balls/predictions/users, and serve
   `?since=` replay from there.
4. Keep exactly **one simulator leader** (Redis lock / single worker) so `seq` stays monotonic.
5. Later: offload `?since=` replay and snapshots to a Redis cache / CDN, and batch ball writes.

Ordering still holds because `seq` is assigned by the single simulator leader and Redis preserves
per-channel order; clients keep de-duping on `seq`.

## 8. Security notes

- Passwords bcrypt-hashed; JWTs signed with `JWT_SECRET` (set a long random value in prod).
- Roles are re-read from the DB on every authenticated request (`requireAuth` loads the live row),
  so a forged/stale role claim in a token can't escalate privileges.
- JSON body size capped; chat length capped; permissive CORS is intentional for the eval harness.
- `node:sqlite` statements are always parameterised (no string-built SQL).
