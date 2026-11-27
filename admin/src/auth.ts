import { hashPassword, randomHex, safeEqual, sha256, sign, verifySignature } from './crypto.ts';
import type { Env, Session } from './types.ts';

export const SESSION_COOKIE = '__Host-jf_admin';
export const LOGIN_COOKIE = '__Host-jf_login';
export const SESSION_SECONDS = 8 * 60 * 60;
export const MAX_FAILURES = 5;
export const LOCK_MS = 15 * 60 * 1000;

const LOCAL_MARKER = 'jfitness-local-only';
const LOCAL_HOST = '127.0.0.1';
const REQUIRED_SETTINGS = ['ADMIN_EMAIL', 'ADMIN_PASSWORD_HASH', 'ADMIN_PASSWORD_SALT', 'SESSION_SECRET'] as const;

// El modo local exige las tres condiciones y una configuración completa.
// Cualquier otro caso se rechaza: no hay modo por defecto. Producción usa el modo 'access' (access.ts).
export function isLocalAllowed(request: Request, env: Env) {
  const host = request.headers.get('host') ?? '';
  const hostname = new URL(request.url).hostname;
  return (
    env.AUTH_MODE === 'local' &&
    env.LOCAL_DEV_MARKER === LOCAL_MARKER &&
    hostname === LOCAL_HOST &&
    host.split(':')[0] === LOCAL_HOST &&
    REQUIRED_SETTINGS.every((name) => Boolean(env[name]))
  );
}

export const readCookie = (request: Request, name: string) => {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return null;
};

const cookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

export const clearCookie = (name: string) => cookie(name, '', 0);

export async function audit(env: Env, actor: string, action: string, detail: string | null = null) {
  await env.DB.prepare('INSERT INTO admin_audit_log (id, actor, action, detail) VALUES (?, ?, ?, ?)')
    .bind(randomHex(16), actor, action, detail)
    .run();
}

export async function createSession(env: Env, email: string) {
  const token = randomHex();
  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO admin_sessions (token_hash, email, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(await sha256(token), email, randomHex(), now, now + SESSION_SECONDS * 1000)
    .run();
  await env.DB.prepare('DELETE FROM admin_sessions WHERE expires_at < ?').bind(now).run();
  const value = `${token}.${await sign(env.SESSION_SECRET!, token)}`;
  return cookie(SESSION_COOKIE, value, SESSION_SECONDS);
}

// expected: el único email cuya sesión vale (ADMIN_EMAIL en local; el que verificó Access en producción)
export async function readSession(request: Request, env: Env, expected = env.ADMIN_EMAIL ?? ''): Promise<Session | null> {
  const value = readCookie(request, SESSION_COOKIE);
  const [token, signature] = (value ?? '').split('.');
  if (!token || !signature || !(await verifySignature(env.SESSION_SECRET!, token, signature))) return null;

  const row = await env.DB.prepare('SELECT email, csrf_token, expires_at FROM admin_sessions WHERE token_hash = ?')
    .bind(await sha256(token))
    .first<{ email: string; csrf_token: string; expires_at: number }>();
  if (!row || row.expires_at <= Date.now()) return null;
  if (!expected || row.email.toLowerCase() !== expected.toLowerCase()) return null;
  return { email: row.email, csrfToken: row.csrf_token, expiresAt: row.expires_at };
}

export async function destroySession(request: Request, env: Env) {
  const [token] = (readCookie(request, SESSION_COOKIE) ?? '').split('.');
  if (token) await env.DB.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').bind(await sha256(token)).run();
}

export async function newLoginToken(env: Env) {
  const token = randomHex();
  const value = `${token}.${await sign(env.SESSION_SECRET!, token)}`;
  return { token, cookie: cookie(LOGIN_COOKIE, value, 600) };
}

export async function verifyLoginToken(request: Request, env: Env, submitted: string) {
  const [token, signature] = (readCookie(request, LOGIN_COOKIE) ?? '').split('.');
  if (!token || !signature || !(await verifySignature(env.SESSION_SECRET!, token, signature))) return false;
  return safeEqual(token, submitted);
}

export async function lockedUntil(env: Env) {
  const row = await env.DB.prepare('SELECT locked_until FROM admin_login_attempts WHERE id = ?')
    .bind('admin')
    .first<{ locked_until: number }>();
  const until = row?.locked_until ?? 0;
  return until > Date.now() ? until : 0;
}

export async function recordFailure(env: Env) {
  const lockAt = Date.now() + LOCK_MS;
  const row = await env.DB.prepare(
    `INSERT INTO admin_login_attempts (id, failures, locked_until) VALUES ('admin', 1, 0)
     ON CONFLICT (id) DO UPDATE SET failures = failures + 1
     RETURNING failures`,
  ).first<{ failures: number }>();
  if ((row?.failures ?? 0) < MAX_FAILURES) return false;
  await env.DB.prepare("UPDATE admin_login_attempts SET failures = 0, locked_until = ? WHERE id = 'admin'")
    .bind(lockAt)
    .run();
  return true;
}

export const clearFailures = (env: Env) =>
  env.DB.prepare("UPDATE admin_login_attempts SET failures = 0, locked_until = 0 WHERE id = 'admin'").run();

export async function checkCredentials(env: Env, email: string, password: string) {
  const hash = await hashPassword(password, env.ADMIN_PASSWORD_SALT!);
  const validPassword = await safeEqual(hash, env.ADMIN_PASSWORD_HASH!);
  const validEmail = await safeEqual(email.trim().toLowerCase(), env.ADMIN_EMAIL!.toLowerCase());
  return validPassword && validEmail;
}
