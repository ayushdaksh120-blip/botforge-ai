import type { Env } from '../types';
import { json, readJson, HttpError, requireUser } from '../lib/http';
import { hashPassword, verifyPassword, signToken, randomId } from '../lib/crypto';
import { googleEnabled, googleStart, googleCallback } from './google';

export async function handleAuth(req: Request, env: Env, path: string): Promise<Response> {
  if (path === '/api/auth/config' && req.method === 'GET') return json({ google: googleEnabled(env) });
  if (path === '/api/auth/google' && req.method === 'GET') return googleStart(env);
  if (path === '/api/auth/google/callback' && req.method === 'GET') return googleCallback(req, env);
  if (path === '/api/auth/signup' && req.method === 'POST') return signup(req, env);
  if (path === '/api/auth/login' && req.method === 'POST') return login(req, env);
  if (path === '/api/auth/me' && req.method === 'GET') {
    const user = await requireUser(req, env);
    return json({ user });
  }
  throw new HttpError(404, 'Not found');
}

async function signup(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ email?: string; password?: string }>(req);
  const email = body.email?.trim().toLowerCase() ?? '';
  const password = body.password ?? '';

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'A valid email is required');
  if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');

  const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (existing) throw new HttpError(409, 'An account with this email already exists');

  const { hash, salt } = await hashPassword(password);
  const id = randomId();
  await env.DB.prepare('INSERT INTO users (id, email, password_hash, salt) VALUES (?, ?, ?, ?)')
    .bind(id, email, hash, salt)
    .run();

  const token = await signToken({ sub: id, email }, env.JWT_SECRET);
  return json({ token, user: { id, email } }, 201);
}

async function login(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ email?: string; password?: string }>(req);
  const email = body.email?.trim().toLowerCase() ?? '';

  const user = await env.DB.prepare('SELECT id, email, password_hash, salt FROM users WHERE email = ?')
    .bind(email)
    .first<{ id: string; email: string; password_hash: string; salt: string }>();

  // Same error for unknown email and wrong password to avoid account enumeration.
  if (!user || !(await verifyPassword(body.password ?? '', user.password_hash, user.salt))) {
    throw new HttpError(401, 'Invalid email or password');
  }

  const token = await signToken({ sub: user.id, email: user.email }, env.JWT_SECRET);
  return json({ token, user: { id: user.id, email: user.email } });
}
