import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

// `/embed.html` must not pull in the dashboard: src/embed/** reaches the rest of src/ only through
// the browser SDK (src/web-sdk/) and the UI kit (src/web-ui-kit/), and the kit itself never imports
// dashboard files. The SDK stays free of React so non-UI callers can use it.
const root = path.resolve(import.meta.dir, '..');
const src = path.join(root, 'src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sources(full) : /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

/** Every module specifier a file imports or re-exports, resolved to a repo-relative path when it is relative. */
function imports(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  return [...text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"]+)['"]/g)].map(match => {
    const specifier = match[1]!;
    return specifier.startsWith('.') ? path.relative(root, path.resolve(path.dirname(file), specifier)) : specifier;
  });
}

const kit = ['src/web-sdk/', 'src/web-ui-kit/'];
const inside = (target: string, folders: string[]) => folders.some(folder => target.startsWith(folder));

function violations(folder: string, allowedInSrc: string[]) {
  return sources(path.join(src, folder)).flatMap(file => imports(file)
    .filter(target => target.startsWith('src/') && !inside(target, allowedInSrc))
    .map(target => `${path.relative(root, file)} -> ${target}`));
}

test('the embed reaches src/ only through the SDK and the UI kit', () => {
  expect(violations('embed', ['src/embed/', ...kit])).toEqual([]);
});

test('the SDK and the UI kit never import dashboard files', () => {
  expect(violations('web-sdk', ['src/web-sdk/'])).toEqual([]);
  expect(violations('web-ui-kit', kit)).toEqual([]);
});

test('the SDK does not depend on React', () => {
  const react = sources(path.join(src, 'web-sdk')).flatMap(file => imports(file)
    .filter(target => target === 'react' || target.startsWith('react-') || target.startsWith('react/') || target.startsWith('@phosphor-icons/'))
    .map(target => `${path.relative(root, file)} -> ${target}`));
  expect(react).toEqual([]);
});
