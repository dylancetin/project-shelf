import { readFile, stat } from 'node:fs/promises';
import { importBookmarks } from './bookmarks';
import { errorMessage } from './errors';
import type { Store } from './store';

export interface BootstrapOptions {
  /** Scan the configured roots (the app's shared, deduplicated scan). */
  scan: () => Promise<unknown>;
  /** Netscape bookmark export imported once on first run; a missing file is skipped silently. */
  bookmarksPath?: string;
  /** Larger bookmark files are skipped. */
  maxBookmarkBytes: number;
}

/**
 * First-run seeding: scan the discovery roots, import the bookmark export, then
 * mark the database bootstrapped so later starts (and user edits) are left alone.
 * Scan failures reject without setting the flag, so the next start retries.
 */
export async function bootstrapShelf(store: Store, options: BootstrapOptions): Promise<void> {
  if (store.getValue('bootstrapComplete')) return;
  await options.scan();
  if (options.bookmarksPath) {
    try {
      const info = await stat(options.bookmarksPath);
      if (info.isFile() && info.size <= options.maxBookmarkBytes) {
        importBookmarks(store, await readFile(options.bookmarksPath, 'utf8'));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`Bookmark seed skipped: ${errorMessage(error)}`);
    }
  }
  store.setValue('bootstrapComplete', new Date().toISOString());
}
