import type { Project, ProjectKind, RunMode, Settings, ScanResult, LogoFile, LogLine } from '../shared/types';
import { shelfPlatform } from './platform';
import type { AgentServer } from '../shared/agent-servers';
import type { TunnelState } from '../shared/tunnels';
import type { RuntimeTargetsResponse } from '../shared/runtime-targets';
import { UNPAIRED_CODE, type AuthStatus, type DeviceSession, type PairingCode } from '../shared/auth';

/** A non-2xx API answer. `code` is the server's machine-readable reason, when it sends one. */
export class ApiRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}
/** Fired on window when any request is refused because this browser is not paired. */
export const UNPAIRED_EVENT = 'shelf:unpaired';
export const isUnpaired = (error: unknown) => error instanceof ApiRequestError && error.code === UNPAIRED_CODE;

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const options: RequestInit = {
    ...init,
    cache: 'no-store',
    signal: AbortSignal.any([...(init.signal ? [init.signal] : []), AbortSignal.timeout(!init.method || init.method === 'GET' ? 8000 : 60000)]),
    headers: { 'Content-Type': 'application/json', ...init.headers },
  };
  const transport = shelfPlatform().request;
  const response = await (transport ? transport(path, options) : fetch(`/api${path}`, options));
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const code = typeof data?.code === 'string' ? data.code : undefined;
    if (response.status === 401 && code === UNPAIRED_CODE && typeof window !== 'undefined') window.dispatchEvent(new Event(UNPAIRED_EVENT));
    throw new ApiRequestError(data?.error || `Request failed (${response.status}).`, response.status, code);
  }
  if (data === null) throw new Error('The server returned an unexpected response. Please try again.');
  return data as T;
}

const body = (data: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(data) });
const idPath = (id: string) => `/projects/${encodeURIComponent(id)}`;

export const api = {
  authStatus: (signal?: AbortSignal) => request<AuthStatus>('/auth/status', { signal }),
  pair: (code: string, name?: string) => request<{ status: AuthStatus }>('/auth/pair', body({ code, ...(name ? { name } : {}) })),
  /** Turns pairing on by pairing this browser as the first device. */
  enablePairing: (name?: string) => request<{ status: AuthStatus }>('/auth/enable', body(name ? { name } : {})),
  createPairingCode: () => request<PairingCode>('/auth/codes', body({})),
  sessions: (signal?: AbortSignal) => request<{ sessions: DeviceSession[] }>('/auth/sessions', { signal }),
  renameSession: (id: string, name: string) => request<{ session: DeviceSession }>(`/auth/sessions/${encodeURIComponent(id)}`, { ...body({ name }), method: 'PATCH' }),
  revokeSession: (id: string) => request<{ ok: boolean }>(`/auth/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** Turns pairing off: every session and pending code is removed. */
  disablePairing: () => request<{ status: AuthStatus }>('/auth/sessions', { method: 'DELETE' }),
  agentServers: (signal?: AbortSignal) => request<{ servers: AgentServer[] }>('/agent-servers', { signal }),
  /** Stops the process tree and keeps the registration, port, and any open tunnel; restart runs it again. */
  stopAgentServer: (id: string) => request<{ server: AgentServer }>(`/agent-servers/${encodeURIComponent(id)}/stop`, body({})),
  /** Stops the preview, closes its tunnel, and deletes its registration. */
  removeAgentServer: (id: string) => request<{ ok: boolean }>(`/agent-servers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  agentLogs: (id: string, signal?: AbortSignal) => request<{ logs: string }>(`/agent-servers/${encodeURIComponent(id)}/logs`, { signal }),
  restartAgentServer: (id: string) => request<{ server: AgentServer }>(`/agent-servers/${encodeURIComponent(id)}/restart`, body({})),
  openAgentTunnel: (id: string) => request<{ tunnel: TunnelState }>(`/agent-servers/${encodeURIComponent(id)}/tunnel`, body({})),
  closeAgentTunnel: (id: string) => request<{ ok: boolean }>(`/agent-servers/${encodeURIComponent(id)}/tunnel`, { method: 'DELETE' }),
  projects: (signal?: AbortSignal) => request<{ projects: Project[] }>('/projects', { signal }),
  reorder: (kind: ProjectKind, ids: string[], previousIds: string[]) => request<{ projects: Project[] }>('/projects/reorder', body({ kind, ids, previousIds })),
  settings: (signal?: AbortSignal) => request<{ settings: Settings }>('/settings', { signal }),
  saveSettings: (settings: Partial<Settings>) => request<{ settings: Settings }>('/settings', { ...body(settings), method: 'PATCH' }),
  create: (project: Partial<Project>) => request<{ project: Project }>('/projects', body(project)),
  update: (id: string, project: Partial<Project>) => request<{ project: Project }>(idPath(id), { ...body(project), method: 'PATCH' }),
  remove: (id: string) => request<{ ok: boolean }>(idPath(id), { method: 'DELETE' }),
  start: (id: string, mode: RunMode) => request<{ project: Project }>(`${idPath(id)}/start`, body({ mode })),
  launch: (id: string, signal?: AbortSignal) => request<{ project: Project }>(`${idPath(id)}/launch`, { ...body({}), signal }),
  restartProject: (id: string, mode?: 'dev' | 'prod') => request<{ project: Project }>(`${idPath(id)}/restart`, body(mode ? { mode } : {})),
  runtimeTargets: (pageUrl: string, signal?: AbortSignal) => request<RuntimeTargetsResponse>(`/runtime-targets?url=${encodeURIComponent(pageUrl)}`, { signal }),
  stop: (id: string) => request<{ project: Project }>(`${idPath(id)}/stop`, body({})),
  openTunnel: (id: string) => request<{ project: Project; tunnel: TunnelState }>(`${idPath(id)}/tunnel`, body({})),
  closeTunnel: (id: string) => request<{ project: Project }>(`${idPath(id)}/tunnel`, { method: 'DELETE' }),
  duplicate: (id: string, data: { name: string; directory?: string; copyFiles: boolean }) => request<{ project: Project }>(`${idPath(id)}/duplicate`, body(data)),
  logos: (id: string) => request<{ logos: LogoFile[] }>(`${idPath(id)}/logos`),
  logs: (id: string) => request<{ logs: LogLine[] }>(`${idPath(id)}/logs`),
  scan: () => request<ScanResult>('/scan', body({})),
  importBookmarks: (html: string, localOnly: boolean) => request<{ added: number; skipped: number }>('/bookmarks/import', body({ html, localOnly })),
};

export function projectUrl(project: Project): string {
  const original = project.url || (project.port ? `http://localhost:${project.port}` : '');
  if (!original) return '';
  try {
    const url = new URL(original);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    if (project.hostname) url.hostname = project.hostname;
    return url.toString();
  } catch { return ''; }
}

export function urlLabel(project: Project): string {
  const value = projectUrl(project);
  if (!value) return 'No address configured';
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  } catch { return value; }
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

export function isActive(project: Project) {
  return ['running', 'starting', 'stopping'].includes(project.runtime.status);
}

export function sourceLabel(source: string) {
  if (!source) return 'Manually added';
  if (source === 'manual') return 'Manually added';
  if (/bookmark/i.test(source)) return 'Services';
  if (/nightly/i.test(source)) return 'T3 Nightly';
  if (/\.t3\/|^t3$/i.test(source)) return 'T3 projects';
  if (/workspace/i.test(source)) return 'Workspace';
  if (source === 'scan') return 'Discovered';
  return source.split('/').filter(Boolean).pop() || source;
}
