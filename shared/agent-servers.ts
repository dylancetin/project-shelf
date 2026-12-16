import type { TunnelAccess, TunnelAccessRef, TunnelState } from './tunnels';

/**
 * `snoozed`: a future wake time is set (this outranks settled); `missing`: the thread row is gone;
 * `unavailable`: T3 Code's state could not be read. None of these removes the preview.
 */
export type AgentServerThreadStatus = 'active' | 'snoozed' | 'settled' | 'archived' | 'deleted' | 'missing' | 'unavailable';

export interface AgentServerThread {
  /** Thread that started the preview (its T3CODE_THREAD_ID). */
  id: string;
  /** Top-level thread whose state controls automatic removal: subagent threads resolve to their parent. */
  rootId: string | null;
  title: string | null;
  status: AgentServerThreadStatus;
  /** T3 Code desktop deep link to the top-level thread. */
  link: string | null;
}

/**
 * The wire shape of an agent preview (GET /api/agent-servers, add/stop/restart, MCP tools and
 * `shelf://agent-servers`). Declared on its own: the server's storage row is mapped into it
 * field by field (`agentServerView` in server/agent-servers.ts), so a storage change never
 * changes the API silently.
 */
export interface AgentServer {
  id: string;
  /** Kept for API compatibility: the panel installation that owns the preview. */
  machineId: string;
  name: string;
  cwd: string;
  command: string;
  port: number;
  /** Kept for API compatibility: the preview's systemd user unit. */
  unit: string;
  createdAt: string;
  /** Kept for API compatibility: the idempotency ledger key that created the preview. */
  requestKey: string;
  /** T3 Code thread that started the preview. Absent on previews created before thread ownership. */
  threadId?: string;
  launchError?: string;
  /** Set when a user or agent stopped the preview on purpose; cleared by restart. */
  stoppedAt?: string;
  machine: string;
  pid: number | null;
  status: 'starting' | 'running' | 'stopping' | 'stopped' | 'failed' | 'unknown';
  ready: boolean;
  url: string;
  logsUrl: string;
  diagnostic: string;
  thread: AgentServerThread | null;
  /** Open persistent Cloudflare tunnel to this preview's port (it stays open until the user closes it). */
  tunnel: TunnelState | null;
  /** Effective access a tunnel opened now would get (resolved from the preview's folder layers, then Settings). */
  tunnelAccess: TunnelAccess;
  /** Deepest registered project containing the preview (directly or via its Git worktree's main checkout), for Manage links. */
  owner: TunnelAccessRef | null;
}

export interface AddAgentServer {
  name: string;
  cwd: string;
  command: string;
  /** The caller's T3CODE_THREAD_ID. */
  threadId: string;
  idempotencyKey?: string;
}
