import type { Database } from 'bun:sqlite';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { Hono, type MiddlewareHandler } from 'hono';
import {
  formatPairingCode, normalizePairingCode, PAIRING_ALPHABET, PAIRING_CODE_TTL_MS, SESSION_COOKIE, UNPAIRED_CODE,
  type AuthStatus, type DeviceSession, type PairingCode,
} from '../shared/auth';
import { ApiError } from './errors';

/** Browsers cap cookie lifetimes at 400 days; the cookie is re-issued while in use so it slides. */
export const SESSION_MAX_AGE_S = 400 * 24 * 60 * 60;
const SESSION_MAX_AGE_MS = SESSION_MAX_AGE_S * 1000;
const RENEW_COOKIE_MS = 24 * 60 * 60 * 1000;
const TOUCH_MS = 60 * 1000;
const MAX_PENDING_CODES = 5;
const MAX_USER_AGENT = 300;
const MAX_NAME = 80;
const PAIR_FAILURES_PER_MINUTE = 5;
const REQUIRED_KEY = 'pairingRequired';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const UNPAIRED_MESSAGE = 'This browser is not paired with Project Shelf. Enter a pairing code from a paired browser (Settings → Devices), or run `bun run pair` on the server.';

interface SessionRow {
  id: string;
  name: string;
  created_at: number;
  last_seen_at: number;
  renewed_at: number;
  user_agent: string;
  address: string;
  host: string;
}

/** What a request tells us about the browser making it. */
export interface Client { userAgent: string; address: string; host: string }

export interface DeviceAuthOptions {
  now?: () => number;
  /** Failed pairing attempts allowed per rolling minute, across all clients. */
  pairFailuresPerMinute?: number;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const iso = (ms: number) => new Date(ms).toISOString();

/** "Chrome on Linux" from a user agent; a generic label when it is not a recognizable browser. */
export function deviceName(userAgent: string): string {
  const browser = [
    [/\bEdg(?:e|A|iOS)?\//, 'Edge'], [/\b(?:OPR|Opera)\//, 'Opera'], [/\bVivaldi\//, 'Vivaldi'],
    [/\b(?:Firefox|FxiOS)\//, 'Firefox'], [/\b(?:Chrome|Chromium|CriOS)\//, 'Chrome'], [/\bVersion\/[\d.]+.*Safari\//, 'Safari'],
  ].find(([pattern]) => (pattern as RegExp).test(userAgent))?.[1] as string | undefined;
  const os = [
    [/\biPhone\b/, 'iPhone'], [/\biPad\b/, 'iPad'], [/\bAndroid\b/, 'Android'], [/\bCrOS\b/, 'ChromeOS'],
    [/\bWindows\b/, 'Windows'], [/\bMac OS X\b|\bMacintosh\b/, 'macOS'], [/\bLinux\b/, 'Linux'],
  ].find(([pattern]) => (pattern as RegExp).test(userAgent))?.[1] as string | undefined;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? (os ? `Browser on ${os}` : 'Paired browser');
}

function sessionName(value: unknown, userAgent: string): string {
  if (value === undefined) return deviceName(userAgent);
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value) || !value.trim() || value.trim().length > MAX_NAME) {
    throw new ApiError(400, `name must be a nonempty string of at most ${MAX_NAME} characters without control characters`);
  }
  return value.trim();
}

/**
 * Device pairing state in the panel database: the `pairingRequired` preference, paired browser
 * sessions and pending pairing codes. Only SHA-256 hashes of session tokens and codes are stored.
 * The server and the `bun run pair` recovery CLI share this one implementation.
 */
export class DeviceAuth {
  private readonly now: () => number;
  private readonly failureLimit: number;
  private failures: number[] = [];

  constructor(private readonly db: Database, options: DeviceAuthOptions = {}) {
    this.now = options.now ?? Date.now;
    this.failureLimit = options.pairFailuresPerMinute ?? PAIR_FAILURES_PER_MINUTE;
    db.exec(`
      CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS device_sessions (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        renewed_at INTEGER NOT NULL,
        user_agent TEXT NOT NULL,
        address TEXT NOT NULL,
        host TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pairing_codes (
        code_hash TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
  }

  /** Pairing is on: requests without a valid session are refused. */
  required(): boolean {
    const row = this.db.query('SELECT value FROM preferences WHERE key = ?').get(REQUIRED_KEY) as { value: string } | null;
    return row ? JSON.parse(row.value) === true : false;
  }

  private setRequired(value: boolean) {
    this.db.query('INSERT INTO preferences(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(REQUIRED_KEY, JSON.stringify(value));
  }

  /** Turns pairing off: every session and pending code is removed and the panel is open again. */
  disable(): void {
    this.db.transaction(() => {
      this.db.query('DELETE FROM device_sessions').run();
      this.db.query('DELETE FROM pairing_codes').run();
      this.setRequired(false);
    })();
  }

  /** A new single-use code. The oldest pending codes are dropped beyond the cap. */
  createCode(): PairingCode {
    const now = this.now();
    const code = Array.from({ length: 8 }, () => PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)]).join('');
    this.db.transaction(() => {
      this.db.query('DELETE FROM pairing_codes WHERE expires_at <= ?').run(now);
      this.db.query(`DELETE FROM pairing_codes WHERE code_hash NOT IN
        (SELECT code_hash FROM pairing_codes ORDER BY created_at DESC, rowid DESC LIMIT ?)`).run(MAX_PENDING_CODES - 1);
      this.db.query('INSERT INTO pairing_codes (code_hash, created_at, expires_at) VALUES (?, ?, ?)').run(hash(code), now, now + PAIRING_CODE_TTL_MS);
    })();
    return { code: formatPairingCode(code), expiresAt: iso(now + PAIRING_CODE_TTL_MS) };
  }

  /** Seconds until another pairing attempt is allowed, or 0. */
  private retryAfter(now: number): number {
    this.failures = this.failures.filter(time => time > now - 60_000);
    return this.failures.length >= this.failureLimit ? Math.max(1, Math.ceil((this.failures[0]! + 60_000 - now) / 1000)) : 0;
  }

  /** Redeems a code (single use) and pairs the client; turns pairing on when it was off. */
  pair(input: unknown, name: unknown, client: Client): { token: string; session: SessionRow } {
    const now = this.now();
    const wait = this.retryAfter(now);
    if (wait) throw Object.assign(new ApiError(429, `Too many incorrect pairing codes. Try again in ${wait} seconds.`), { retryAfter: wait });
    if (typeof input !== 'string' || input.length > 64) throw new ApiError(400, 'code must be the 8-character pairing code, e.g. ABCD-2345');
    const code = normalizePairingCode(input);
    if (!code) throw new ApiError(400, 'code must be the 8-character pairing code shown on a paired browser, e.g. ABCD-2345');
    const label = sessionName(name, client.userAgent);
    const supplied = Buffer.from(hash(code), 'hex');
    return this.db.transaction(() => {
      this.db.query('DELETE FROM pairing_codes WHERE expires_at <= ?').run(now);
      const pending = this.db.query('SELECT code_hash FROM pairing_codes').all() as { code_hash: string }[];
      // Compare against every pending hash in constant time instead of looking the code up.
      let match: string | null = null;
      for (const row of pending) if (timingSafeEqual(Buffer.from(row.code_hash, 'hex'), supplied)) match = row.code_hash;
      if (!match) {
        this.failures.push(now);
        throw new ApiError(401, 'This pairing code is incorrect, expired, or already used. Create a new code on a paired browser, or run `bun run pair` on the server.');
      }
      this.db.query('DELETE FROM pairing_codes WHERE code_hash = ?').run(match);
      const result = this.createSession(label, client, now);
      this.setRequired(true);
      return result;
    })();
  }

  /** Pairs the client as the first device and turns pairing on; only while pairing is off. */
  enable(name: unknown, client: Client): { token: string; session: SessionRow } {
    const label = sessionName(name, client.userAgent);
    return this.db.transaction(() => {
      if (this.required()) throw new ApiError(409, 'Pairing is already on. Pair this browser with a code from a paired browser instead.');
      const result = this.createSession(label, client, this.now());
      this.setRequired(true);
      return result;
    })();
  }

  private createSession(name: string, client: Client, now: number) {
    const token = randomBytes(32).toString('base64url');
    const session: SessionRow = {
      id: crypto.randomUUID(), name, created_at: now, last_seen_at: now, renewed_at: now,
      user_agent: client.userAgent.slice(0, MAX_USER_AGENT), address: client.address, host: client.host,
    };
    this.db.query(`INSERT INTO device_sessions (id, token_hash, name, created_at, last_seen_at, renewed_at, user_agent, address, host)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(session.id, hash(token), name, now, now, now, session.user_agent, session.address, session.host);
    return { token, session };
  }

  /**
   * The session a cookie token belongs to. Use refreshes lastSeenAt/userAgent/address at most once a
   * minute; `renew` is true when the cookie should be re-issued to slide its expiry.
   */
  authenticate(token: string | null, client: Client): { session: SessionRow; renew: boolean } | null {
    if (!token || !TOKEN_PATTERN.test(token)) return null;
    const now = this.now();
    const session = this.db.query(`SELECT id, name, created_at, last_seen_at, renewed_at, user_agent, address, host
      FROM device_sessions WHERE token_hash = ?`).get(hash(token)) as SessionRow | null;
    if (!session) return null;
    if (session.last_seen_at <= now - SESSION_MAX_AGE_MS) {
      this.db.query('DELETE FROM device_sessions WHERE id = ?').run(session.id);
      return null;
    }
    let renew = false;
    if (now - session.last_seen_at >= TOUCH_MS) {
      renew = now - session.renewed_at >= RENEW_COOKIE_MS;
      Object.assign(session, { last_seen_at: now, user_agent: client.userAgent.slice(0, MAX_USER_AGENT), address: client.address || session.address });
      if (renew) session.renewed_at = now;
      this.db.query('UPDATE device_sessions SET last_seen_at = ?, renewed_at = ?, user_agent = ?, address = ? WHERE id = ?')
        .run(session.last_seen_at, session.renewed_at, session.user_agent, session.address, session.id);
    }
    return { session, renew };
  }

  sessions(currentId: string | null): DeviceSession[] {
    const rows = this.db.query(`SELECT id, name, created_at, last_seen_at, renewed_at, user_agent, address, host
      FROM device_sessions ORDER BY created_at, rowid`).all() as SessionRow[];
    return rows.map(row => this.view(row, row.id === currentId));
  }

  rename(id: string, name: unknown, currentId: string | null): DeviceSession {
    if (name === undefined) throw new ApiError(400, 'name is required');
    const label = sessionName(name, '');
    if (!this.db.query('UPDATE device_sessions SET name = ? WHERE id = ?').run(label, id).changes) throw new ApiError(404, 'Paired browser not found');
    return this.sessions(currentId).find(session => session.id === id)!;
  }

  /** Revokes one session. The last remaining one cannot be revoked: turn pairing off instead. */
  revoke(id: string): void {
    this.db.transaction(() => {
      const exists = this.db.query('SELECT 1 FROM device_sessions WHERE id = ?').get(id);
      if (!exists) throw new ApiError(404, 'Paired browser not found');
      const { count } = this.db.query('SELECT COUNT(*) AS count FROM device_sessions').get() as { count: number };
      if (count <= 1) throw new ApiError(409, 'This is the last paired browser. Turn pairing off instead (Settings → Devices), which opens the panel to every browser.');
      this.db.query('DELETE FROM device_sessions WHERE id = ?').run(id);
    })();
  }

  status(session: SessionRow | null): AuthStatus {
    const required = this.required();
    const paired = required && session !== null;
    return { required, paired, session: paired ? this.view(session, true) : null };
  }

  view(row: SessionRow, current: boolean): DeviceSession {
    return {
      id: row.id, name: row.name, createdAt: iso(row.created_at), lastSeenAt: iso(row.last_seen_at),
      userAgent: row.user_agent, address: row.address, host: row.host, current,
    };
  }
}

export function sessionCookie(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${SESSION_MAX_AGE_S}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function clearedSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

function cookieToken(request: Request): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === SESSION_COOKIE) return part.slice(index + 1).trim();
  }
  return null;
}

const isHttps = (request: Request) => new URL(request.url).protocol === 'https:';

export type AuthEnv = {
  Bindings: { address?: string };
  Variables: { session: SessionRow | null };
};

/**
 * Validates the session cookie on every request and, while pairing is on, refuses requests without
 * one: every `/api` route except health, auth status and pairing, and the inert extension bridge.
 * Frontend files, `/embed.html`, `/search`, `/opensearch.xml` and `/mcp` (its own bearer) stay public.
 */
export function authGate(auth: DeviceAuth): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const request = c.req.raw;
    const client = { userAgent: request.headers.get('user-agent') ?? '', address: c.env?.address ?? '', host: new URL(request.url).host };
    const found = auth.authenticate(cookieToken(request), client);
    c.set('session', found?.session ?? null);
    if (!found && auth.required() && !isPublic(c.req.method, c.req.path)) {
      return c.json({ error: UNPAIRED_MESSAGE, code: UNPAIRED_CODE }, 401, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    }
    await next();
    if (found?.renew && c.get('session')?.id === found.session.id && !c.res.headers.has('set-cookie')) {
      c.res.headers.append('Set-Cookie', sessionCookie(cookieToken(request)!, isHttps(request)));
    }
  };
}

function isPublic(method: string, path: string): boolean {
  if (path !== '/api' && !path.startsWith('/api/')) return true;
  return (method === 'GET' && ['/api/health', '/api/auth/status', '/api/extension/bridge'].includes(path))
    || (method === 'POST' && path === '/api/auth/pair');
}

type ReadBody = (request: Request) => Promise<Record<string, unknown>>;

function fields(input: Record<string, unknown>, allowed: string[]) {
  for (const key of Object.keys(input)) if (!allowed.includes(key)) throw new ApiError(400, `Unknown field: ${key}`);
}

/** The `/api/auth` routes; mount after `authGate`. */
export function authRoutes(auth: DeviceAuth, readBody: ReadBody) {
  const routes = new Hono<AuthEnv>();
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  const client = (request: Request, address = ''): Client => ({ userAgent: request.headers.get('user-agent') ?? '', address, host: new URL(request.url).host });
  const currentId = (session: SessionRow | null) => auth.required() ? session?.id ?? null : null;

  routes.get('/status', c => c.json(auth.status(c.get('session')), 200, headers));
  routes.post('/pair', async c => {
    const input = await readBody(c.req.raw);
    fields(input, ['code', 'name']);
    let paired;
    try { paired = auth.pair(input.code, input.name, client(c.req.raw, c.env?.address)); }
    catch (error) {
      const retryAfter = (error as { retryAfter?: number }).retryAfter;
      if (retryAfter) return c.json({ error: (error as Error).message }, 429, { ...headers, 'Retry-After': String(retryAfter) });
      throw error;
    }
    c.set('session', paired.session);
    return c.json({ status: auth.status(paired.session) }, 200, { ...headers, 'Set-Cookie': sessionCookie(paired.token, isHttps(c.req.raw)) });
  });
  routes.post('/enable', async c => {
    const input = await readBody(c.req.raw);
    fields(input, ['name']);
    const paired = auth.enable(input.name, client(c.req.raw, c.env?.address));
    c.set('session', paired.session);
    return c.json({ status: auth.status(paired.session) }, 200, { ...headers, 'Set-Cookie': sessionCookie(paired.token, isHttps(c.req.raw)) });
  });
  routes.post('/codes', async c => {
    fields(await readBody(c.req.raw), []);
    if (!auth.required()) throw new ApiError(409, 'Pairing is off, so every browser can already open the panel. Turn pairing on first.');
    return c.json(auth.createCode(), 200, headers);
  });
  routes.get('/sessions', c => c.json({ sessions: auth.required() ? auth.sessions(currentId(c.get('session'))) : [] }, 200, headers));
  routes.patch('/sessions/:id', async c => {
    const input = await readBody(c.req.raw);
    fields(input, ['name']);
    return c.json({ session: auth.rename(c.req.param('id'), input.name, currentId(c.get('session'))) }, 200, headers);
  });
  routes.delete('/sessions/:id', c => {
    const id = c.req.param('id');
    auth.revoke(id);
    if (c.get('session')?.id !== id) return c.json({ ok: true }, 200, headers);
    c.set('session', null);
    return c.json({ ok: true }, 200, { ...headers, 'Set-Cookie': clearedSessionCookie(isHttps(c.req.raw)) });
  });
  routes.delete('/sessions', c => {
    auth.disable();
    c.set('session', null);
    return c.json({ status: auth.status(null) }, 200, { ...headers, 'Set-Cookie': clearedSessionCookie(isHttps(c.req.raw)) });
  });
  return routes;
}
