# 🏏 Krikbuzz Live

A real-time cricket match centre with AI. One Node process serves the REST API, a
WebSocket hub that fans every ball out to every connected fan in under a second, an
always-live ball simulator, and a mobile-first web client with a live scoreboard,
ball-by-ball feed, over predictions, a leaderboard, fan chat and grounded "Ask the
match" Q&A.

> **Live demo:** https://krikbuzz-live-nm52.onrender.com
> **Demo admin:** `admin@krikbuzz.live` / `admin12345`

---

## Features (mapped to the brief)

| # | Requirement | Where |
|---|-------------|-------|
| M1 | Auth + `fan`/`admin` roles enforced server-side (JWT + bcrypt) | [`src/auth.js`](src/auth.js) |
| M2 | Every delivery stored with a sequence number; scoreboard correct to the ball (legal balls only, run rate) | [`src/simulator.js`](src/simulator.js), [`src/scoring.js`](src/scoring.js) |
| M3 | WebSocket fan-out < 1s; reconnect sends last `seq` and replays missed balls in order before live | [`src/hub.js`](src/hub.js) |
| M4 | Pre-over predictions, locked on over start, one per fan per over, scored 10/3, live leaderboard | [`src/routes.js`](src/routes.js), [`src/simulator.js`](src/simulator.js) |
| M5 | Realtime chat, 5 msg / 10 s rate limit, AI moderation → HTTP 422 | [`src/routes.js`](src/routes.js), [`src/ai.js`](src/ai.js) |
| M6 | One AI commentary line per ball (never blocks the feed) + grounded Ask-the-match that never invents numbers | [`src/ai.js`](src/ai.js), [`src/stats.js`](src/stats.js) |
| M7 | Responsive mobile UI with loading / empty / error states, keyboard + screen-reader basics | [`public/`](public/) |
| G1 | Redis pub/sub fan-out across instances | documented in [ARCHITECTURE.md](ARCHITECTURE.md) (design + hook points) |
| G2 | AI innings summary with 3 highlights | [`src/ai.js`](src/ai.js) `inningsSummary` |
| Bonus | PWA (installable, offline scorecard) + wicket notifications | [`public/sw.js`](public/sw.js), [`public/app.js`](public/app.js) |

## The required contract

```
GET  /api/health                         -> { "status": "ok" }
POST /api/auth/signup  {email,password,name} -> { token, user }
POST /api/auth/login   {email,password}      -> { token, user }     # Bearer auth
GET  /api/matches
GET  /api/matches/:id/balls?since=<seq>  -> { "balls": [...] }       # every ball after seq
WS   /ws?matchId=<id>&since=<seq>        -> JSON msgs, each ball { "type":"ball", "seq":<int> }
POST /api/matches/:id/predictions {innings,over,bucket}   # bucket: "0-5" | "6-10" | "11+"
GET  /api/matches/:id/leaderboard
POST /api/matches/:id/chat {text}
POST /api/matches/:id/ask  {question}    -> { "answer": "..." }
POST /api/matches/:id/simulate           # admin only
```

Extra (used by the client, not required): `GET /api/matches/:id`, `GET /api/matches/:id/chat?since=`.

## Tech stack

- **Node.js + Express** — REST API and static client, one long-running process.
- **`ws`** — native WebSocket hub (fan-out + reconnect replay).
- **`node:sqlite`** — built-in SQLite (no native build step), persists users, balls, predictions, chat.
- **bcryptjs + jsonwebtoken** — auth.
- **Vanilla ES-module client** — no build step, mobile-first, PWA.
- **LLM (optional)** — Groq / Gemini / OpenRouter, with a deterministic fallback so the app runs with **no key**.

## Run locally

Requires Node 20–22 (uses `node:sqlite`, enabled with `--experimental-sqlite` — the npm scripts add the flag).

```bash
npm install
cp .env.example .env     # optional; sensible defaults are built in
npm start                # http://localhost:3000
```

Open http://localhost:3000. The `demo` match is already live, a ball every ~2s.

### Enable the real LLM (optional)

Set in `.env`:

```
LLM_PROVIDER=groq
GROQ_API_KEY=your_key_here
```

Without a key the app still produces per-ball commentary (rule-based), answers Ask-the-match
from computed stats, and moderates chat with a wordlist.

## Tests

```bash
npm test
```

- `test/scoring.test.js` — pure unit tests (buckets, points, overs, run rate).
- `test/contract.test.js` — boots the app in-memory and checks health, auth, roles,
  `?since` replay, chat rate-limit/moderation (422/429) and Ask-the-match refusal.

## Deploy

Deploy as a **single web service** (Render / Railway / Fly.io — any host that keeps a process
alive; **not** pure serverless, which can't hold the socket or the simulator). A `render.yaml` is
included.

1. Push to a public GitHub repo (created after 21 Dec).
2. New Web Service → build `npm install` → start `npm start`.
3. Set env: `JWT_SECRET` (long random), optionally `LLM_PROVIDER` + key.
4. Health check path: `/api/health`.

Persistence uses a SQLite file at `DB_PATH` (default `./data/krikbuzz.db`); mount a disk there
if you want it to survive restarts (the live demo loops forever regardless).

## Walkthrough answers (short)

- **How a reconnecting fan gets missed balls:** the client stores the last applied `seq`; on
  reconnect it opens `/ws?...&since=<seq>`. The server sends a snapshot, then synchronously reads
  every ball with `seq > since` and writes them in order, then joins the live set. `node:sqlite`
  reads are synchronous and the simulator runs on the same single thread, so no ball slips in
  between the read and the join — no gaps, no dupes, no reordering. See [ARCHITECTURE.md](ARCHITECTURE.md).
- **How we stop the AI inventing stats:** every number is computed in [`src/stats.js`](src/stats.js)
  from stored balls and passed to the model as `FACTS`, with a hard instruction to use only those
  values and to reply with a fixed refusal otherwise. With no key, answers are produced directly
  from those facts. The model phrases; it never counts.
- **What breaks first at 100,000 fans:** the single-process WebSocket fan-out (one thread
  serialising and writing to 100k sockets). The fix is horizontal: multiple hub instances behind a
  load balancer sharing balls over **Redis pub/sub** (G1), move SQLite → Postgres, and let the
  simulator publish to Redis instead of calling `broadcast` in-process. Details in [ARCHITECTURE.md](ARCHITECTURE.md).

## License

MIT
