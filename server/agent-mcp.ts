import { timingSafeEqual, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Context } from 'hono';
import { StreamableHTTPTransport } from '@hono/mcp';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { LogLine, Project, RunMode } from '../shared/types';
import type { TunnelState } from '../shared/tunnels';
import type { AgentServers } from './agent-servers';
import { MCP_ALLOWED_HOSTNAMES } from './config';
import { ApiError } from './errors';

interface McpProjects {
  list(): Project[];
  run(id: string, mode: RunMode): Promise<Project>;
  logs(id: string): LogLine[];
  /** The same open/close the dashboard's `/api/projects/:id/tunnel` routes run. */
  tunnelOpen(id: string): Promise<{ project: Project; tunnel: TunnelState }>;
  tunnelClose(id: string): Promise<Project>;
}

export function mcpCredential(dbPath: string): string {
  // Isolated in-memory test apps do not create host credentials.
  if (dbPath === ':memory:') return randomBytes(32).toString('hex');
  const filename = path.resolve(`${dbPath}.mcp.json`);
  mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  try { writeFileSync(filename, JSON.stringify({ bearerToken: randomBytes(32).toString('hex') }) + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  chmodSync(filename, 0o600);
  const config = JSON.parse(readFileSync(filename, 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(config.bearerToken)) throw new Error(`Invalid MCP credential file: ${filename}`);
  return config.bearerToken;
}

export function authorizeMcp(request: Request, token: string, hostnames: string[]) {
  const target = new URL(request.url);
  const host = request.headers.get('host');
  if (host && host !== target.host) throw new ApiError(403, 'MCP Host header does not match the request address');
  const allowed = new Set([...MCP_ALLOWED_HOSTNAMES, ...hostnames]);
  if (!allowed.has(target.hostname)) throw new ApiError(403, 'MCP Host is not a configured panel address');
  const origin = request.headers.get('origin');
  if (origin && origin !== target.origin) throw new ApiError(403, 'MCP Origin must match the panel address');
  if (['cross-site', 'same-site'].includes(request.headers.get('sec-fetch-site') ?? '')) throw new ApiError(403, 'Cross-origin MCP requests are forbidden');
  const supplied = request.headers.get('authorization') ?? '';
  const expected = `Bearer ${token}`;
  if (Buffer.byteLength(supplied) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) throw new ApiError(401, 'MCP requires the local bearer credential');
}

export async function handleAgentMcp(c: Context, servers: AgentServers, projects: McpProjects) {
  // A separate stateless server AND transport per request: two clients can use
  // the same JSON-RPC request ID without sharing pending-response maps.
  const server = new McpServer({ name: 'project-shelf-agent-servers', version: '1.5.0' });
  const result = async (operation: () => Promise<unknown>) => {
    try { return { content: [{ type: 'text' as const, text: JSON.stringify(await operation(), null, 2) }] }; }
    catch (error) { return { isError: true, content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }] }; }
  };
  server.registerTool('add', {
    description: 'Start or reuse a retained development preview on this machine, owned by your T3 Code thread. Sets PORT=5000–5999 and replaces {port} in command. Use the actual worktree cwd. Does not append arguments. Returns ID, diagnostic PID, URL, separate runtime/readiness, logs URL, and owning thread. The preview stays until deleted, or until its top-level T3 thread (a subagent\'s parent) is settled, archived or deleted: a check every 10 minutes then stops and removes it, unless a Cloudflare tunnel is open on it. A snoozed thread keeps its previews until the snooze wakes. Retry with the same idempotencyKey; a reused preview that was stopped stays stopped (call restart to run it). Do not launch unmanaged background processes.',
    inputSchema: {
      name: z.string().min(1).max(200), cwd: z.string().min(1).max(4096), command: z.string().min(1).max(16000),
      threadId: z.string().min(1).max(500).describe('Required. Your T3 Code thread ID: the value of the T3CODE_THREAD_ID environment variable in your shell (run printenv T3CODE_THREAD_ID). Never guess or reuse another thread\'s ID.'),
      idempotencyKey: z.string().max(200).optional(),
    },
  }, input => result(() => servers.add(input)));
  server.registerTool('restart', {
    title: 'Restart agent server',
    description: 'Restart an existing agent preview in place: stop its entire owned unit/process tree if it runs, then rerun the same saved command in the same cwd on the same port, keeping its ID and URL. Also starts a preview that was stopped (with stop), crashed, or went down in a machine reboot. Use after config or dependency changes. Returns the same shape as add, with a new diagnostic PID. If the old run cannot be stopped, nothing is started. If another program took the port while it was down, it stays stopped and is not killed; delete it and add a new preview. To change the command or cwd, delete and add instead.',
    inputSchema: { id: z.string().uuid().describe('Agent server ID returned by add or shelf://agent-servers') },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, ({ id }) => result(() => servers.restart(id)));
  server.registerTool('stop', {
    title: 'Stop agent server',
    description: 'Stop an agent preview without removing it: stops its entire owned unit/process tree and keeps the registration, ID, port and URL, reporting status "stopped". Nothing starts it again automatically, including panel restarts; use restart to run it again, or delete to remove it. Settled-thread auto-removal still applies to stopped previews. An open Cloudflare tunnel stays open. Returns the same shape as add. If the process tree cannot be stopped, nothing changes. Stopping a stopped preview is safe.',
    inputSchema: { id: z.string().uuid().describe('Agent server ID returned by add or shelf://agent-servers') },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, ({ id }) => result(() => servers.stop(id)));
  server.registerTool('delete', {
    description: 'Stop the entire owned agent-server unit/process tree, then remove its registration (to stop it but keep it, use stop). Only delete when asked or when this preview is no longer wanted; previews are removed automatically after their T3 thread is settled. A preview with an open Cloudflare tunnel is never removed this way or automatically: only the user removes it in Project Shelf. A failed stop retains the record. Repeated deletion is safe.',
    inputSchema: { id: z.string().uuid() },
  }, ({ id }) => result(() => servers.delete(id, 'agent')));
  server.registerTool('tunnel_open', {
    title: 'Open Cloudflare tunnel',
    description: 'Give an agent preview a public HTTPS link through Project Shelf\'s Cloudflare tunnel. Use this whenever the user asks for a tunnel, public link or shareable URL; never run cloudflared, ngrok or any other tunnel yourself. The preview must be ready (running and answering HTTP on its port). Resolves once the link works, which can take up to a minute for a new or protected link; on an open tunnel it returns the existing one and re-applies the current access. Access is decided by Project Shelf: the layered tunnel access of the preview\'s folder (or the Settings default) becomes a Cloudflare Access email allow-list (one-time PIN); empty means anyone with the link. Returns { url, tunnel, server }. The URL (https://<three-words>-tunnel.taylan.tr) is stable for this preview: it survives restart, stop, crashes and panel restarts, and reopening after tunnel_close gives the same URL. While a tunnel is open, delete and automatic thread cleanup refuse to remove the preview.',
    inputSchema: { id: z.string().uuid().describe('Agent server ID returned by add or shelf://agent-servers') },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, ({ id }) => result(async () => {
    const tunnel = await servers.openTunnel(id);
    return { url: tunnel.url, tunnel, server: await servers.get(id) };
  }));
  server.registerTool('tunnel_close', {
    title: 'Close Cloudflare tunnel',
    description: 'Close an agent preview\'s Cloudflare tunnel: removes its DNS record, route and Access app, so the public link stops working at once. Only close a tunnel when the user asks (tunnels are the user\'s; restart and stop keep them open). The preview keeps running and keeps its reserved name, so tunnel_open later returns the same URL. Returns { ok, server } with server.tunnel null. Closing a closed tunnel is safe.',
    inputSchema: { id: z.string().uuid().describe('Agent server ID returned by add or shelf://agent-servers') },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, ({ id }) => result(async () => {
    await servers.closeTunnel(id);
    return { ok: true, server: await servers.get(id) };
  }));
  server.registerTool('projects_list', {
    title: 'Projects list',
    description: 'List all registered Project Shelf projects and service links, including hidden entries, saved commands, URLs, and actual managed runtime state. Use the returned project ID with project_run or project_logs. Does not scan directories or start commands.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, () => result(async () => ({ projects: projects.list() })));
  server.registerTool('project_run', {
    title: 'Project run',
    description: 'Start a registered project using its saved command and configured port. Defaults to dev; build runs only the build command; prod builds first when configured and starts production only if the build succeeds. Returns the project and current runtime immediately, without waiting for completion or HTTP readiness. Inspect projects_list and project_logs for progress. Rejects service links and already-active projects; stop active commands through Project Shelf before rerunning. These runs stop when the panel shuts down.',
    inputSchema: {
      id: z.string().min(1).max(200).describe('Project ID returned by projects_list'),
      mode: z.enum(['dev', 'build', 'prod']).default('dev'),
    },
    annotations: { readOnlyHint: false, idempotentHint: false },
  }, ({ id, mode }) => result(async () => ({ project: await projects.run(id, mode) })));
  server.registerTool('project_logs', {
    title: 'Project logs',
    description: 'Read retained logs for a registered project, with line IDs, timestamps, and separate stdout/stderr/system streams. Returns an empty array before the first run. The buffer defaults to the last 500 lines, up to 4000 characters each, and is cleared when the panel restarts. Use an ID from projects_list, not an agent-server preview ID.',
    inputSchema: { id: z.string().min(1).max(200).describe('Project ID returned by projects_list') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ id }) => result(async () => ({ logs: projects.logs(id) })));
  server.registerTool('project_tunnel_open', {
    title: 'Open project Cloudflare tunnel',
    description: 'Give a registered project a public HTTPS link through Project Shelf\'s Cloudflare tunnel, exactly like its tunnel switch in Project Shelf. Use only when the user asks for a tunnel to a registered project (for agent previews use tunnel_open). Its development or production command must be running (start it with project_run and wait until it answers) and it needs a configured port or an address with a port. Uses the project\'s effective tunnel access. Returns { url, tunnel, project }; the URL is stable for the project, survives stops and restarts, and is the same after reopening.',
    inputSchema: { id: z.string().min(1).max(200).describe('Project ID returned by projects_list') },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, ({ id }) => result(async () => {
    const { project, tunnel } = await projects.tunnelOpen(id);
    return { url: tunnel.url, tunnel, project };
  }));
  server.registerTool('project_tunnel_close', {
    title: 'Close project Cloudflare tunnel',
    description: 'Close a registered project\'s Cloudflare tunnel. Only when the user asks. Leaves the project running; reopening gives the same URL. Returns { project } with project.runtime.tunnel null. Closing a closed tunnel is safe.',
    inputSchema: { id: z.string().min(1).max(200).describe('Project ID returned by projects_list') },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, ({ id }) => result(async () => ({ project: await projects.tunnelClose(id) })));
  server.registerResource('agent-servers', 'shelf://agent-servers', { description: 'Current previews, readiness, URLs, IDs, owning T3 threads, log access, and each open Cloudflare tunnel (tunnel: null when closed)', mimeType: 'application/json' }, async uri => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(await servers.list()) }] }));
  server.registerResource('agent-server-logs', new ResourceTemplate('shelf://agent-servers/{id}/logs', { list: undefined }), { mimeType: 'text/plain', description: 'Last 150 journal lines (up to 64 KiB)' }, async (uri, variables) => ({ contents: [{ uri: uri.href, mimeType: 'text/plain', text: await servers.logs(String(variables.id)) }] }));
  const transport = new StreamableHTTPTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try { return await transport.handleRequest(c) ?? new Response(null, { status: 202 }); }
  finally { await server.close(); }
}
