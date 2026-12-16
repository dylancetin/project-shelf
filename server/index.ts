import path from 'node:path';
import { createApp, type AppOptions } from './app';
import { loadCloudflareConfig } from './cloudflare';
import { DEFAULT_BIND_HOST, DEFAULT_PORT, panelDbPath, PROJECT_ROOT } from './config';
import { connectorUnit, SystemdTunnelConnector } from './tunnel-connector';

export { createApp } from './app';

export { panelDbPath } from './config';

/**
 * Persistent Cloudflare tunnels for the live instance. An isolated instance (PANEL_DB_PATH) only
 * gets them with an explicit PANEL_CLOUDFLARE_CONFIG: two panels sharing one named tunnel would
 * overwrite each other's routes.
 */
function cloudflareTunnels(dbPath: string) {
  if (process.env.PANEL_DB_PATH && !process.env.PANEL_CLOUDFLARE_CONFIG) return {};
  try {
    const cloudflare = loadCloudflareConfig();
    if (!cloudflare) { console.log('Cloudflare tunnels are off: no ~/.config/project-shelf/cloudflare.json'); return {}; }
    return { cloudflare, connector: new SystemdTunnelConnector(`${path.resolve(dbPath)}.cloudflared-token`, connectorUnit(cloudflare.tunnelName)) };
  } catch (error) {
    console.error(`Cloudflare tunnels are off: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

export async function startServer(overrides: Partial<AppOptions> & { port?: number; hostname?: string } = {}) {
  const port = overrides.port ?? Number(process.env.PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be an integer from 0 to 65535');
  const dbPath = overrides.dbPath ?? panelDbPath();
  const app = await createApp({
    dbPath,
    tunnelOptions: cloudflareTunnels(dbPath),
    staticDir: path.join(PROJECT_ROOT, 'dist'),
    bookmarksPath: path.join(PROJECT_ROOT, 'data/bookmarks.html'),
    agentThreadCheckMs: 10 * 60 * 1000,
    ...overrides,
  });
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      port, hostname: overrides.hostname ?? process.env.HOST ?? DEFAULT_BIND_HOST,
      maxRequestBodySize: 6 * 1024 * 1024,
      idleTimeout: 60,
      fetch: app.fetch,
      error: () => Response.json({ error: 'Internal server error' }, { status: 500 }),
    });
  } catch (error) {
    await app.close();
    throw error;
  }
  let stopping: Promise<void> | null = null;
  const stop = () => {
    if (!stopping) {
      stopping = (async () => {
        await server.stop(false);
        await app.close();
      })();
    }
    return stopping;
  };
  return { server, app, stop };
}

if (import.meta.main) {
  const instance = await startServer();
  console.log(`Project Shelf listening on ${instance.server.url}`);
  let signalled = false;
  const shutdown = async () => {
    if (signalled) return;
    signalled = true;
    try { await instance.stop(); }
    catch (error) { console.error('Shutdown failed:', error); process.exitCode = 1; }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
