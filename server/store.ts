import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Project, ProjectKind, Settings } from '../shared/types';
import { DEFAULT_HOSTNAMES } from '../shared/hostnames';
import { DEFAULT_SEARCH_ENGINE, isSearchEngine } from '../shared/search';
import { DEFAULT_HOSTNAME, DEFAULT_ROOTS } from './config';
import { AgentServerStore } from './agent-server-store';
import { storedMode } from './tunnel-access';
import { TunnelStore } from './tunnel-store';

/**
 * The server-computed tunnel access fields of a `Project` (effective access is computed into every
 * response, never stored). Clients may echo them back, so project input ignores them.
 */
export const PROJECT_ACCESS_FIELDS = ['tunnelAccess', 'tunnelAccessInherited', 'tunnelAccessPeers'] as const;
/** Every server-computed `Project` field: runtime state (refused on input) and the tunnel access fields. */
export const COMPUTED_PROJECT_FIELDS = ['runtime', ...PROJECT_ACCESS_FIELDS] as const;

/** A stored registration: no runtime state and none of the server-computed tunnel access fields. */
export type ProjectData = Omit<Project, typeof COMPUTED_PROJECT_FIELDS[number]>;

function readProject(row: { data: string }): ProjectData {
  // Existing registrations predate visibility preferences and tunnel access: visible, and
  // read (never rewritten) as `custom` when they saved a list, else `inherit`.
  const data = { hidden: false, ...JSON.parse(row.data) } as ProjectData;
  const list = Array.isArray(data.tunnelAllowedEmails) ? data.tunnelAllowedEmails.filter(rule => typeof rule === 'string') : [];
  const tunnelAccessMode = storedMode({ tunnelAccessMode: data.tunnelAccessMode, tunnelAllowedEmails: list });
  return { ...data, tunnelAccessMode, tunnelAllowedEmails: tunnelAccessMode === 'custom' ? list : [] };
}

function serialize(data: ProjectData): string {
  const stored: Record<string, unknown> = { ...data };
  for (const key of COMPUTED_PROJECT_FIELDS) delete stored[key];
  return JSON.stringify(stored);
}

/**
 * The `preferences` key/value table (JSON values): its only declaration and SQL. Store keeps
 * settings and orders here, DeviceAuth its `pairingRequired` flag; the `bun run pair` CLI reads
 * settings through it. Creating it is idempotent, so any of them may open the database first.
 */
export class Preferences {
  constructor(private readonly db: Database) {
    db.exec('CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  }

  get<T>(key: string): T | null {
    const row = this.db.query('SELECT value FROM preferences WHERE key = ?').get(key) as { value: string } | null;
    return row ? JSON.parse(row.value) as T : null;
  }

  set(key: string, value: unknown): void {
    this.db.query('INSERT INTO preferences(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }
}

/** Saved Settings, or null before a Store has initialised the database. Read-only. */
export function readSettings(preferences: Preferences): Settings | null {
  const settings = preferences.get<Settings>('settings');
  if (!settings) return null;
  // Older databases gain new defaults without rewriting other preferences.
  const tunnelAllowedEmails = Array.isArray(settings.tunnelAllowedEmails) ? settings.tunnelAllowedEmails.filter(rule => typeof rule === 'string') : [];
  return { ...settings, defaultSearchEngine: isSearchEngine(settings.defaultSearchEngine) ? settings.defaultSearchEngine : DEFAULT_SEARCH_ENGINE, tunnelAllowedEmails };
}

/**
 * Opens the panel database with its connection pragmas (WAL, busy timeout, foreign keys): the one
 * place that does, shared by Store and the `bun run pair` CLI. No tables, directories or settings.
 */
export function openPanelDatabase(filename: string): Database {
  const db = new Database(filename, { create: true, strict: true });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  return db;
}

/**
 * Owns the panel database: opens it, keeps the `projects` table and preferences, and hands out the
 * repositories that own the other tables. Each repository is created (and creates its tables) on
 * first use, by the service that needs it.
 */
export class Store {
  private readonly db: Database;
  private readonly preferences: Preferences;
  private tunnelRows?: TunnelStore;
  private agentServerRows?: AgentServerStore;

  constructor(filename: string, initialSettings: Partial<Settings> = {}) {
    if (filename !== ':memory:') mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
    this.db = openPanelDatabase(filename);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        directory TEXT NOT NULL,
        url TEXT NOT NULL,
        kind TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS projects_directory ON projects(directory);
      CREATE INDEX IF NOT EXISTS projects_url ON projects(url);
    `);
    this.preferences = new Preferences(this.db);
    if (!this.getValue('settings')) {
      this.setValue('settings', {
        roots: [...DEFAULT_ROOTS], hostnames: [...DEFAULT_HOSTNAMES], defaultHostname: DEFAULT_HOSTNAME,
        defaultSearchEngine: DEFAULT_SEARCH_ENGINE, lastScanAt: null, ...initialSettings,
      } satisfies Settings);
    }
  }

  /**
   * The open SQLite handle, for the composition root to give DeviceAuth (which owns its tables) and
   * for tests that seed legacy rows. Every other table is reached through Store or its repositories.
   */
  get database(): Database { return this.db; }

  /** The `tunnels` table, for TunnelManager. */
  get tunnelStore(): TunnelStore { return this.tunnelRows ??= new TunnelStore(this.db); }

  /** The `agent_servers` and `agent_server_requests` tables, for AgentServers. */
  get agentServerStore(): AgentServerStore { return this.agentServerRows ??= new AgentServerStore(this.db); }

  list(): ProjectData[] {
    const projects = (this.db.query('SELECT data FROM projects ORDER BY rowid').all() as { data: string }[])
      .map(readProject);
    const order = this.getValue<Partial<Record<ProjectKind, string[]>>>('destinationOrder') ?? {};
    const ranks = {
      project: new Map((order.project ?? []).map((id, index) => [id, index])),
      service: new Map((order.service ?? []).map((id, index) => [id, index])),
    };
    return projects.sort((a, b) => a.kind.localeCompare(b.kind)
      || (ranks[a.kind].get(a.id) ?? Infinity) - (ranks[b.kind].get(b.id) ?? Infinity)
      || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  /** The current ids of one kind, in shelf order (as `list` returns them). */
  orderedIds(kind: ProjectKind): string[] {
    return this.list().filter(project => project.kind === kind).map(project => project.id);
  }

  /** Saves the shelf order of one kind; the caller decides whether `ids` may replace the current order. */
  setOrder(kind: ProjectKind, ids: string[]): void {
    const order = this.getValue<Partial<Record<ProjectKind, string[]>>>('destinationOrder') ?? {};
    this.setValue('destinationOrder', { ...order, [kind]: ids });
  }

  get(id: string): ProjectData | null {
    const row = this.db.query('SELECT data FROM projects WHERE id = ?').get(id) as { data: string } | null;
    return row ? readProject(row) : null;
  }

  byDirectory(directory: string): ProjectData | null {
    const row = this.db.query("SELECT data FROM projects WHERE directory = ? AND kind = 'project' LIMIT 1").get(directory) as { data: string } | null;
    return row ? readProject(row) : null;
  }

  byUrl(url: string): ProjectData | null {
    const row = this.db.query('SELECT data FROM projects WHERE url = ? LIMIT 1').get(url) as { data: string } | null;
    return row ? readProject(row) : null;
  }

  insert(data: ProjectData): ProjectData {
    this.db.query('INSERT INTO projects (id, directory, url, kind, data) VALUES (?, ?, ?, ?, ?)')
      .run(data.id, data.directory, data.url, data.kind, serialize(data));
    return data;
  }

  update(data: ProjectData): ProjectData {
    this.db.query('UPDATE projects SET directory = ?, url = ?, kind = ?, data = ? WHERE id = ?')
      .run(data.directory, data.url, data.kind, serialize(data), data.id);
    return data;
  }

  remove(id: string): void {
    this.db.query('DELETE FROM projects WHERE id = ?').run(id);
  }

  getValue<T>(key: string): T | null {
    return this.preferences.get<T>(key);
  }

  setValue(key: string, value: unknown): void {
    this.preferences.set(key, value);
  }

  settings(): Settings {
    return readSettings(this.preferences)!;
  }

  close(): void {
    this.db.close();
  }
}
