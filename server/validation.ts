import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { AddAgentServer } from '../shared/agent-servers';
import type { ProjectKind, RunMode, Settings } from '../shared/types';
import { remoteLogoUrl } from '../shared/logos';
import { isSearchEngine } from '../shared/search';
import { MAX_TUNNEL_ALLOWED_EMAILS, normalizeTunnelRules, TUNNEL_ACCESS_MODES, type TunnelAccessMode } from '../shared/tunnels';
import { DEFAULT_HOSTNAME } from './config';
import { ApiError } from './errors';
import { absolutePath, canonicalDirectory, safeRelative } from './paths';
import { PROJECT_ACCESS_FIELDS, type ProjectData } from './store';
import { serviceHostname } from '../shared/hostnames';

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, 'Expected a JSON object');
  return value as Record<string, unknown>;
}

export function text(value: unknown, field: string, max: number, allowEmpty = true): string {
  if (typeof value !== 'string' || value.includes('\0') || value.length > max || (!allowEmpty && !value.trim())) {
    throw new ApiError(400, `${field} must be ${allowEmpty ? '' : 'a nonempty '}string of at most ${max} characters`);
  }
  return value.trim();
}

export function hostname(value: unknown): string {
  const name = text(value, 'hostname', 253);
  if (!name) return '';
  try {
    if (/[\s/@?#\\%]/.test(name)) throw new Error();
    const parsed = new URL(`http://${name}`);
    if (parsed.port || parsed.pathname !== '/' || parsed.username || parsed.password || !parsed.hostname) throw new Error();
    if (!parsed.hostname.startsWith('[')) {
      const labels = parsed.hostname.replace(/\.$/, '').split('.');
      if (labels.some((label) => !/^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label))) throw new Error();
    }
    return parsed.hostname;
  } catch {
    throw new ApiError(400, 'hostname must be a hostname or IP address, without a scheme or port');
  }
}

export function canonicalUrl(value: unknown, allowEmpty = true): string {
  const input = text(value, 'url', 4096, allowEmpty);
  if (!input) return '';
  try {
    const url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) throw new Error();
    return url.href;
  } catch {
    throw new ApiError(400, 'url must be an http or https URL without embedded credentials');
  }
}

const PROJECT_FIELDS = new Set([
  'name', 'description', 'kind', 'directory', 'source', 'url', 'hostname', 'devCommand',
  'buildCommand', 'prodCommand', 'port', 'logo', 'favorite', 'hidden', 'tunnelAccessMode', 'tunnelAllowedEmails',
]);
// Server-computed fields that clients may echo back from a project they received; never stored.
// `runtime`, the other computed field, is refused as read-only.
const IGNORED_PROJECT_FIELDS: ReadonlySet<string> = new Set(PROJECT_ACCESS_FIELDS);

/** Validates and normalizes a list of tunnel access rules (deduplicated, at most 50). */
export function tunnelRulesInput(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_TUNNEL_ALLOWED_EMAILS) {
    throw new ApiError(400, `${field} must be an array of at most ${MAX_TUNNEL_ALLOWED_EMAILS} email addresses or *@domain rules`);
  }
  const { rules, invalid } = normalizeTunnelRules(value);
  if (invalid.length) throw new ApiError(400, `Tunnel access must be an email address or *@domain, not ${JSON.stringify(String(invalid[0]).slice(0, 80))}`);
  return rules;
}

/** The agent preview fields `AgentServers.add` stores, validated; the thread check stays in `add`. */
export type AgentServerInput = Omit<AddAgentServer, 'threadId'>;

/**
 * Validates an agent preview `add` request's fields. Its messages predate `text()` and
 * `canonicalDirectory()` and are kept as they are. Returns the trimmed name, the real
 * path of `cwd` and the command unchanged.
 */
export async function agentServerInput(input: AgentServerInput): Promise<AgentServerInput> {
  for (const [key, max] of [['name', 200], ['cwd', 4096], ['command', 16000]] as const) {
    if (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > max || input[key].includes('\0')) throw new ApiError(400, `Invalid ${key}`);
  }
  if (!path.isAbsolute(input.cwd)) throw new ApiError(400, 'cwd must be an absolute working directory (use the actual worktree)');
  const cwd = await realpath(input.cwd).catch(() => { throw new ApiError(400, 'cwd does not exist'); });
  if (!(await stat(cwd)).isDirectory()) throw new ApiError(400, 'cwd must be a directory');
  if (input.idempotencyKey !== undefined && (!/^[\w.:-]{1,200}$/.test(input.idempotencyKey))) throw new ApiError(400, 'Invalid idempotencyKey');
  return { name: input.name.trim(), cwd, command: input.command, ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }) };
}

export async function projectInput(value: unknown, settings: Settings, previous?: ProjectData): Promise<ProjectData> {
  const input = object(value);
  for (const key of Object.keys(input)) {
    if (!PROJECT_FIELDS.has(key) && !IGNORED_PROJECT_FIELDS.has(key)) throw new ApiError(400, `Unknown or read-only project field: ${key}`);
  }
  if (!previous && (input.name === undefined || input.kind === undefined)) throw new ApiError(400, 'name and kind are required');
  const now = new Date().toISOString();
  const result: ProjectData = previous ? { ...previous } : {
    id: crypto.randomUUID(), name: '', description: '', kind: 'project', directory: '', source: 'manual',
    url: '', hostname: settings.defaultHostname, devCommand: '', buildCommand: '', prodCommand: '',
    port: null, logo: '', favorite: false, hidden: false, tunnelAccessMode: 'inherit', tunnelAllowedEmails: [], createdAt: now, updatedAt: now,
  };
  for (const key of IGNORED_PROJECT_FIELDS) delete (result as Record<string, unknown>)[key];
  if (input.kind !== undefined) {
    if (input.kind !== 'project' && input.kind !== 'service') throw new ApiError(400, 'kind must be project or service');
    result.kind = input.kind;
  }
  for (const field of ['name', 'description', 'source', 'devCommand', 'buildCommand', 'prodCommand'] as const) {
    if (input[field] !== undefined) result[field] = text(input[field], field, field === 'name' ? 200 : 8192, field !== 'name');
  }
  if (input.hostname !== undefined) result.hostname = hostname(input.hostname);
  if (input.url !== undefined) result.url = canonicalUrl(input.url);
  if (input.directory !== undefined) {
    result.directory = input.directory === '' ? '' : await canonicalDirectory(input.directory);
  }
  if (input.port !== undefined) {
    if (input.port !== null && (typeof input.port !== 'number' || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535)) {
      throw new ApiError(400, 'port must be null or an integer from 1 to 65535');
    }
    result.port = input.port as number | null;
  }
  if (input.logo !== undefined) {
    result.logo = text(input.logo, 'logo', 4096);
    const remote = remoteLogoUrl(result.logo);
    if (remote) result.logo = remote;
    else if (/^[a-z][a-z\d+.-]*:/i.test(result.logo)) {
      throw new ApiError(400, 'logo must be an http or https image URL without embedded credentials, or a relative project image path');
    } else if (result.logo) safeRelative(result.logo);
  }
  for (const field of ['favorite', 'hidden'] as const) {
    if (input[field] !== undefined) {
      if (typeof input[field] !== 'boolean') throw new ApiError(400, `${field} must be a boolean`);
      result[field] = input[field];
    }
  }
  applyTunnelAccess(input, result);
  if (result.kind === 'project' && !result.directory) throw new ApiError(400, 'A project requires an existing directory');
  if (result.kind === 'service' && !result.url) throw new ApiError(400, 'A service requires a URL');
  if (!previous && input.hostname === undefined) {
    const preferred = result.kind === 'project'
      ? { ...settings, defaultHostname: settings.defaultHostname || DEFAULT_HOSTNAME }
      : settings;
    result.hostname = result.url ? serviceHostname(result.url, preferred) : preferred.defaultHostname;
  }
  // Keep direct instance links aligned when changing the launch port. Explicitly
  // changed URLs and reverse-proxy URLs with a different port remain independent.
  if (previous && result.port && result.port !== previous.port && result.url === previous.url && result.url) {
    const address = new URL(result.url);
    if (Number(address.port) === previous.port) {
      address.port = String(result.port);
      result.url = address.href;
    }
  }
  if (!result.url && result.port) result.url = `http://localhost:${result.port}/`;
  result.updatedAt = now;
  return result;
}

/**
 * Layered tunnel access. With `tunnelAccessMode`, `custom` keeps (or replaces) the own list
 * and needs at least one rule, while `inherit` and `public` clear it. Without a mode (older
 * extension bundles send only the list), a non-empty list means `custom` and an empty one
 * means `inherit`, except that an entry set to `public` stays public.
 */
function applyTunnelAccess(input: Record<string, unknown>, result: ProjectData): void {
  const rules = input.tunnelAllowedEmails === undefined ? undefined : tunnelRulesInput(input.tunnelAllowedEmails, 'tunnelAllowedEmails');
  let mode: TunnelAccessMode;
  if (input.tunnelAccessMode !== undefined) {
    if (!TUNNEL_ACCESS_MODES.includes(input.tunnelAccessMode as TunnelAccessMode)) throw new ApiError(400, `tunnelAccessMode must be ${TUNNEL_ACCESS_MODES.join(', ')}`);
    mode = input.tunnelAccessMode as TunnelAccessMode;
  } else if (rules !== undefined) {
    mode = rules.length ? 'custom' : result.tunnelAccessMode === 'public' ? 'public' : 'inherit';
  } else return;
  const list = mode === 'custom' ? rules ?? result.tunnelAllowedEmails ?? [] : [];
  if (mode === 'custom' && !list.length) throw new ApiError(400, 'Add at least one email, or choose inherit or public');
  result.tunnelAccessMode = mode;
  result.tunnelAllowedEmails = list;
}

export function settingsInput(value: unknown, previous: Settings): Settings {
  const input = object(value);
  const result: Settings = { ...previous };
  for (const key of Object.keys(input)) {
    if (!['roots', 'hostnames', 'defaultHostname', 'defaultSearchEngine', 'tunnelAllowedEmails'].includes(key)) throw new ApiError(400, `Unknown or read-only settings field: ${key}`);
  }
  if (input.roots !== undefined) {
    if (!Array.isArray(input.roots) || input.roots.length > 100) throw new ApiError(400, 'roots must be an array of at most 100 absolute paths');
    result.roots = [...new Set(input.roots.map((root) => absolutePath(root, 'root')))];
  }
  if (input.hostnames !== undefined) {
    if (!Array.isArray(input.hostnames) || input.hostnames.length > 100) throw new ApiError(400, 'hostnames must be an array of at most 100 hostnames');
    result.hostnames = [...new Set(input.hostnames.map(hostname).filter(Boolean))];
  }
  if (input.defaultHostname !== undefined) result.defaultHostname = hostname(input.defaultHostname);
  if (input.defaultSearchEngine !== undefined) {
    if (!isSearchEngine(input.defaultSearchEngine)) throw new ApiError(400, 'defaultSearchEngine must be duckduckgo, google, bing, or brave');
    result.defaultSearchEngine = input.defaultSearchEngine;
  }
  if (input.tunnelAllowedEmails !== undefined) result.tunnelAllowedEmails = tunnelRulesInput(input.tunnelAllowedEmails, 'tunnelAllowedEmails');
  return result;
}

/** Body of `POST /api/projects/reorder`. Membership and staleness are checked by `ProjectService.reorder` (409). */
export function reorderInput(input: Record<string, unknown>): { kind: ProjectKind; ids: string[]; previousIds: string[] } {
  if (Object.keys(input).some(key => !['kind', 'ids', 'previousIds'].includes(key))) throw new ApiError(400, 'Unknown reorder field');
  if (input.kind !== 'project' && input.kind !== 'service') throw new ApiError(400, 'kind must be project or service');
  for (const key of ['ids', 'previousIds'] as const) {
    const ids = input[key];
    if (!Array.isArray(ids) || ids.length > 20000 || ids.some(id => typeof id !== 'string' || !id || id.length > 200)) {
      throw new ApiError(400, `${key} must be an array of registration IDs`);
    }
  }
  return { kind: input.kind, ids: input.ids as string[], previousIds: input.previousIds as string[] };
}

/** Body of `POST /api/bookmarks/import`; `localOnly` defaults to true. */
export function bookmarksInput(input: Record<string, unknown>, maxHtml: number): { html: string; localOnly: boolean } {
  const html = text(input.html, 'html', maxHtml);
  if (input.localOnly !== undefined && typeof input.localOnly !== 'boolean') throw new ApiError(400, 'localOnly must be a boolean');
  return { html, localOnly: input.localOnly !== false };
}

/**
 * Body of `POST /api/projects/:id/duplicate`. `directory` is undefined when the caller
 * should use the default (a sibling folder named after the copy, or the source's own
 * directory when files are not copied). Copying a service's files is refused before the
 * directory is checked.
 */
export function duplicateInput(input: Record<string, unknown>, sourceKind: ProjectKind): { name: string; copyFiles: boolean; directory?: string } {
  for (const key of Object.keys(input)) {
    if (!['name', 'directory', 'copyFiles'].includes(key)) throw new ApiError(400, `Unknown duplicate field: ${key}`);
  }
  const name = text(input.name, 'name', 200, false);
  if (typeof input.copyFiles !== 'boolean') throw new ApiError(400, 'copyFiles must be a boolean');
  if (input.copyFiles) {
    if (sourceKind !== 'project') throw new ApiError(400, 'Services do not have project files to copy');
    const directory = input.directory === undefined || input.directory === '' ? undefined : text(input.directory, 'directory', 4096, false);
    return { name, copyFiles: true, directory };
  }
  return { name, copyFiles: false, directory: input.directory === undefined ? undefined : text(input.directory, 'directory', 4096) };
}

/** Body of `POST /api/projects/:id/start`; unlike restart, a build-only run is allowed. */
export function startInput(input: Record<string, unknown>): { mode: RunMode } {
  if (!['dev', 'prod', 'build'].includes(input.mode as string)) throw new ApiError(400, 'mode must be dev, prod, or build');
  return { mode: input.mode as RunMode };
}

/** Body of `POST /api/projects/:id/restart`; without a mode the process manager keeps the current one. */
export function restartInput(input: Record<string, unknown>): { mode?: 'dev' | 'prod' } {
  for (const key of Object.keys(input)) if (key !== 'mode') throw new ApiError(400, `Unknown restart field: ${key}`);
  if (input.mode !== undefined && input.mode !== 'dev' && input.mode !== 'prod') throw new ApiError(400, 'mode must be dev or prod');
  return { mode: input.mode };
}

/** Bodies of action routes that take no fields (launch, open tunnel). */
export function emptyInput(input: Record<string, unknown>, message: string): void {
  if (Object.keys(input).length) throw new ApiError(400, message);
}
