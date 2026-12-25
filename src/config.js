// Centralised configuration. We read a .env file (if present) with a tiny
// zero-dependency loader so the project needs no `dotenv` package.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// --- minimal .env loader (only sets keys that are not already in process.env) ---
function loadDotEnv() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  const text = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    // strip optional surrounding quotes
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv();

const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

export const config = {
  root: ROOT,
  port: num(process.env.PORT, 3000),
  jwtSecret: process.env.JWT_SECRET || 'dev-insecure-secret-change-me',
  dbPath: process.env.DB_PATH || path.join(ROOT, 'data', 'krikbuzz.db'),

  admin: {
    email: process.env.ADMIN_EMAIL || 'admin@krikbuzz.live',
    password: process.env.ADMIN_PASSWORD || 'admin12345',
    name: process.env.ADMIN_NAME || 'Match Admin',
  },

  sim: {
    ballIntervalMs: num(process.env.BALL_INTERVAL_MS, 2000),
    predictionWindowMs: num(process.env.PREDICTION_WINDOW_MS, 2500),
    disabled: process.env.DISABLE_SIM === '1',
  },

  llm: {
    provider: (process.env.LLM_PROVIDER || 'none').toLowerCase(),
    groq: { key: process.env.GROQ_API_KEY || '', model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile' },
    gemini: { key: process.env.GEMINI_API_KEY || '', model: process.env.GEMINI_MODEL || 'gemini-2.0-flash' },
    openrouter: { key: process.env.OPENROUTER_API_KEY || '', model: process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct' },
  },
};

// True only when a provider is selected AND its key is present.
export function llmEnabled() {
  const p = config.llm.provider;
  if (p === 'groq') return !!config.llm.groq.key;
  if (p === 'gemini') return !!config.llm.gemini.key;
  if (p === 'openrouter') return !!config.llm.openrouter.key;
  return false;
}
