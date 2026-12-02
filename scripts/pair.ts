/**
 * Recovery for device pairing, run on the server:
 *   bun run pair         prints a fresh single-use pairing code (turns pairing on when redeemed)
 *   bun run pair --off   turns pairing off: removes every paired browser and pending code
 * Uses the same database as the server (PANEL_DB_PATH or data/panel.sqlite). The database is in WAL
 * mode, so this works while the server runs; the server reads pairing state on every request.
 */
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { DeviceAuth } from '../server/auth';
import { panelDbPath } from '../server/index';
import { PAIR_HASH_PREFIX } from '../shared/auth';

export function runPairCommand(args: string[], dbPath: string, env: Record<string, string | undefined> = process.env): string {
  const unknown = args.filter(arg => arg !== '--off');
  if (unknown.length) throw new Error(`Unknown argument: ${unknown[0]}. Usage: bun run pair [--off]`);
  if (!existsSync(dbPath)) throw new Error(`No panel database at ${dbPath}. Start Project Shelf once, or set PANEL_DB_PATH to the database the server uses.`);
  const db = new Database(dbPath, { strict: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const auth = new DeviceAuth(db);
    if (args.includes('--off')) {
      auth.disable();
      return 'Pairing is off. Every paired browser and pending code was removed; the panel is open to every browser.';
    }
    const { code, expiresAt } = auth.createCode();
    const settings = db.query("SELECT value FROM preferences WHERE key = 'settings'").get() as { value: string } | null;
    const hostname = settings ? (JSON.parse(settings.value).defaultHostname as string | undefined) : undefined;
    const link = hostname ? `\nOr open: http://${hostname}:${env.PORT || 4958}/${PAIR_HASH_PREFIX}${code}` : '';
    return [
      `Pairing code: ${code}`,
      `Expires: ${new Date(expiresAt).toLocaleString()} (${expiresAt}). Single use.`,
      `Enter it on the browser's pairing screen.${link}`,
      auth.required() ? '' : 'Pairing is currently off; redeeming this code turns it on.',
    ].filter(Boolean).join('\n');
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try { console.log(runPairCommand(Bun.argv.slice(2), panelDbPath())); }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
