// WebSocket hub: fans every ball out to all connected fans of a match, and
// replays missed balls to a reconnecting client before any live ones.
//
// Reconnect replay — why it is correct and ordered:
//  1. A client connects with ?since=<lastSeq>.
//  2. We send a one-off "snapshot" (current scoreboard), then SYNCHRONOUSLY
//     read every ball with seq > since and write them to the socket in seq
//     order, then add the socket to the live set.
//  3. Because node:sqlite reads are synchronous and the simulator inserts balls
//     from the same single-threaded event loop, no ball can be inserted between
//     the read and the registration. And TCP preserves write order on one
//     socket, so replayed balls always arrive before live balls. No gaps, no
//     duplicates, no reordering.
import { WebSocketServer } from 'ws';
import { ballsSince, toBallMessage } from './repo.js';
import { snapshot } from './matchstate.js';

// matchId -> Set<ws>
const rooms = new Map();

function room(matchId) {
  let set = rooms.get(matchId);
  if (!set) { set = new Set(); rooms.set(matchId, set); }
  return set;
}

export function clientCount(matchId) {
  return rooms.get(matchId)?.size ?? 0;
}

// Broadcast any JSON-serialisable object to everyone in a match room.
export function broadcast(matchId, obj) {
  const set = rooms.get(matchId);
  if (!set || set.size === 0) return;
  const data = JSON.stringify(obj);
  for (const ws of set) {
    if (ws.readyState === ws.OPEN) ws.send(data);
  }
}

export function attachHub(server) {
  // noServer: we do the HTTP upgrade ourselves so we can read the path/query.
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const matchId = url.searchParams.get('matchId') || 'demo';
      const since = Number(url.searchParams.get('since') || 0) || 0;
      onConnect(ws, matchId, since);
    });
  });

  // Keepalive: drop dead sockets so rooms don't leak at scale.
  const interval = setInterval(() => {
    for (const set of rooms.values()) {
      for (const ws of set) {
        if (ws.isAlive === false) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch { /* ignore */ }
      }
    }
  }, 30000);
  wss.on('close', () => clearInterval(interval));

  return wss;
}

function onConnect(ws, matchId, since) {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.matchId = matchId;

  // (1) snapshot so a fresh client has the full scoreboard immediately.
  const snap = snapshot(matchId);
  if (snap) safeSend(ws, { type: 'snapshot', ...snap });

  // (2) replay missed balls in order (synchronous read — see file header).
  const missed = ballsSince(matchId, since);
  for (const row of missed) safeSend(ws, toBallMessage(row));

  // (3) go live.
  room(matchId).add(ws);
  safeSend(ws, { type: 'ready', matchId, replayed: missed.length });

  ws.on('close', () => { rooms.get(matchId)?.delete(ws); });
  ws.on('error', () => { rooms.get(matchId)?.delete(ws); });
}

function safeSend(ws, obj) {
  if (ws.readyState === ws.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch { /* ignore */ }
  }
}
