import type { Database } from 'bun:sqlite';

/**
 * A preview's persisted row (the JSON in `agent_servers.data`). Server-only: responses are built
 * from it by `agentServerView` in agent-servers.ts.
 */
export interface AgentServerRecord {
  id: string;
  machineId: string;
  name: string;
  cwd: string;
  command: string;
  port: number;
  unit: string;
  createdAt: string;
  requestKey: string;
  /** T3 Code thread that started the preview. Absent on records created before thread ownership. */
  threadId?: string;
  launchError?: string;
  /** Set when a user or agent stopped the preview on purpose (POST /api/agent-servers/:id/stop, MCP `stop`); cleared by restart. */
  stoppedAt?: string;
}

/**
 * The `agent_servers` records and the `agent_server_requests` idempotency ledger: their only
 * declaration and SQL. Creating them is idempotent. The unique port index also reserves preview
 * ports across processes.
 */
export class AgentServerStore {
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_servers (
      id TEXT PRIMARY KEY, request_key TEXT UNIQUE NOT NULL, port INTEGER UNIQUE NOT NULL, data TEXT NOT NULL
    ); CREATE TABLE IF NOT EXISTS agent_server_requests (request_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);`);
  }

  records(): AgentServerRecord[] {
    return (this.db.query('SELECT data FROM agent_servers ORDER BY rowid').all() as { data: string }[]).map(row => JSON.parse(row.data));
  }

  /** The request ledger entry for an idempotency key; it outlives the record it created. */
  request(key: string): { fingerprint: string; deleted: number } | null {
    return this.db.query('SELECT fingerprint, deleted FROM agent_server_requests WHERE request_key = ?').get(key) as { fingerprint: string; deleted: number } | null;
  }

  /** Inserts a new record and its request entry in one transaction. */
  insert(record: AgentServerRecord, fingerprint: string): void {
    this.db.transaction(() => {
      this.db.query('INSERT INTO agent_servers VALUES (?, ?, ?, ?)').run(record.id, record.requestKey, record.port, JSON.stringify(record));
      this.db.query('INSERT INTO agent_server_requests VALUES (?, ?, 0)').run(record.requestKey, fingerprint);
    })();
  }

  save(record: AgentServerRecord): void {
    this.db.query('UPDATE agent_servers SET data = ? WHERE id = ?').run(JSON.stringify(record), record.id);
  }

  /** Removes a record and marks its request deleted, so the same request never recreates it. */
  remove(record: AgentServerRecord): void {
    this.db.transaction(() => {
      this.db.query('UPDATE agent_server_requests SET deleted = 1 WHERE request_key = ?').run(record.requestKey);
      this.db.query('DELETE FROM agent_servers WHERE id = ?').run(record.id);
    })();
  }
}
