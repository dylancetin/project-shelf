import { connect as tlsConnect } from 'node:tls';
import { MAX_TUNNEL_ALLOWED_EMAILS, tunnelAccessRule, type TunnelState } from '../shared/tunnels';
import { CloudflareApi, type CloudflareConfig } from './cloudflare';
import { ApiError, errorMessage } from './errors';
import type { Store } from './store';
import type { TunnelConnector } from './tunnel-connector';
import { tunnelName } from './tunnel-names';
import type { TunnelRow, TunnelStore } from './tunnel-store';

export interface TunnelOptions {
  /** Cloudflare account settings; without them tunnels are unavailable (503). */
  cloudflare?: CloudflareConfig | null;
  /** Runs cloudflared for the named tunnel. Required with `cloudflare`. */
  connector?: TunnelConnector;
  /** How long opening waits for the connector to reach Cloudflare. */
  readyTimeoutMs?: number;
  pollMs?: number;
  maxTunnels?: number;
  /**
   * Whether Cloudflare Access already guards a hostname (the edge redirects to the Access login).
   * A new Access app takes several seconds to apply; until this passes the hostname answers 503.
   */
  accessProbe?: (hostname: string) => Promise<boolean>;
  /** How long opening waits for a new Access app to apply. */
  accessTimeoutMs?: number;
  /** After that wait runs out, how often and for how long the panel keeps checking in the background. */
  accessRetryMs?: number;
  accessRetryWindowMs?: number;
  /** First delay before retrying a startup restore that could not reach Cloudflare; doubles up to `restoreRetryMaxMs`. */
  restoreRetryMs?: number;
  restoreRetryMaxMs?: number;
}

/**
 * True when Cloudflare's edge answers `hostname` with a redirect to the Access login. It resolves
 * through Cloudflare's DNS-over-HTTPS and connects to the edge directly (TLS verified for the
 * hostname), so a negative answer cached by the local resolver cannot stall it.
 */
const seconds = (ms: number) => ms >= 60000 && ms % 60000 === 0 ? `${ms / 60000} minute${ms === 60000 ? '' : 's'}` : `${Math.round(ms / 1000)} seconds`;

export async function accessEnforced(hostname: string): Promise<boolean> {
  let address: string | undefined;
  try {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=A`, { headers: { Accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) });
    const answer = await response.json() as { Answer?: { type: number; data: string }[] };
    address = answer.Answer?.find(record => record.type === 1)?.data;
  } catch { return false; }
  if (!address) return false;
  const head = await new Promise<string>(resolve => {
    let text = '';
    const socket = tlsConnect({ host: address, port: 443, servername: hostname, timeout: 5000 }, () => {
      socket.write(`GET / HTTP/1.1\r\nHost: ${hostname}\r\nUser-Agent: project-shelf-access-check\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
    });
    const done = () => { socket.destroy(); resolve(text); };
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => { text += chunk; if (text.includes('\r\n\r\n') || text.length > 16384) done(); });
    socket.on('timeout', done); socket.on('error', done); socket.on('close', done);
  });
  const status = Number(head.match(/^HTTP\/1\.[01] (\d{3})/)?.[1]);
  const location = head.match(/\r\nlocation: *([^\r\n]+)/i)?.[1] ?? '';
  return status >= 300 && status < 400 && /^https:\/\/[^/]+\.cloudflareaccess\.com\/cdn-cgi\/access\/login\//.test(location);
}

/** What a tunnel key points at right now; null when its project or preview is gone. */
export type TunnelTarget = { port: number | null; rules: string[] } | null;

export type TunnelKind = 'project' | 'agent';
/** Resolves a project or agent preview id to its current tunnel target. */
export type TunnelTargets = Record<TunnelKind, (id: string) => TunnelTarget>;

export const projectTunnel = (id: string) => `project:${id}`;
export const agentTunnel = (id: string) => `agent:${id}`;
/** Inverse of `projectTunnel`/`agentTunnel`; the id is everything after the first `:`. Null for any other key. */
export function parseTunnelKey(key: string): { kind: TunnelKind; id: string } | null {
  const colon = key.indexOf(':');
  if (colon < 0) return null;
  const kind = key.slice(0, colon);
  return kind === 'project' || kind === 'agent' ? { kind, id: key.slice(colon + 1) } : null;
}
const sameRules = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(rule => b.includes(rule));

function normalizeRules(rules: readonly string[]): string[] {
  const normalized = [...new Set(rules.map(rule => tunnelAccessRule(rule)))];
  if (normalized.some(rule => rule === null) || normalized.length > MAX_TUNNEL_ALLOWED_EMAILS) throw new ApiError(400, 'Tunnel access must be email addresses or *@domain rules');
  return normalized as string[];
}

/**
 * Persistent Cloudflare tunnel hostnames. The panel owns one named tunnel; each project or agent
 * preview gets a stable `<three-words>` hostname routed to its local port, a proxied DNS record,
 * and (unless public) a Cloudflare Access application. Everything is stored in SQLite and
 * reconciled with Cloudflare at startup, and cloudflared runs outside the panel process, so open
 * tunnels survive process exits, restarts and panel restarts. Only an explicit close (or deleting
 * the registration) removes one.
 */
export class TunnelManager {
  private rows = new Map<string, TunnelRow>();
  private starting = new Set<string>();
  /** Keys whose new Access app is not enforced yet: their route answers 503 instead of reaching the port. */
  private guarded = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private api: CloudflareApi | null;
  private tunnelId: string | null = null;
  private token: string | null = null;
  private closed = false;
  private restoreTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly readyTimeoutMs: number;
  private readonly pollMs: number;
  private readonly maxTunnels: number;
  private readonly accessTimeoutMs: number;
  private readonly accessRetryMs: number;
  private readonly accessRetryWindowMs: number;
  /** Resolve a project or preview id to its current port and effective access. Set by the app. */
  targets: TunnelTargets = { project: () => null, agent: () => null };
  private readonly persisted: TunnelStore;

  /** A key's current target; null when it is unparseable or its project or preview is gone. */
  private target(key: string): TunnelTarget {
    const parsed = parseTunnelKey(key);
    return parsed ? this.targets[parsed.kind](parsed.id) : null;
  }

  constructor(private store: Store, private options: TunnelOptions = {}) {
    this.api = options.cloudflare ? new CloudflareApi(options.cloudflare) : null;
    if (this.api && !options.connector) throw new Error('A tunnel connector is required with a Cloudflare config');
    this.readyTimeoutMs = options.readyTimeoutMs ?? 45000;
    this.pollMs = options.pollMs ?? 1000;
    this.maxTunnels = options.maxTunnels ?? 25;
    this.accessTimeoutMs = options.accessTimeoutMs ?? 120000;
    this.accessRetryMs = options.accessRetryMs ?? 20000;
    this.accessRetryWindowMs = options.accessRetryWindowMs ?? 300000;
    this.persisted = store.tunnelStore;
    for (const row of this.persisted.load()) this.rows.set(row.key, row);
  }

  get configured() { return this.api !== null; }

  get(key: string): TunnelState | null {
    const row = this.rows.get(key);
    if (!row?.open) return null;
    // A fresh hostname is not published until it is ready: a lookup before its DNS record exists
    // would be cached as nonexistent by the visitor's resolver.
    return { status: this.starting.has(key) || this.guarded.has(key) ? 'starting' : 'running', url: this.starting.has(key) ? null : `https://${row.hostname}`, startedAt: row.startedAt ?? '',
      allowedEmails: [...row.allowedEmails], ...(row.port !== null ? { port: row.port } : {}), ...(row.error ? { error: row.error } : {}) };
  }

  /** Every open tunnel's key. */
  openKeys(): string[] { return [...this.rows.values()].filter(row => row.open).map(row => row.key); }

  private save(row: TunnelRow) {
    this.persisted.save(row);
    this.rows.set(row.key, row);
  }
  private remove(key: string) {
    this.persisted.remove(key);
    this.rows.delete(key);
  }

  /** Runs Cloudflare mutations one at a time: the route list is replaced as a whole. */
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.queue.catch(() => {}).then(operation);
    this.queue = pending;
    return pending;
  }
  /** Resolves once queued Cloudflare work is done. */
  idle(): Promise<void> { return this.queue.then(() => {}, () => {}); }

  private require(): CloudflareApi {
    if (this.closed) throw new ApiError(503, 'The server is shutting down');
    if (!this.api) throw new ApiError(503, 'Cloudflare tunnels are not configured on this server: add ~/.config/project-shelf/cloudflare.json');
    return this.api;
  }

  private hostnameFor(name: string) { return this.api!.config.hostname.replace('{name}', name); }
  private cname() { return `${this.tunnelId}.cfargotunnel.com`; }

  private async identity(verify = false): Promise<string> {
    const api = this.api!;
    const name = api.config.tunnelName ?? 'project-shelf';
    if (!this.tunnelId) {
      const saved = this.store.getValue<{ id: string; name: string; accountId: string }>('cloudflareTunnel');
      if (saved && saved.name === name && saved.accountId === api.config.accountId) this.tunnelId = saved.id;
    }
    if (this.tunnelId && (!verify || await api.tunnelExists(this.tunnelId))) return this.tunnelId;
    this.tunnelId = await api.ensureTunnel(name);
    this.token = null;
    this.store.setValue('cloudflareTunnel', { id: this.tunnelId, name, accountId: api.config.accountId });
    return this.tunnelId;
  }

  private async connect(): Promise<void> {
    this.token ??= await this.api!.tunnelToken(this.tunnelId!);
    await this.options.connector!.ensure(this.token);
  }

  private async routes(): Promise<void> {
    await this.api!.setIngress(this.tunnelId!, [...this.rows.values()].filter(row => row.open && row.port !== null)
      .map(row => ({ hostname: row.hostname, port: this.guarded.has(row.key) ? null : row.port! })));
  }

  private async ensureDns(row: TunnelRow): Promise<void> {
    const api = this.api!;
    const found = await api.findDns(row.hostname);
    if (found?.type === 'CNAME' && found.content === this.cname()) { row.dnsRecordId = found.id; return; }
    if (found && found.id !== row.dnsRecordId) throw new ApiError(409, `${row.hostname} already has a DNS record that Project Shelf did not create`);
    if (found) await api.deleteDns(found.id); // Ours, but for a tunnel that was replaced.
    row.dnsRecordId = (await api.createCname(row.hostname, this.cname())).id;
  }

  /** Makes Cloudflare Access match `rules`: an app with that allow-list, or no app at all when public. */
  private async applyAccess(row: TunnelRow, rules: string[]): Promise<void> {
    const api = this.api!;
    if (rules.length) {
      const updated = row.accessAppId ? await api.updateAccessApp(row.accessAppId, row.hostname, rules) : null;
      if (!updated) {
        // Adopt an app left behind by an interrupted open instead of creating a duplicate.
        const [existing, ...extra] = await api.findAccessApps(row.hostname);
        for (const app of extra) await api.deleteAccessApp(app.id);
        const adopted = existing ? (await api.updateAccessApp(existing.id, row.hostname, rules))?.id : undefined;
        // A new app is not enforced at once: keep the hostname away from the port until it is.
        if (!adopted) this.guarded.add(row.key);
        row.accessAppId = adopted ?? (await api.createAccessApp(row.hostname, rules)).id;
      }
    } else {
      this.guarded.delete(row.key);
      if (row.accessAppId) await api.deleteAccessApp(row.accessAppId);
      for (const app of await api.findAccessApps(row.hostname)) await api.deleteAccessApp(app.id);
      row.accessAppId = null;
    }
    row.allowedEmails = [...rules];
  }

  /** Removes the hostname from DNS first (unreachable at once), then its route, then its Access app. */
  private async teardown(row: TunnelRow): Promise<void> {
    const api = this.api!;
    const dns = await api.findDns(row.hostname);
    if (dns && (dns.id === row.dnsRecordId || (dns.type === 'CNAME' && dns.content === this.cname()))) await api.deleteDns(dns.id);
    row.dnsRecordId = null;
    const wasOpen = row.open;
    row.open = false;
    try { if (this.tunnelId) await this.routes(); }
    catch (error) { row.open = wasOpen; throw error; }
    if (row.accessAppId) await api.deleteAccessApp(row.accessAppId);
    for (const app of await api.findAccessApps(row.hostname)) await api.deleteAccessApp(app.id);
    row.accessAppId = null;
    row.allowedEmails = [];
    this.guarded.delete(row.key);
  }

  /**
   * Waits until Cloudflare Access guards a newly protected hostname, then routes it to its port.
   * On timeout it stays guarded (503) with an error and keeps checking in the background for
   * `accessRetryWindowMs`; opening again retries at any time.
   */
  private async release(key: string): Promise<void> {
    const row = this.rows.get(key);
    if (!row?.open || !this.guarded.has(key)) return;
    const result = await this.awaitAccess(key, this.accessTimeoutMs, Math.max(this.pollMs, 20) * 2);
    if (result === 'enforced') return this.unguard(key);
    if (result === 'gone') return;
    const retry = this.accessRetryWindowMs > 0;
    row.error = `Cloudflare Access did not start protecting ${row.hostname} within ${seconds(this.accessTimeoutMs)}, so it answers 503 for now. ${retry ? `Project Shelf keeps checking every ${seconds(this.accessRetryMs)} for ${seconds(this.accessRetryWindowMs)}; apply access to check again after that.` : 'Apply access to check again.'}`;
    this.save(row);
    if (retry) this.retryAccessLater(key);
    throw new ApiError(504, row.error);
  }

  /** Polls the Access probe until it passes, the key stops being guarded, or `timeoutMs` passes. */
  private async awaitAccess(key: string, timeoutMs: number, intervalMs: number): Promise<'enforced' | 'gone' | 'timeout'> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const row = this.rows.get(key);
      if (this.closed || !row?.open || !this.guarded.has(key)) return 'gone';
      if (await (this.options.accessProbe ?? accessEnforced)(row.hostname)) return 'enforced';
      if (Date.now() >= deadline) return 'timeout';
      // Unref'd: a pending background check must not hold up panel shutdown.
      await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, Math.max(deadline - Date.now(), 0))).unref());
    }
  }

  /** Routes a guarded hostname to its port once Access applies. */
  private async unguard(key: string): Promise<void> {
    await this.serial(async () => {
      if (!this.guarded.delete(key) || !this.rows.get(key)?.open) return;
      await this.routes();
      const current = this.rows.get(key)!;
      if (current.error?.startsWith('Cloudflare Access did not start')) { delete current.error; this.save(current); }
    });
  }

  /** Background checks after `release` timed out, so a slow Access app recovers without a manual retry. */
  private accessRetries = new Set<string>();
  private retryAccessLater(key: string) {
    if (this.accessRetries.has(key)) return;
    this.accessRetries.add(key);
    void this.awaitAccess(key, this.accessRetryWindowMs, this.accessRetryMs)
      .then(async result => {
        if (result === 'enforced') return this.unguard(key);
        const row = this.rows.get(key);
        if (result === 'timeout' && row?.open && this.guarded.has(key)) {
          row.error = `Cloudflare Access did not start protecting ${row.hostname} within ${seconds(this.accessTimeoutMs + this.accessRetryWindowMs)}, so it answers 503. Apply access to check again.`;
          this.save(row);
        }
      })
      .catch(error => console.warn(`Tunnel ${key} stays guarded: ${errorMessage(error)}`))
      .finally(() => this.accessRetries.delete(key));
  }
  /** `release` in the background, for changes that should not wait for Cloudflare Access. */
  private releasing = new Set<string>();
  private releaseLater(key: string) {
    if (this.releasing.has(key)) return;
    this.releasing.add(key);
    void this.release(key).catch(error => console.warn(`Tunnel ${key} stays guarded: ${errorMessage(error)}`)).finally(() => this.releasing.delete(key));
  }

  private async uniqueName(): Promise<string> {
    const taken = new Set([...this.rows.values()].map(row => row.name));
    for (let attempt = 0; attempt < 20; attempt++) {
      const name = tunnelName();
      if (taken.has(name)) continue;
      if (await this.api!.findDns(this.hostnameFor(name))) continue;
      return name;
    }
    throw new ApiError(500, 'Could not find an unused tunnel name');
  }

  /**
   * Opens a key's tunnel to `port`, or, when it is already open, applies the current port and
   * access to it. Resolves once Cloudflare routes traffic to the connector. The hostname is the
   * one this key always had, so a closed and reopened tunnel keeps its link.
   */
  open(key: string, port: number, rules: readonly string[] = []): Promise<TunnelState> {
    const api = this.require();
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ApiError(400, 'A tunnel needs a local port from 1 to 65535');
    const access = normalizeRules(rules);
    const existing = this.rows.get(key);
    if (!existing?.open && this.openKeys().length >= this.maxTunnels) throw new ApiError(429, `At most ${this.maxTunnels} Cloudflare tunnels can be open at once`);
    if (!existing?.open) this.starting.add(key);
    return this.serial(async () => {
      let row = this.rows.get(key);
      const wasOpen = Boolean(row?.open);
      try {
        if (!wasOpen && this.openKeys().length >= this.maxTunnels) throw new ApiError(429, `At most ${this.maxTunnels} Cloudflare tunnels can be open at once`);
        await this.identity();
        if (!row) {
          const name = await this.uniqueName();
          row = { key, name, hostname: this.hostnameFor(name), open: false, port: null, allowedEmails: [], accessAppId: null, dnsRecordId: null, startedAt: null };
        }
        // The hostname pattern may have changed since the name was reserved.
        if (!wasOpen) row.hostname = this.hostnameFor(row.name);
        // Access first, so the hostname is never reachable without the policy it should have.
        if (!wasOpen || !sameRules(row.allowedEmails, access)) await this.applyAccess(row, access);
        const moved = row.port !== port;
        row.port = port;
        row.startedAt = wasOpen ? row.startedAt : new Date().toISOString();
        row.open = true;
        delete row.error;
        // Saved before routing: a crash from here on is finished by the next startup's reconcile.
        this.save(row);
        if (!wasOpen || moved || this.guarded.has(key)) await this.routes();
        await this.ensureDns(row);
        this.save(row);
        await this.connect();
      } catch (error) {
        if (row && !wasOpen) {
          try { await this.teardown(row); } catch (cleanup) { console.warn(`Could not undo a failed tunnel open for ${key}: ${errorMessage(cleanup)}`); }
          row.open = false;
          this.save(row);
        } else if (row) { row.error = errorMessage(error); this.save(row); }
        this.starting.delete(key);
        throw error;
      }
    }).then(async () => {
      try { await this.connected(); await this.release(key); }
      finally { this.starting.delete(key); }
      const state = this.get(key);
      if (!state) throw new ApiError(409, 'The tunnel was closed before it was ready');
      return state;
    });
  }

  private async connected(): Promise<void> {
    const deadline = Date.now() + this.readyTimeoutMs;
    while (await this.api!.connections(this.tunnelId!) === 0) {
      if (Date.now() >= deadline) throw new ApiError(504, `The Cloudflare connector did not connect within ${Math.round(this.readyTimeoutMs / 1000)} seconds. The tunnel stays open and starts working once it connects; check its journal (journalctl --user -u 'project-shelf-cloudflared*').`);
      await Bun.sleep(this.pollMs);
    }
  }

  /** Explicitly closes a tunnel. Its name stays reserved for the key. Repeated calls are safe. */
  close(key: string): Promise<void> {
    const row = this.rows.get(key);
    if (!row?.open) return Promise.resolve();
    this.require();
    return this.serial(async () => {
      const current = this.rows.get(key);
      if (!current?.open) return;
      await this.identity();
      try { await this.teardown(current); }
      catch (error) { current.error = `Closing failed: ${errorMessage(error)}`; this.save(current); throw error; }
      delete current.error;
      current.startedAt = null;
      this.save(current);
      if (!this.openKeys().length) await this.options.connector!.stop();
    });
  }

  /** Closes a key's tunnel and releases its name, for a deleted project or preview. */
  async forget(key: string): Promise<void> {
    const row = this.rows.get(key);
    if (!row) return;
    if (row.open && !this.api) {
      console.warn(`Forgetting tunnel ${row.hostname} without Cloudflare access; remove its DNS record and Access app by hand`);
    } else if (row.open) await this.close(key);
    this.remove(key);
  }

  /**
   * Applies each open tunnel's current port and effective access (after a project, folder or
   * Settings change) and removes tunnels whose registration is gone. Failures are kept on the
   * tunnel as `error` and retried at the next sync.
   */
  sync(): Promise<void> {
    if (!this.api || this.closed || !this.openKeys().length) return Promise.resolve();
    return this.serial(async () => {
      let rerouted = false;
      for (const key of this.openKeys()) {
        const row = this.rows.get(key)!;
        try {
          const target = this.target(key);
          if (!target) {
            await this.identity();
            await this.teardown(row);
            this.remove(key);
            console.log(`Closed Cloudflare tunnel ${row.hostname}: ${key} no longer exists`);
            continue;
          }
          const rules = normalizeRules(target.rules);
          if (!sameRules(rules, row.allowedEmails)) {
            await this.identity();
            const guarded = this.guarded.has(key);
            await this.applyAccess(row, rules);
            if (this.guarded.has(key) !== guarded) rerouted = true;
          }
          if (target.port !== null && target.port !== row.port) { row.port = target.port; rerouted = true; }
          delete row.error;
        } catch (error) {
          row.error = errorMessage(error);
          console.warn(`Could not update Cloudflare tunnel ${row.hostname}: ${row.error}`);
        }
        this.save(row);
      }
      if (rerouted) {
        try { await this.identity(); await this.routes(); }
        catch (error) { console.warn(`Could not update Cloudflare tunnel routes: ${errorMessage(error)}`); }
      }
      for (const key of this.guarded) this.releaseLater(key);
    }).catch(error => console.warn(`Tunnel sync failed: ${errorMessage(error)}`));
  }

  /**
   * Brings Cloudflare in line with the database at startup: the named tunnel exists, every open
   * tunnel has its route, DNS record and access, and the connector runs (or stops when nothing is
   * open). Never throws; problems are logged and kept on the affected tunnel.
   */
  reconcile(): Promise<void> {
    return this.restore(this.options.restoreRetryMs ?? 5000);
  }

  /**
   * One restore attempt. When Cloudflare cannot be reached (typically right after a reboot, before
   * the network is up), it is retried with a doubling delay until it succeeds or the panel shuts down,
   * so open tunnels never stay without a connector.
   */
  private restore(retryMs: number): Promise<void> {
    if (!this.api || this.closed) return Promise.resolve();
    if (this.restoreTimer) { clearTimeout(this.restoreTimer); this.restoreTimer = null; }
    return this.serial(async () => {
      const open = this.openKeys();
      if (!open.length) { await this.options.connector!.stop(); return; }
      await this.identity(true);
      for (const key of open) {
        const row = this.rows.get(key)!;
        try {
          const target = this.target(key);
          if (!target) { await this.teardown(row); this.remove(key); console.log(`Closed Cloudflare tunnel ${row.hostname}: ${key} no longer exists`); continue; }
          if (target.port !== null) row.port = target.port;
          const rules = normalizeRules(target.rules);
          await this.applyAccess(row, rules);
          await this.ensureDns(row);
          delete row.error;
        } catch (error) { row.error = errorMessage(error); console.warn(`Could not restore Cloudflare tunnel ${row.hostname}: ${row.error}`); }
        this.save(row);
      }
      await this.routes();
      if (this.openKeys().length) await this.connect();
      else await this.options.connector!.stop();
      for (const key of this.guarded) this.releaseLater(key);
    }).catch(error => {
      if (this.closed) return;
      const maxMs = this.options.restoreRetryMaxMs ?? 300000;
      console.warn(`Could not restore Cloudflare tunnels (retrying in ${Math.round(retryMs / 1000)}s): ${errorMessage(error)}`);
      this.restoreTimer = setTimeout(() => { this.restoreTimer = null; void this.restore(Math.min(retryMs * 2, maxMs)); }, retryMs);
    });
  }

  /** Panel shutdown: finish queued work. Tunnels and the connector keep running. */
  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.restoreTimer) { clearTimeout(this.restoreTimer); this.restoreTimer = null; }
    await this.idle();
  }
}
