// Authentication & authorisation: bcrypt password hashing, JWT issuance, and
// Express middleware that enforces the `fan` / `admin` roles on the server.
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { db, now } from './db.js';

const insertUser = db.prepare(
  `INSERT INTO users (email, password, name, role, created_at) VALUES (?, ?, ?, ?, ?)`
);
const findByEmail = db.prepare(`SELECT * FROM users WHERE email = ?`);
const findById = db.prepare(`SELECT * FROM users WHERE id = ?`);

export function hashPassword(plain) {
  return bcrypt.hashSync(plain, 10);
}

export function publicUser(row) {
  return { id: row.id, email: row.email, name: row.name, role: row.role };
}

export function signToken(user) {
  // Keep the token small; the role is embedded but always re-checked against
  // the DB in requireRole so a stale/forged role can't escalate privileges.
  return jwt.sign({ sub: user.id, role: user.role }, config.jwtSecret, { expiresIn: '7d' });
}

export function createUser({ email, password, name, role = 'fan' }) {
  const info = insertUser.run(email.toLowerCase().trim(), hashPassword(password), name.trim(), role, now());
  return findById.get(Number(info.lastInsertRowid));
}

export function getUserByEmail(email) {
  return findByEmail.get(String(email).toLowerCase().trim());
}

export function verifyPassword(plain, hash) {
  return bcrypt.compareSync(plain, hash);
}

// Ensures the bootstrap admin exists (configurable via env).
export function ensureAdmin() {
  const existing = getUserByEmail(config.admin.email);
  if (!existing) {
    createUser({ ...config.admin, role: 'admin' });
  }
}

// --- middleware ---

// Attaches req.user when a valid Bearer token is present; otherwise 401.
export function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ error: 'missing bearer token' });
  }
  try {
    const payload = jwt.verify(token, config.jwtSecret);
    const user = findById.get(Number(payload.sub));
    if (!user) return res.status(401).json({ error: 'user no longer exists' });
    req.user = user; // the live DB row — role is authoritative here, not the token
    next();
  } catch {
    return res.status(401).json({ error: 'invalid or expired token' });
  }
}

// requireRole('admin') — must run after requireAuth.
export function requireRole(role) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'unauthenticated' });
    if (req.user.role !== role) return res.status(403).json({ error: `requires ${role} role` });
    next();
  };
}
