// Krikbuzz Live — single-process entry point.
// One Node process serves: the REST API, the static mobile-first client, the
// WebSocket hub, and the always-live ball simulator. This is deliberate: a
// persistent socket hub and a forever-looping simulator can't live on stateless
// serverless, so the whole thing is one long-running service.
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { config } from './src/config.js';
import './src/db.js';            // initialise schema on import
import { ensureAdmin } from './src/auth.js';
import { api } from './src/routes.js';
import { attachHub } from './src/hub.js';
import { startSimulator } from './src/simulator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  // Permissive CORS so the evaluation harness / any origin can hit the API.
  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.use('/api', api);
  app.use(express.static(path.join(__dirname, 'public')));

  // SPA fallback for client-side routes (but never shadow /api or /ws).
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  // JSON error handler so clients always get a parseable body.
  app.use((err, _req, res, _next) => {
    console.error('[error]', err);
    res.status(500).json({ error: 'internal server error' });
  });

  return app;
}

export function startServer() {
  ensureAdmin();
  const app = createApp();
  const server = http.createServer(app);
  attachHub(server);

  server.listen(config.port, () => {
    console.log(`Krikbuzz Live listening on http://localhost:${config.port}`);
    console.log(`LLM provider: ${config.llm.provider} (${config.llm.provider !== 'none' ? 'key ' + ( (config.llm[config.llm.provider]?.key) ? 'present' : 'MISSING — using fallback') : 'fallback only'})`);
    if (!config.sim.disabled) {
      startSimulator('demo');
      console.log('Ball simulator started for match "demo".');
    } else {
      console.log('Simulator disabled (DISABLE_SIM=1).');
    }
  });

  return server;
}

// Start only when run directly (so tests can import createApp without booting).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer();
}
