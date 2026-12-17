import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_HOSTNAMES, LOOPBACK_HOSTNAMES } from '../shared/hostnames';

/**
 * Installation constants for this machine, defined once. Importing this module has no side
 * effects, so CLIs (scripts/pair.ts) can use it without booting the server.
 * The built-in server alias set itself stays in shared/hostnames.ts, which the browser also uses.
 */

/** The checkout root: the live database, the built client and the bookmark export live under it. */
export const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));

/** Public port and bind address when PORT and HOST are not set. */
export const DEFAULT_PORT = 4958;
export const DEFAULT_BIND_HOST = '0.0.0.0';

/** Discovery roots and the preferred server hostname for a new database and new registrations. */
export const DEFAULT_ROOTS = ['/home/taytay/.t3/projects', '/home/taytay/.t3-nightly/projects', '/home/taytay/workspace'];
export const DEFAULT_HOSTNAME = DEFAULT_HOSTNAMES[0]!;

/** The TLS reverse proxy in front of the panel: trusted for mutations and as an MCP address. */
export const TRUSTED_PANEL_ORIGIN = 'https://panel.tail750ac6.ts.net';

/** Addresses the MCP endpoint answers on besides the saved Network hostnames: loopback and the proxy. */
export const MCP_ALLOWED_HOSTNAMES: readonly string[] = [...LOOPBACK_HOSTNAMES, new URL(TRUSTED_PANEL_ORIGIN).hostname];

/** The database the live server uses: PANEL_DB_PATH, else data/panel.sqlite in this checkout. */
export function panelDbPath(env: Record<string, string | undefined> = process.env): string {
  return env.PANEL_DB_PATH || path.join(PROJECT_ROOT, 'data/panel.sqlite');
}

