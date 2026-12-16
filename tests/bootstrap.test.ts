import { expect, test } from 'bun:test';
import path from 'node:path';
import { createApp } from '../server/app';
import { cleanup, files, fixture } from './helpers';

test('first-run bootstrap scans roots and seeds bookmarks once, then leaves later starts alone', async () => {
  const root = await fixture();
  try {
    await files(root, {
      'projects/alpha/package.json': JSON.stringify({ name: 'alpha', scripts: { dev: 'vite --port 5173' } }),
      'bookmarks.html': '<a href="http://beelinkk:8081/">Downloads</a>',
    });
    const dbPath = path.join(root, 'panel.sqlite');
    const options = { dbPath, bookmarksPath: path.join(root, 'bookmarks.html'), initialSettings: { roots: [path.join(root, 'projects')] } };
    let app = await createApp(options);
    try {
      expect(app.store.list().map(item => item.name).sort()).toEqual(['Downloads', 'alpha']);
      expect(app.store.getValue('bootstrapComplete')).toBeString();
      for (const item of app.store.list()) app.store.remove(item.id);
    } finally { await app.close(); }
    // Bootstrapped: neither the scan nor the bookmark seed runs again, so deletions stick.
    app = await createApp(options);
    try { expect(app.store.list()).toEqual([]); }
    finally { await app.close(); }
  } finally { await cleanup(root); }
});

test('a missing bookmark export does not block bootstrap', async () => {
  const root = await fixture();
  try {
    const app = await createApp({ dbPath: path.join(root, 'panel.sqlite'), bookmarksPath: path.join(root, 'absent.html'), initialSettings: { roots: [] } });
    try { expect(app.store.getValue('bootstrapComplete')).toBeString(); }
    finally { await app.close(); }
  } finally { await cleanup(root); }
});
