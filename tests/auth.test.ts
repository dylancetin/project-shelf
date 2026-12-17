import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/app';
import { deviceName } from '../server/auth';
import { openPanelDatabase } from '../server/store';
import { startServer } from '../server/index';
import { runPairCommand } from '../scripts/pair';
import { PAIRING_CODE_TTL_MS, SESSION_COOKIE, UNPAIRED_CODE, type AuthStatus, type DeviceSession } from '../shared/auth';
import { cleanup, files, fixture, project, request } from './helpers';

const CHROME_LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const SAFARI_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

describe('device pairing', () => {
  let root: string;
  let dbPath: string;
  let clock: number;
  let app: Awaited<ReturnType<typeof createApp>>;
  const open = (options: Record<string, unknown> = {}) => createApp({
    dbPath, bootstrap: false, initialSettings: { roots: [root] }, staticDir: path.join(root, 'dist'),
    authOptions: { now: () => clock }, ...options,
  });

  beforeEach(async () => {
    root = await fixture();
    dbPath = path.join(root, 'panel.sqlite');
    clock = Date.parse('2026-12-01T12:00:00Z');
    await files(root, { 'dist/index.html': '<!doctype html><title>Shelf</title>', 'dist/embed.html': '<!doctype html>', 'dist/assets/app-abcdef12.js': '1',
      'proj/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'proj/package.json': '{}' });
    app = await open();
  });
  afterEach(async () => { await app.close(); await cleanup(root); });

  /** The `shelf_session` token a response sets, or '' when it clears it. */
  function cookieFrom(response: Response): string {
    const header = response.headers.get('set-cookie') ?? '';
    const match = header.match(new RegExp(`${SESSION_COOKIE}=([^;]*)`));
    if (!match) throw new Error(`No session cookie in: ${header}`);
    return match[1]!;
  }
  const as = (token: string, headers: Record<string, string> = {}) => ({ Cookie: `other=1; ${SESSION_COOKIE}=${token}`, ...headers });
  async function enable(name?: string, userAgent = CHROME_LINUX) {
    const response = await app.fetch(request('/api/auth/enable', 'POST', name ? { name } : {}, { 'User-Agent': userAgent }));
    expect(response.status).toBe(200);
    return { token: cookieFrom(response), status: (await response.json()).status as AuthStatus };
  }
  async function code(token: string) {
    const response = await app.fetch(request('/api/auth/codes', 'POST', {}, as(token)));
    expect(response.status).toBe(200);
    return (await response.json()) as { code: string; expiresAt: string };
  }
  async function pair(value: string, headers: Record<string, string> = {}, name?: string) {
    return app.fetch(request('/api/auth/pair', 'POST', { code: value, ...(name ? { name } : {}) }, headers));
  }
  async function pairedToken(token: string, userAgent = SAFARI_IPHONE) {
    const response = await pair((await code(token)).code, { 'User-Agent': userAgent });
    expect(response.status).toBe(200);
    return cookieFrom(response);
  }
  async function expectUnpaired(response: Response) {
    expect(response.status).toBe(401);
    const data = await response.json();
    expect(data.code).toBe(UNPAIRED_CODE);
    expect(data.error).toContain('bun run pair');
  }

  test('pairing is off by default and leaves the API open', async () => {
    expect(await (await app.fetch(request('/api/auth/status'))).json()).toEqual({ required: false, paired: false, session: null });
    expect((await app.fetch(request('/api/projects'))).status).toBe(200);
    expect((await app.fetch(request('/api/settings', 'PATCH', {}))).status).toBe(200);
    expect(await (await app.fetch(request('/api/auth/sessions'))).json()).toEqual({ sessions: [] });
    expect((await app.fetch(request('/api/auth/codes', 'POST', {}))).status).toBe(409);
  });

  test('enable pairs the caller, then unpaired requests are refused everywhere but the public routes', async () => {
    const saved = project(path.join(root, 'proj'), { logo: 'logo.svg' });
    app.store.insert(saved);
    const { token, status } = await enable();
    expect(status).toMatchObject({ required: true, paired: true, session: { name: 'Chrome on Linux', current: true, host: 'shelf.test', userAgent: CHROME_LINUX } });
    expect((await app.fetch(request('/api/auth/enable', 'POST', {}, as(token)))).status).toBe(409);

    // Paired browser keeps working.
    expect((await app.fetch(request('/api/projects', 'GET', undefined, as(token)))).status).toBe(200);
    expect((await app.fetch(request(`/api/projects/${saved.id}/logo`, 'GET', undefined, as(token)))).status).toBe(200);

    // Unpaired: API reads, the logo route, mutations, a wrong cookie and enabling again are all refused.
    await expectUnpaired(await app.fetch(request('/api/projects')));
    await expectUnpaired(await app.fetch(request('/api/settings')));
    await expectUnpaired(await app.fetch(request(`/api/projects/${saved.id}/logo`)));
    await expectUnpaired(await app.fetch(request('/api/projects', 'POST', { name: 'x', kind: 'project', directory: root })));
    await expectUnpaired(await app.fetch(request(`/api/projects/${saved.id}`, 'DELETE')));
    await expectUnpaired(await app.fetch(request('/api/projects', 'GET', undefined, as('A'.repeat(43)))));
    await expectUnpaired(await app.fetch(request('/api/auth/sessions')));
    await expectUnpaired(await app.fetch(request('/api/auth/enable', 'POST', {})));
    await expectUnpaired(await app.fetch(request('/api/runtime-targets?url=http%3A%2F%2Fbeelinkk%3A5173%2F')));
    await expectUnpaired(await app.fetch(request('/api/nope')));
    expect(app.store.get(saved.id)).not.toBeNull();

    // Public: health, auth status, pairing, the extension bridge, the frontend shell and search.
    expect(await (await app.fetch(request('/api/health'))).json()).toEqual({ ok: true });
    expect(await (await app.fetch(request('/api/auth/status'))).json()).toEqual({ required: true, paired: false, session: null });
    expect((await app.fetch(request('/api/extension/bridge'))).status).toBe(200);
    for (const route of ['/', '/index.html', '/embed.html?surface=popup', '/assets/app-abcdef12.js', '/manage']) {
      expect((await app.fetch(request(route))).status).toBe(200);
    }
    expect((await app.fetch(request('/search?q=hello'))).status).toBe(302);
    expect((await app.fetch(request('/opensearch.xml'))).status).toBe(200);
    // The mutation origin check still runs first for public auth routes.
    expect((await pair('ABCD-2345', { Origin: 'https://evil.example' })).status).toBe(403);
  });

  test('/mcp keeps its own bearer authentication while pairing is on', async () => {
    await enable();
    const { bearerToken } = await Bun.file(`${dbPath}.mcp.json`).json();
    const call = (headers: Record<string, string>) => app.fetch(new Request('http://127.0.0.1/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }));
    const authorized = await call({ Authorization: `Bearer ${bearerToken}` });
    expect(authorized.status).toBe(200);
    expect(await authorized.text()).toContain('projects_list');
    const missing = await call({});
    expect(missing.status).toBe(401);
    expect((await missing.json()).code).toBeUndefined();
  });

  test('codes are single use, expire, accept any normalized form, and redeeming one while off turns pairing on', async () => {
    const first = runPairCommand([], dbPath).match(/Pairing code: (\w{4}-\w{4})/)![1]!;
    expect(app.auth.required()).toBe(false);
    const paired = await pair(first.toLowerCase().replace('-', ' '), { 'User-Agent': SAFARI_IPHONE }, '  Phone  ');
    expect(paired.status).toBe(200);
    expect((await paired.json()).status).toMatchObject({ required: true, paired: true, session: { name: 'Phone' } });
    const token = cookieFrom(paired);
    expect((await pair(first)).status).toBe(401);

    const { code: second, expiresAt } = await code(token);
    expect(second).toMatch(/^[A-HJKMNP-TV-Z2-9]{4}-[A-HJKMNP-TV-Z2-9]{4}$/);
    expect(Date.parse(expiresAt)).toBe(clock + PAIRING_CODE_TTL_MS);
    clock += PAIRING_CODE_TTL_MS;
    expect((await pair(second)).status).toBe(401);
    expect((await pair('not a code')).status).toBe(400);
    expect((await pair((await code(token)).code, {}, 'x'.repeat(81))).status).toBe(400);
  });

  test('only the five newest pending codes stay valid', async () => {
    const { token } = await enable();
    const codes = [];
    for (let index = 0; index < 6; index++) { codes.push((await code(token)).code); clock += 1000; }
    expect((await pair(codes[0]!)).status).toBe(401);
    for (const value of codes.slice(1)) expect((await pair(value)).status).toBe(200);
  });

  test('incorrect codes are rate limited globally with Retry-After', async () => {
    const { token } = await enable();
    const valid = (await code(token)).code;
    for (let attempt = 0; attempt < 5; attempt++) expect((await pair('ZZZZ-ZZZZ')).status).toBe(401);
    const limited = await pair(valid);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBe(60);
    clock += 30_000;
    expect((await pair(valid)).headers.get('retry-after')).toBe('30');
    clock += 30_000;
    expect((await pair(valid)).status).toBe(200);
  });

  test('sessions list marks the current one; rename and revoke take effect immediately', async () => {
    const { token: desktop } = await enable('Desk');
    const phone = await pairedToken(desktop);
    const listed = (await (await app.fetch(request('/api/auth/sessions', 'GET', undefined, as(phone)))).json()).sessions as DeviceSession[];
    expect(listed.map(item => [item.name, item.current])).toEqual([['Desk', false], ['Safari on iPhone', true]]);
    const phoneId = listed[1]!.id;
    const deskId = listed[0]!.id;

    const renamed = await app.fetch(request(`/api/auth/sessions/${phoneId}`, 'PATCH', { name: ' Pocket ' }, as(desktop)));
    expect((await renamed.json()).session).toMatchObject({ id: phoneId, name: 'Pocket', current: false });
    expect((await app.fetch(request(`/api/auth/sessions/${phoneId}`, 'PATCH', { name: '' }, as(desktop)))).status).toBe(400);
    expect((await app.fetch(request(`/api/auth/sessions/${phoneId}`, 'PATCH', { name: 'x'.repeat(81) }, as(desktop)))).status).toBe(400);
    expect((await app.fetch(request('/api/auth/sessions/missing', 'PATCH', { name: 'x' }, as(desktop)))).status).toBe(404);

    // Revoking another browser: it loses access on its next request; this browser keeps its cookie.
    const revoked = await app.fetch(request(`/api/auth/sessions/${phoneId}`, 'DELETE', undefined, as(desktop)));
    expect(await revoked.json()).toEqual({ ok: true });
    expect(revoked.headers.get('set-cookie')).toBeNull();
    await expectUnpaired(await app.fetch(request('/api/projects', 'GET', undefined, as(phone))));

    // The last session cannot be revoked; turning pairing off is the way out.
    const last = await app.fetch(request(`/api/auth/sessions/${deskId}`, 'DELETE', undefined, as(desktop)));
    expect(last.status).toBe(409);
    expect((await last.json()).error).toContain('Turn pairing off');

    // Revoking the current session signs this browser out.
    const again = await pairedToken(desktop);
    const self = await app.fetch(request(`/api/auth/sessions/${deskId}`, 'DELETE', undefined, as(desktop)));
    expect(self.status).toBe(200);
    expect(self.headers.get('set-cookie')).toContain(`${SESSION_COOKIE}=; Path=/; Max-Age=0`);
    await expectUnpaired(await app.fetch(request('/api/projects', 'GET', undefined, as(desktop))));

    // Turning pairing off clears everything and reopens the panel.
    const off = await app.fetch(request('/api/auth/sessions', 'DELETE', undefined, as(again)));
    expect(await off.json()).toEqual({ status: { required: false, paired: false, session: null } });
    expect(off.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await app.fetch(request('/api/projects'))).status).toBe(200);
    expect(await (await app.fetch(request('/api/auth/status', 'GET', undefined, as(again)))).json()).toEqual({ required: false, paired: false, session: null });
  });

  test('use updates lastSeenAt, user agent and address at most once a minute and slides the cookie daily', async () => {
    const { token } = await enable();
    const server = { port: 4958, requestIP: () => ({ address: '192.168.1.20' }) };
    const listed = async () => (await (await app.fetch(request('/api/auth/sessions', 'GET', undefined, as(token)))).json()).sessions[0] as DeviceSession;
    const created = (await listed()).lastSeenAt;
    clock += 30_000;
    await app.fetch(request('/api/projects', 'GET', undefined, as(token, { 'User-Agent': 'Firefox/1' })), server);
    expect(await listed()).toMatchObject({ lastSeenAt: created, userAgent: CHROME_LINUX, address: '' });
    clock += 30_000;
    const touched = await app.fetch(request('/api/projects', 'GET', undefined, as(token, { 'User-Agent': 'Firefox/1' })), server);
    expect(touched.headers.get('set-cookie')).toBeNull();
    expect(await listed()).toMatchObject({ lastSeenAt: new Date(clock).toISOString(), userAgent: 'Firefox/1', address: '192.168.1.20' });
    clock += 24 * 60 * 60 * 1000;
    const renewed = await app.fetch(request('/api/projects', 'GET', undefined, as(token)));
    expect(cookieFrom(renewed)).toBe(token);
    expect(renewed.headers.get('set-cookie')).toContain('Max-Age=34560000');
  });

  test('cookie is HttpOnly, SameSite=Lax, long-lived, and Secure only over https', async () => {
    const plain = await app.fetch(request('/api/auth/enable', 'POST', {}));
    const header = plain.headers.get('set-cookie')!;
    expect(header).toMatch(new RegExp(`^${SESSION_COOKIE}=[A-Za-z0-9_-]{43}; Path=/; Max-Age=34560000; HttpOnly; SameSite=Lax$`));
    const token = cookieFrom(plain);
    const secure = await app.fetch(new Request('https://beelinkk.tail750ac6.ts.net/api/auth/pair', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: (await code(token)).code }),
    }));
    expect(secure.status).toBe(200);
    expect(secure.headers.get('set-cookie')).toEndWith('; HttpOnly; SameSite=Lax; Secure');
    expect((await secure.json()).status.session.host).toBe('beelinkk.tail750ac6.ts.net');
  });

  test('pairing state and sessions persist across reopening the database; only hashes are stored', async () => {
    const { token } = await enable();
    const pending = (await code(token)).code;
    await app.close();
    app = await open();
    expect(await (await app.fetch(request('/api/auth/status', 'GET', undefined, as(token)))).json()).toMatchObject({ required: true, paired: true });
    await expectUnpaired(await app.fetch(request('/api/projects')));
    expect((await pair(pending)).status).toBe(200);
    const db = new Database(dbPath, { readonly: true });
    try {
      const dump = JSON.stringify([db.query('SELECT * FROM device_sessions').all(), db.query('SELECT * FROM pairing_codes').all()]);
      expect(dump).not.toContain(token);
      expect(dump).not.toContain(pending.replace('-', ''));
    } finally { db.close(); }
  });

  test('the recovery CLI prints a redeemable code against a running server and --off reopens the panel', async () => {
    await enable();
    const output = runPairCommand([], dbPath, { PORT: '4958' });
    expect(output).toContain('Expires:');
    expect(output).toMatch(/Or open: http:\/\/beelinkk:4958\/#pair=\w{4}-\w{4}/);
    const value = output.match(/Pairing code: (\w{4}-\w{4})/)![1]!;
    const paired = await pair(value);
    expect(paired.status).toBe(200);
    expect(runPairCommand(['--off'], dbPath)).toContain('Pairing is off');
    expect((await app.fetch(request('/api/projects'))).status).toBe(200);
    expect((await app.fetch(request('/api/projects', 'GET', undefined, as(cookieFrom(paired))))).status).toBe(200);
    expect(app.auth.sessions(null)).toEqual([]);
    expect(() => runPairCommand(['--bogus'], dbPath)).toThrow('Usage');
    expect(() => runPairCommand([], path.join(root, 'missing.sqlite'))).toThrow('No panel database');
    expect(existsSync(path.join(root, 'missing.sqlite'))).toBe(false);
  });

  test('the server and the recovery CLI open the panel database with the same pragmas', () => {
    const db = openPanelDatabase(path.join(root, 'fresh.sqlite'));
    try {
      expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
      expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
      expect(db.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
    } finally { db.close(); }
  });

  test('the client address comes from the Bun listener', async () => {
    const instance = await startServer({ dbPath: path.join(root, 'live.sqlite'), bootstrap: false, port: 0, hostname: '127.0.0.1', initialSettings: { roots: [] } });
    try {
      const response = await fetch(new URL('/api/auth/enable', instance.server.url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      expect((await response.json()).status.session.address).toBe('127.0.0.1');
      expect((await fetch(new URL('/api/projects', instance.server.url))).status).toBe(401);
    } finally { await instance.stop(); }
  });

  test('default names come from the user agent', () => {
    expect(deviceName(CHROME_LINUX)).toBe('Chrome on Linux');
    expect(deviceName(SAFARI_IPHONE)).toBe('Safari on iPhone');
    expect(deviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0')).toBe('Firefox on Windows');
    expect(deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0')).toBe('Edge on macOS');
    expect(deviceName('curl/8.0')).toBe('Paired browser');
  });
});
