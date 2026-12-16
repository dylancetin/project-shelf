import type { Database } from 'bun:sqlite';

/** One persisted tunnel hostname, keyed by `project:<id>` or `agent:<id>`. */
export interface TunnelRow {
  key: string;
  /** Three words, reserved for this key for as long as its registration exists. */
  name: string;
  hostname: string;
  open: boolean;
  port: number | null;
  /** Access rules currently applied in Cloudflare (empty: public). */
  allowedEmails: string[];
  accessAppId: string | null;
  dnsRecordId: string | null;
  startedAt: string | null;
  error?: string;
}

/** The `tunnels` table: its only declaration and SQL. Creating it is idempotent. */
export class TunnelStore {
  constructor(private readonly db: Database) {
    db.exec('CREATE TABLE IF NOT EXISTS tunnels (key TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, data TEXT NOT NULL)');
  }

  load(): TunnelRow[] {
    return (this.db.query('SELECT key, data FROM tunnels').all() as { key: string; data: string }[])
      .map(row => ({ ...JSON.parse(row.data), key: row.key }));
  }

  save(row: TunnelRow): void {
    const { key, ...data } = row;
    this.db.query('INSERT INTO tunnels (key, name, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET name = excluded.name, data = excluded.data').run(key, row.name, JSON.stringify(data));
  }

  remove(key: string): void {
    this.db.query('DELETE FROM tunnels WHERE key = ?').run(key);
  }
}
