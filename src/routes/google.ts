import type { Env } from '../types';
import { HttpError } from '../lib/http';
import { randomId, signToken } from '../lib/crypto';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const STATE_COOKIE = 'bf_oauth_state';

type UserRow = { id: string; email: string; password_hash: string };

export function googleEnabled(env: Env): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}

function callbackUrl(env: Env): string {
  return `${env.PUBLIC_BASE_URL}/api/auth/google/callback`;
}

function clearStateCookie(): string {
  return `${STATE_COOKIE}=; Path=/api/auth/google; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/** GET /api/auth/google: sends the browser to Google with a random state value (anti-CSRF). */
export function googleStart(env: Env): Response {
  if (!googleEnabled(env)) throw new HttpError(404, 'Google sign-in is not configured');
  const state = randomId(24);
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: callbackUrl(env),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${AUTH_URL}?${params}`,
      'Set-Cookie': `${STATE_COOKIE}=${state}; Path=/api/auth/google; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
    },
  });
}

function backToLogin(env: Env, message: string): Response {
  const params = new URLSearchParams({ error: message });
  return new Response(null, {
    status: 302,
    headers: { Location: `${env.PUBLIC_BASE_URL}/#/login?${params}`, 'Set-Cookie': clearStateCookie() },
  });
}

/** GET /api/auth/google/callback: exchanges the code, finds or creates the user, then hands a session token to the app. */
export async function googleCallback(req: Request, env: Env): Promise<Response> {
  if (!googleEnabled(env)) throw new HttpError(404, 'Google sign-in is not configured');

  const url = new URL(req.url);
  if (url.searchParams.get('error')) return backToLogin(env, 'Google sign-in was cancelled.');

  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const cookie = req.headers.get('Cookie') ?? '';
  const expected = cookie.match(new RegExp(`(?:^|;\\s*)${STATE_COOKIE}=([^;]+)`))?.[1];
  if (!code || !state || !expected || state !== expected) {
    return backToLogin(env, 'Your sign-in session expired. Please try again.');
  }

  const tokenRes = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: callbackUrl(env),
      grant_type: 'authorization_code',
    }),
  });
  if (!tokenRes.ok) return backToLogin(env, 'Google sign-in failed. Please try again.');
  const { access_token } = (await tokenRes.json()) as { access_token?: string };
  if (!access_token) return backToLogin(env, 'Google sign-in failed. Please try again.');

  const profileRes = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${access_token}` } });
  const profile = (await profileRes.json()) as {
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
    picture?: string;
  };
  if (!profile.sub || !profile.email || !profile.email_verified) {
    return backToLogin(env, 'Your Google account needs a verified email address.');
  }

  const email = profile.email.toLowerCase();
  let user = await env.DB.prepare('SELECT id, email, password_hash FROM users WHERE google_id = ?')
    .bind(profile.sub)
    .first<UserRow>();

  if (!user) {
    const existing = await env.DB.prepare('SELECT id, email, password_hash FROM users WHERE email = ?')
      .bind(email)
      .first<UserRow>();

    if (existing) {
      // Never link Google to an account that has a password. Whoever registered that email first would keep access.
      if (existing.password_hash) {
        return backToLogin(env, 'An account with this email already exists. Log in with your password.');
      }
      await env.DB.prepare('UPDATE users SET google_id = ?, name = ?, picture = ? WHERE id = ?')
        .bind(profile.sub, profile.name ?? null, profile.picture ?? null, existing.id)
        .run();
      user = existing;
    } else {
      const id = randomId();
      await env.DB.prepare(
        'INSERT INTO users (id, email, password_hash, salt, google_id, name, picture) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
        .bind(id, email, '', '', profile.sub, profile.name ?? null, profile.picture ?? null)
        .run();
      user = { id, email, password_hash: '' };
    }
  }

  const token = await signToken({ sub: user.id, email: user.email }, env.JWT_SECRET);
  // The token travels in the URL fragment, which browsers never send to servers. The dashboard removes it immediately.
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${env.PUBLIC_BASE_URL}/#/oauth-done?token=${encodeURIComponent(token)}`,
      'Set-Cookie': clearStateCookie(),
    },
  });
}
