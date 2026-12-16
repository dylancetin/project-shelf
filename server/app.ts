import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { Hono } from 'hono';
import type { RunMode, Settings } from '../shared/types';
import { importBookmarks } from './bookmarks';
import { TRUSTED_PANEL_ORIGIN } from './config';
import { ApiError, errorMessage } from './errors';
import { findLogos, serveLogo } from './logos';
import { waitForDevelopment, type LaunchOptions } from './launch';
import { confinedFile, copyProject } from './paths';
import { ProcessManager, type ProcessOptions } from './processes';
import { scanRoots } from './scanner';
import { openSearchDescription, searchRedirect } from './search';
import { Store, type ProjectData } from './store';
import { object, projectInput, settingsInput, text } from './validation';
import { AgentServers } from './agent-servers';
import type { AgentSupervisor } from './agent-supervisor';
import { authorizeMcp, handleAgentMcp, mcpCredential } from './agent-mcp';
import type { T3Threads } from './t3-threads';
import { projectTunnel, TunnelManager, type TunnelOptions } from './tunnels';
import { tunnelPort } from '../shared/tunnels';
import { isLoopbackHostname } from '../shared/hostnames';
import { effectivePort, resolveRuntimeTargets, type RuntimeTargetsResponse } from '../shared/runtime-targets';
import { EXTENSION_BRIDGE_MARKER, EXTENSION_BRIDGE_MARKER_VALUE, EXTENSION_BRIDGE_PATH } from '../shared/extension-bridge';
import { EMBED_PAGE, embedFramingPolicy } from './embed';
import { TunnelAccessResolver, tunnelRules } from './tunnel-access';
import { authGate, authRoutes, DeviceAuth, type AuthEnv, type DeviceAuthOptions } from './auth';

const MAX_BODY = 5 * 1024 * 1024;
const JSON_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

export interface AppOptions {
  dbPath: string;
  staticDir?: string;
  bookmarksPath?: string;
  initialSettings?: Partial<Settings>;
  bootstrap?: boolean;
  processOptions?: ProcessOptions;
  launchOptions?: LaunchOptions;
  agentSupervisor?: AgentSupervisor;
  t3Threads?: T3Threads;
  /** Interval for removing agent previews whose T3 thread is settled; disabled when unset. */
  agentThreadCheckMs?: number;
  tunnelOptions?: TunnelOptions;
  authOptions?: DeviceAuthOptions;
}

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: JSON_HEADERS });
}

function requestError(error: unknown): Response {
  if (error instanceof ApiError) return json({ error: error.message }, error.status);
  console.error('Request failed:', error);
  return json({ error: 'Internal server error' }, 500);
}

type AppEnv = {
  Bindings: { panelPort?: number } & AuthEnv['Bindings'];
  Variables: { projectId: string; project: ProjectData } & AuthEnv['Variables'];
};

export function validateMutationOrigin(request: Request, hostnames: readonly string[] = [], panelPort?: number): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
  const origin = request.headers.get('origin');
  const fetchSite = request.headers.get('sec-fetch-site');
  const crossOrigin = fetchSite === 'cross-site' || fetchSite === 'same-site';
  if (origin) {
    try {
      const source = new URL(origin);
      const target = new URL(request.url);
      if (['http:', 'https:'].includes(source.protocol) && !source.username && !source.password
        && source.pathname === '/' && !source.search && !source.hash) {
        if (!crossOrigin && source.origin === target.origin) return;
        if (source.origin === TRUSTED_PANEL_ORIGIN) return;
        const port = (url: URL) => url.port || (url.protocol === 'https:' ? '443' : '80');
        // Network aliases share the panel's port; standard HTTPS also supports
        // TLS-terminating proxies without trusting spoofable forwarded headers.
        const expectedPort = panelPort === undefined ? port(target) : String(panelPort);
        if (hostnames.includes(source.hostname) && (port(source) === expectedPort
          || (source.protocol === 'https:' && !source.port))) return;
      }
    }
    catch { /* Invalid origins are never accepted. */ }
    throw new ApiError(403, 'Mutating requests must come from the same origin or a trusted panel address');
  }
  if (crossOrigin) throw new ApiError(403, 'Mutating requests must come from the same origin or a trusted panel address');
  // Requests without browser Origin/Fetch Metadata headers remain usable from local CLIs.
  // No CORS headers are emitted. JSON bodies still require a non-simple content type;
  // linked service URLs and arbitrary ports do not grant mutation access.
}

async function body(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    throw new ApiError(415, 'Content-Type must be application/json');
  }
  const declared = Number(request.headers.get('content-length'));
  if (declared > MAX_BODY) throw new ApiError(413, 'Request body exceeds 5 MB');
  if (!request.body) throw new ApiError(400, 'A JSON body is required');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > MAX_BODY) {
        await reader.cancel();
        throw new ApiError(413, 'Request body exceeds 5 MB');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ApiError(400, 'Invalid JSON body'); }
  return object(parsed);
}

export async function createApp(options: AppOptions) {
  const store = new Store(options.dbPath, options.initialSettings);
  const auth = new DeviceAuth(store.database, options.authOptions);
  const tunnels = new TunnelManager(store, options.tunnelOptions);
  // Layered tunnel access is computed from every registration and the Settings default.
  const accessResolver = (projects = store.list()) => new TunnelAccessResolver(projects, store.settings().tunnelAllowedEmails ?? []);
  // Every Project the API returns passes through processes.project, which adds the computed access fields.
  const processes = new ProcessManager(options.processOptions, tunnels, data => accessResolver().fields(data));
  const agentServers = new AgentServers(store, options.agentSupervisor, options.t3Threads, tunnels, accessResolver);
  // Open tunnels follow their target's current port and effective access; a deleted target closes its tunnel.
  tunnels.target = key => {
    const [kind, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    if (kind === 'agent') return agentServers.tunnelTarget(id);
    const project = kind === 'project' ? store.get(id) : null;
    if (!project || project.kind !== 'project') return null;
    return { port: tunnelPort(project), rules: tunnelRules(accessResolver().fields(project).tunnelAccess!) };
  };
  // Restore routes, DNS, access and the connector for tunnels left open before this start.
  void tunnels.reconcile();
  /** All registrations in API shape, resolving tunnel access once for the whole list. */
  function projectViews() {
    const projects = store.list();
    const access = accessResolver(projects);
    return projects.map(project => processes.project(project, access.fields(project)));
  }
  const agentToken = mcpCredential(options.dbPath);
  let scanning: ReturnType<typeof scanRoots> | null = null;
  let closing = false;
  let closePromise: Promise<void> | null = null;
  let threadCheck: Promise<void> | null = null;
  async function removeSettledAgentServers() {
    try {
      const { removed, failed } = await agentServers.removeSettled();
      for (const item of removed) console.log(`Removed agent preview "${item.name}" (${item.id}): T3 thread ${item.threadId} is ${item.status}`);
      for (const item of failed) console.error(`Could not remove agent preview "${item.name}" (${item.id}) for ${item.status} T3 thread ${item.threadId}; retrying at the next check: ${item.error}`);
    } catch (error) { console.error(`Skipped T3 thread check for agent previews: ${errorMessage(error)}`); }
  }
  // Never overlaps: a slow stop delays the next check instead of racing it.
  const threadTimer = options.agentThreadCheckMs ? setInterval(() => {
    if (closing || threadCheck) return;
    threadCheck = removeSettledAgentServers().finally(() => { threadCheck = null; });
  }, options.agentThreadCheckMs) : null;
  threadTimer?.unref();
  const requests = new Set<Promise<Response>>();
  const locks = new Map<string, Promise<unknown>>();

  function requireProject(id: string): ProjectData {
    const project = store.get(id);
    if (!project) throw new ApiError(404, 'Project not found');
    return project;
  }

  function scan() {
    if (!scanning) scanning = scanRoots(store).finally(() => { scanning = null; });
    return scanning;
  }

  async function locked<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = locks.get(id) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    locks.set(id, pending);
    try { return await pending; }
    finally { if (locks.get(id) === pending) locks.delete(id); }
  }

  if (options.bootstrap !== false && !store.getValue('bootstrapComplete')) {
    try {
      await scan();
      if (options.bookmarksPath) {
        try {
          const info = await stat(options.bookmarksPath);
          if (info.isFile() && info.size <= MAX_BODY) {
            importBookmarks(store, await readFile(options.bookmarksPath, 'utf8'));
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`Bookmark seed skipped: ${errorMessage(error)}`);
        }
      }
      store.setValue('bootstrapComplete', new Date().toISOString());
    } catch (error) {
      store.close();
      throw error;
    }
  }

  async function duplicate(id: string, input: Record<string, unknown>): Promise<Response> {
    for (const key of Object.keys(input)) {
      if (!['name', 'directory', 'copyFiles'].includes(key)) throw new ApiError(400, `Unknown duplicate field: ${key}`);
    }
    const source = requireProject(id);
    const name = text(input.name, 'name', 200, false);
    if (typeof input.copyFiles !== 'boolean') throw new ApiError(400, 'copyFiles must be a boolean');
    let directory = source.directory;
    if (input.copyFiles) {
      if (source.kind !== 'project') throw new ApiError(400, 'Services do not have project files to copy');
      const slug = name.normalize('NFKD').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '') || 'project-copy';
      const destination = input.directory === undefined || input.directory === ''
        ? path.join(path.dirname(source.directory), slug) : text(input.directory, 'directory', 4096, false);
      directory = await copyProject(source.directory, destination);
    } else if (input.directory !== undefined) {
      directory = text(input.directory, 'directory', 4096);
    }
    const result = await projectInput({ name, directory }, store.settings(), source);
    const now = new Date().toISOString();
    result.id = crypto.randomUUID();
    result.createdAt = now;
    result.updatedAt = now;
    if (directory !== source.directory && !input.copyFiles) result.logo = '';
    store.insert(result);
    await tunnels.sync();
    return json({ project: processes.project(result) }, 201);
  }

  /** Opens (or re-applies) a running project's tunnel; shared by the dashboard route and the MCP. */
  async function openProjectTunnel(id: string) {
    const opening = await locked(id, async () => {
      if (closing) throw new ApiError(503, 'The server is shutting down');
      const project = requireProject(id);
      if (project.kind !== 'project') throw new ApiError(400, 'Services are links and cannot be tunneled');
      const runtime = processes.runtime(id);
      const port = tunnelPort(project);
      if (!port) throw new ApiError(400, 'Configure a project port or an address with a port before opening a tunnel');
      // Opening needs a running server; an open tunnel (which outlives stops) can always re-apply its port and access.
      if (!tunnels.get(projectTunnel(id)) && (runtime.status !== 'running' || runtime.mode === 'build')) throw new ApiError(409, 'Start development or production before opening a Cloudflare tunnel');
      const rules = tunnelRules(accessResolver().fields(project).tunnelAccess!);
      // Wrapped so the mutation lock is released while Cloudflare connects; Delete can still run.
      return { ready: tunnels.open(projectTunnel(id), port, rules) };
    });
    const tunnel = await opening.ready;
    return { project: processes.project(requireProject(id)), tunnel };
  }

  const router = new Hono<AppEnv>({
    // Preserve single trailing-slash aliases without decoding static route names
    // or normalizing encoded separators before filesystem containment checks.
    getPath: request => new URL(request.url).pathname.replace(/\/$/, '') || '/',
  });
  router.onError(requestError);
  router.use('*', async (c, next) => {
    validateMutationOrigin(c.req.raw, store.settings().hostnames, c.env.panelPort);
    await next();
  });
  // Device pairing: once on, everything but the public routes needs a paired session cookie.
  router.use('*', authGate(auth));
  router.use('/api/*', async (c, next) => {
    // Hono dispatches HEAD through GET handlers. Keep the existing API method
    // contract; only frontend files and browser search endpoints accept HEAD.
    if (c.req.method === 'HEAD') throw new ApiError(404, 'API route not found');
    await next();
  });

  router.get('/search', c => searchRedirect(new URL(c.req.url), store.settings().defaultSearchEngine));
  router.get('/opensearch.xml', c => openSearchDescription(c.req.raw, store.settings().defaultSearchEngine));
  router.all('/search', () => { throw new ApiError(405, 'Method not allowed'); });
  router.all('/opensearch.xml', () => { throw new ApiError(405, 'Method not allowed'); });

  router.get('/api/health', () => json({ ok: true }));
  router.route('/api/auth', authRoutes(auth, body));
  router.all('/mcp', async c => {
    authorizeMcp(c.req.raw, agentToken, store.settings().hostnames);
    if (c.req.method !== 'POST') return json({ error: 'Stateless MCP accepts POST only' }, 405);
    return handleAgentMcp(c, agentServers, {
      list: projectViews,
      // Share the HTTP mutation lock so a run cannot race project edits/deletion.
      run: (id, mode) => locked(id, async () => {
        if (closing) throw new ApiError(503, 'The server is shutting down');
        return processes.start(requireProject(id), mode);
      }),
      logs: id => {
        requireProject(id);
        return processes.logs(id);
      },
      tunnelOpen: openProjectTunnel,
      tunnelClose: id => locked(id, async () => {
        const project = requireProject(id);
        await tunnels.close(projectTunnel(id));
        return processes.project(project);
      }),
    });
  });
  router.get('/api/agent-servers', async () => json({ servers: await agentServers.list() }));
  router.post('/api/agent-servers/:id/restart', async c => json({ server: await agentServers.restart(c.req.param('id')) }));
  router.post('/api/agent-servers/:id/stop', async c => json({ server: await agentServers.stop(c.req.param('id')) }));
  router.get('/api/agent-servers/:id/logs', async c => json({ logs: await agentServers.logs(c.req.param('id')) }));
  router.delete('/api/agent-servers/:id', async c => json(await agentServers.delete(c.req.param('id'))));
  router.post('/api/agent-servers/:id/tunnel', async c => json({ tunnel: await agentServers.openTunnel(c.req.param('id')) }));
  router.delete('/api/agent-servers/:id/tunnel', async c => json(await agentServers.closeTunnel(c.req.param('id'))));
  router.get(EXTENSION_BRIDGE_PATH, () => {
    // Inert same-origin document. Only the user's host-authorized extension
    // injects its isolated content script; this page exposes no message API.
    return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="${EXTENSION_BRIDGE_MARKER}" content="${EXTENSION_BRIDGE_MARKER_VALUE}"><title>Project Shelf extension connection</title></head><body></body></html>`, {
      headers: { ...JSON_HEADERS, 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors chrome-extension:; base-uri 'none'; form-action 'none'" },
    });
  });
  router.get('/api/runtime-targets', async c => {
    const address = new URL(c.req.url).searchParams.get('url');
    if (!address) throw new ApiError(400, 'url is required: pass the absolute http(s) address of the page, e.g. /api/runtime-targets?url=http%3A%2F%2Fbeelinkk%3A5173%2F');
    let page: URL;
    try { page = new URL(address); } catch { throw new ApiError(400, 'url must be an absolute http or https address'); }
    if (page.protocol !== 'http:' && page.protocol !== 'https:') throw new ApiError(400, 'url must be an absolute http or https address');
    // Only a preview on this port can match, so skip checking every preview's systemd unit and listener.
    const agentServersOnPort = await agentServers.list(effectivePort(page));
    const reached = new URL(c.req.url);
    const targets = resolveRuntimeTargets(page, {
      projects: projectViews(),
      agentServers: agentServersOnPort,
      hostnames: store.settings().hostnames,
      panel: { port: c.env.panelPort ?? null, origins: [reached.origin, TRUSTED_PANEL_ORIGIN], loopback: isLoopbackHostname(reached.hostname) },
    });
    return json({ targets } satisfies RuntimeTargetsResponse);
  });
  router.get('/api/projects', () => json({ projects: projectViews() }));
  router.post('/api/projects', async c => {
    const project = await projectInput(await body(c.req.raw), store.settings());
    store.insert(project);
    await tunnels.sync();
    return json({ project: processes.project(project) }, 201);
  });
  router.post('/api/projects/reorder', async c => {
    const input = await body(c.req.raw);
    if (Object.keys(input).some(key => !['kind', 'ids', 'previousIds'].includes(key))) throw new ApiError(400, 'Unknown reorder field');
    if (input.kind !== 'project' && input.kind !== 'service') throw new ApiError(400, 'kind must be project or service');
    for (const key of ['ids', 'previousIds'] as const) {
      if (!Array.isArray(input[key]) || input[key].length > 20000 || input[key].some(id => typeof id !== 'string' || !id || id.length > 200)) {
        throw new ApiError(400, `${key} must be an array of registration IDs`);
      }
    }
    store.reorder(input.kind, input.ids as string[], input.previousIds as string[]);
    return json({ projects: projectViews() });
  });
  router.get('/api/settings', () => json({ settings: store.settings() }));
  router.patch('/api/settings', async c => {
    const settings = settingsInput(await body(c.req.raw), store.settings());
    store.setValue('settings', settings);
    await tunnels.sync();
    return json({ settings });
  });
  router.post('/api/scan', async () => {
    const result = await scan();
    await tunnels.sync();
    return json(result);
  });
  router.post('/api/bookmarks/import', async c => {
    const input = await body(c.req.raw);
    const html = text(input.html, 'html', MAX_BODY);
    if (input.localOnly !== undefined && typeof input.localOnly !== 'boolean') throw new ApiError(400, 'localOnly must be a boolean');
    return json(importBookmarks(store, html, input.localOnly !== false));
  });

  const projectRoutes = ['/api/projects/:id', '/api/projects/:id/:action{start|launch|stop|restart|logs|duplicate|logos|logo|tunnel}'];
  router.on('ALL', projectRoutes, async (c, next) => {
    // Hono's parameter decoder tolerates malformed escapes. Require a valid,
    // exactly-once decode of the raw ID instead, as the API has always done.
    try { c.set('projectId', decodeURIComponent(c.req.path.split('/')[3]!)); }
    catch { throw new ApiError(400, 'Invalid project ID'); }
    await next();
  });
  router.post('/api/projects/:id/launch', async c => {
    const id = c.get('projectId');
    const request = c.req.raw;
    const input = await body(request);
    if (Object.keys(input).length) throw new ApiError(400, 'Launch does not accept any fields');
    const launched = await locked(id, async () => {
      if (closing) throw new ApiError(503, 'The server is shutting down');
      if (request.signal.aborted) throw new ApiError(408, 'Opening the project was cancelled');
      const project = requireProject(id);
      if (project.kind !== 'project') throw new ApiError(400, 'Services are links and cannot be started');
      if (!project.url && !project.port) throw new ApiError(400, 'Configure a project address or port in project details before opening it');
      const runtime = processes.runtime(id);
      if (processes.active(id)) {
        if (runtime.mode !== 'dev' || runtime.status === 'stopping') {
          throw new ApiError(409, 'Stop the current command in project details before opening development');
        }
        return processes.project(project);
      }
      return processes.start(project, 'dev');
    });
    // Release the mutation lock while waiting, so Stop/Delete can still cancel
    // a slow launch and concurrent opens reuse the same development process.
    await waitForDevelopment(launched, processes, request.signal, () => closing, options.launchOptions);
    return json({ project: processes.project(requireProject(id)) });
  });

  router.post('/api/projects/:id/tunnel', async c => {
    const input = await body(c.req.raw);
    if (Object.keys(input).length) throw new ApiError(400, 'Opening a tunnel does not accept any fields');
    return json(await openProjectTunnel(c.get('projectId')));
  });

  router.on('GET', projectRoutes, async (c, next) => {
    c.set('project', requireProject(c.get('projectId')));
    await next();
  });
  router.on(['POST', 'PATCH', 'DELETE'], projectRoutes, async (c, next) => {
    await locked(c.get('projectId'), async () => {
      c.set('project', requireProject(c.get('projectId')));
      await next();
    });
  });
  router.get('/api/projects/:id/logs', c => json({ logs: processes.logs(c.get('projectId')) }));
  router.get('/api/projects/:id/logos', async c => json({ logos: await findLogos(c.get('project').directory, c.get('projectId')) }));
  router.get('/api/projects/:id/logo', c => {
    const project = c.get('project');
    return serveLogo(project.directory, new URL(c.req.url).searchParams.get('path') || project.logo);
  });
  router.patch('/api/projects/:id', async c => {
    const project = c.get('project');
    const changed = await projectInput(await body(c.req.raw), store.settings(), project);
    if (processes.active(project.id) && (changed.directory !== project.directory || changed.kind !== project.kind)) {
      throw new ApiError(409, 'Stop the project before changing its directory or kind');
    }
    store.update(changed);
    await tunnels.sync();
    return json({ project: processes.project(changed) });
  });
  router.delete('/api/projects/:id', async c => {
    const id = c.get('projectId');
    await processes.stop(id);
    // Deleting the registration is the user's explicit close; a Cloudflare failure keeps it.
    await tunnels.forget(projectTunnel(id));
    store.remove(id);
    processes.forget(id);
    await tunnels.sync();
    return json({ ok: true });
  });
  router.post('/api/projects/:id/start', async c => {
    const input = await body(c.req.raw);
    if (!['dev', 'prod', 'build'].includes(input.mode as string)) throw new ApiError(400, 'mode must be dev, prod, or build');
    return json({ project: await processes.start(c.get('project'), input.mode as RunMode) });
  });
  router.post('/api/projects/:id/stop', async c => {
    await processes.stop(c.get('projectId'));
    return json({ project: processes.project(c.get('project')) });
  });
  router.post('/api/projects/:id/restart', async c => {
    const request = c.req.raw;
    const input = request.body === null && !request.headers.has('content-type') ? {} : await body(request);
    for (const key of Object.keys(input)) if (key !== 'mode') throw new ApiError(400, `Unknown restart field: ${key}`);
    if (input.mode !== undefined && input.mode !== 'dev' && input.mode !== 'prod') throw new ApiError(400, 'mode must be dev or prod');
    return json({ project: await processes.restart(c.get('project'), input.mode) });
  });
  router.delete('/api/projects/:id/tunnel', async c => {
    await tunnels.close(projectTunnel(c.get('projectId')));
    return json({ project: processes.project(c.get('project')) });
  });
  router.post('/api/projects/:id/duplicate', async c => duplicate(c.get('projectId'), await body(c.req.raw)));
  router.on(['POST', 'PATCH', 'DELETE'], projectRoutes, () => { throw new ApiError(405, 'Method not allowed'); });

  router.notFound(c => {
    if (c.req.path === '/api' || c.req.path.startsWith('/api/')) throw new ApiError(404, 'API route not found');
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') throw new ApiError(405, 'Method not allowed');
    return serveStatic(c.req.raw, options.staticDir, () => embedFramingPolicy(new URL(c.req.url), store.settings(), store.list()));
  });

  async function fetch(request: Request, server?: PanelServer): Promise<Response> {
    if (closing) return json({ error: 'The server is shutting down' }, 503);
    // Bun supplies the listener here. A proxy's Host header may omit its port;
    // use the actual listener rather than that header for trusted alias origins.
    const pending = Promise.resolve().then(() => router.fetch(request, { panelPort: server?.port, address: server?.requestIP?.(request)?.address ?? '' })).catch(requestError);
    requests.add(pending);
    try { return await pending; }
    finally { requests.delete(pending); }
  }

  function close(): Promise<void> {
    if (!closePromise) {
      closing = true;
      closePromise = (async () => {
        if (threadTimer) clearInterval(threadTimer);
        await Promise.allSettled([...requests, threadCheck]);
        await processes.close();
        // Open tunnels and their connector outlive the panel; only finish pending Cloudflare work.
        await tunnels.shutdown();
        store.close();
      })();
    }
    return closePromise;
  }

  return { fetch, close, store, processes, agentServers, tunnels, auth };
}

/** The parts of Bun's Server the app reads: the listener port and the client address. */
export interface PanelServer {
  readonly port: number | undefined;
  requestIP?(request: Request): { address: string } | null;
}

async function serveStatic(request: Request, staticDir: string | undefined, embedPolicy: () => string): Promise<Response> {
  if (!staticDir) throw new ApiError(404, 'Page not found');
  let requested: string;
  try { requested = decodeURIComponent(new URL(request.url).pathname).replace(/^\//, ''); }
  catch { throw new ApiError(400, 'Invalid URL path'); }
  if (!requested) requested = 'index.html';
  let filename: string;
  try {
    filename = await confinedFile(staticDir, requested);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    if (path.extname(requested)) throw new ApiError(404, 'File not found');
    try { filename = await confinedFile(staticDir, 'index.html'); }
    catch { return new Response('Project Shelf frontend is not built. Run bun run build, or use bun run dev.', { status: 503 }); }
  }
  const file = Bun.file(filename);
  const relative = path.relative(staticDir, filename).split(path.sep).join('/');
  // Installed apps use Workbox's versioned precache. These headers also make
  // repeat visits fast before a worker takes control (including plain HTTP).
  // Keep the worker/manifest revalidated so a cached shell can discover updates. The embed page is
  // revalidated too: its framing policy follows the current settings, and a stale copy would reference
  // asset hashes from before the last build.
  const cacheControl = relative === 'index.html'
    ? 'private, max-age=0, stale-while-revalidate=86400, stale-if-error=604800'
    : relative === EMBED_PAGE || /^(?:sw\.js|manifest\.webmanifest)$/.test(relative) ? 'no-cache'
    : /^assets\/.+-[\w-]{8,}\.[\w.]+$/.test(relative) ? 'public, max-age=31536000, immutable'
    : 'public, max-age=3600, stale-while-revalidate=86400';
  return new Response(request.method === 'HEAD' ? null : file, { headers: {
    'Content-Type': file.type || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
    'Cache-Control': cacheControl,
    ...(relative === EMBED_PAGE ? { 'Content-Security-Policy': embedPolicy() } : {}),
  } });
}
