import { afterEach, describe, expect, test } from 'bun:test';
import { appBaseUrl, bridgeUrl, checkConnection, checkPairing, extensionSnapshotKey, healthUrl, isUnpairedAnswer, manageUrl, normalizeUrl, parseSettings, permissionOrigin } from '../extension/src/core';
import { BRIDGE_CHANNEL, refusedRequestId, replyResponse, trustedParent, validApiRequest } from '../extension/src/protocol';
import { api, isUnpaired, UNPAIRED_EVENT } from '../src/web-sdk/api';
import { UNPAIRED_CODE } from '../shared/auth';
import { configurePlatform } from '../src/web-sdk/platform';
import { readSnapshot, saveSnapshot } from '../src/offline';
import { project } from './helpers';

afterEach(() => configurePlatform({}));

describe('Chrome companion settings', () => {
  test('normalizes HTTP(S) addresses without losing paths, ports, queries, or fragments', () => {
    expect(normalizeUrl('  http://beelinkk:4958  ')).toBe('http://beelinkk:4958/');
    expect(normalizeUrl('https://shelf.example.test/shelf/?q=one%20two#manage/services'))
      .toBe('https://shelf.example.test/shelf/?q=one%20two#manage/services');
    expect(normalizeUrl('http://[::1]:4958/')).toBe('http://[::1]:4958/');
  });

  test('rejects executable, local-file, credential-bearing, and malformed destinations', () => {
    for (const input of ['javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd',
      'chrome://newtab', 'beelinkk:4958', '', 'http://name:password@beelinkk:4958/',
      'https://example.test/a b', 'https://exam\nple.test/', 'http://beelinkk:99999/', 'https://*.example.test/', 'http://*/']) {
      expect(() => normalizeUrl(input)).toThrow();
    }
  });

  test('distinguishes an unconfigured profile from corrupt settings', () => {
    expect(parseSettings(undefined)).toBeNull();
    expect(parseSettings(null)).toBeNull();
    expect(parseSettings({ url: 'http://beelinkk:4958', checkBeforeOpen: false }))
      .toEqual({ url: 'http://beelinkk:4958/' });
    expect(parseSettings({ url: 'https://example.test/' })).toEqual({ url: 'https://example.test/' });
    for (const input of [{}, 'url', { url: false },
      { url: 'javascript:alert(1)', checkBeforeOpen: true }]) {
      expect(() => parseSettings(input)).toThrow();
    }
  });

  test('requests only the configured scheme/hostname, with Chrome’s all-port semantics', () => {
    expect(permissionOrigin('http://beelinkk:4958/shelf/?q=1#home')).toBe('http://beelinkk/*');
    expect(permissionOrigin('https://shelf.example.test/')).toBe('https://shelf.example.test/*');
    expect(permissionOrigin('http://[::1]:4958/')).toBe('http://[::1]/*');
  });

  test('Manage changes only the hash; health uses the app base path without user query data', () => {
    const url = 'https://shelf.example.test:8443/shelf/?q=private#manage/services';
    expect(manageUrl(url)).toBe('https://shelf.example.test:8443/shelf/?q=private#manage');
    expect(healthUrl(url)).toBe('https://shelf.example.test:8443/shelf/api/health');
    expect(healthUrl('http://beelinkk:4958/')).toBe('http://beelinkk:4958/api/health');
    expect(healthUrl('http://beelinkk:4958/shelf')).toBe('http://beelinkk:4958/shelf/api/health');
  });

  test('scopes the bridge and local snapshot to the actual server, not a route fragment', () => {
    const url = 'https://shelf.example.test:8443/shelf/?secret=private#manage/services';
    expect(appBaseUrl(url)).toBe('https://shelf.example.test:8443/shelf/');
    expect(bridgeUrl(url)).toBe('https://shelf.example.test:8443/shelf/api/extension/bridge');
    expect(extensionSnapshotKey(url)).toBe(extensionSnapshotKey('https://shelf.example.test:8443/shelf/'));
    expect(extensionSnapshotKey(url)).not.toBe(extensionSnapshotKey('https://shelf.example.test:8444/shelf/'));
    expect(extensionSnapshotKey(url)).not.toBe(extensionSnapshotKey('https://shelf.example.test:8443/other/'));
  });

  test('switching servers never shows another server’s cached projects', () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
    configurePlatform({ snapshotKey: extensionSnapshotKey('http://one.test:4958/') });
    saveSnapshot([{ ...project('/tmp/opencode/extension-fixture'), runtime: { status: 'running', mode: 'dev', pid: 123, startedAt: null, exitCode: null } }], null, storage);
    expect(readSnapshot(storage)?.projects).toHaveLength(1);
    expect(readSnapshot(storage)?.projects[0]).not.toHaveProperty('runtime');
    configurePlatform({ snapshotKey: extensionSnapshotKey('http://two.test:4958/') });
    expect(readSnapshot(storage)).toBeNull();
    configurePlatform({ snapshotKey: extensionSnapshotKey('http://one.test:4958/') });
    expect(readSnapshot(storage)?.projects).toHaveLength(1);
  });
});

describe('extension bridge boundaries', () => {
  const request = { channel: BRIDGE_CHANNEL, type: 'request', id: '12345678-1234-1234-1234-123456789abc', path: '/projects', method: 'GET' };

  test('only accepts bounded API requests, never arbitrary URLs, traversal, headers, or methods', () => {
    expect(validApiRequest(request)).toBe(true);
    expect(validApiRequest({ ...request, path: '/projects/project-id/start', method: 'POST', body: '{"mode":"dev"}' })).toBe(true);
    expect(validApiRequest({ ...request, path: '/projects/reorder', method: 'POST', body: '{"kind":"service","ids":[],"previousIds":[]}' })).toBe(true);
    for (const path of ['https://evil.test/', '//evil.test/', '/../../scan', '/projects/%2e%2e', '/projects/id/../../settings', '/projects?q=private', '/extension/bridge', '/projects/id/logo']) {
      expect(validApiRequest({ ...request, path })).toBe(false);
    }
    expect(validApiRequest({ ...request, method: 'PUT' })).toBe(false);
    expect(validApiRequest({ ...request, body: {} })).toBe(false);
    expect(validApiRequest({ ...request, body: 'x'.repeat(5 * 1024 * 1024 + 1) })).toBe(false);
    expect(validApiRequest({ ...request, id: 'invalid' })).toBe(false);
  });

  test('allows the tunnel, restart, stop, and runtime-target routes, each only as a bounded fixed path', () => {
    const id = '12345678-1234-1234-1234-123456789abc';
    for (const [path, method] of [
      ['/projects/project-id/tunnel', 'POST'], ['/projects/project-id/tunnel', 'DELETE'], ['/projects/project-id/restart', 'POST'],
      [`/agent-servers/${id}/tunnel`, 'POST'], [`/agent-servers/${id}/tunnel`, 'DELETE'], [`/agent-servers/${id}/restart`, 'POST'], [`/agent-servers/${id}/stop`, 'POST'],
      [`/runtime-targets?url=${encodeURIComponent('http://beelinkk:5173/page?a=1&b=%20#frag')}`, 'GET'],
    ] as const) {
      expect(validApiRequest({ ...request, path, method, body: '{}' })).toBe(true);
    }
    for (const path of ['/projects/id/tunnel/extra', '/projects/id/restart/extra', '/projects/id/../tunnel', '/agent-servers/ID/restart', '/agent-servers/not_a_uuid/tunnel', `/agent-servers/${id}/stop/extra`,
      '/runtime-targets', '/runtime-targets?', '/runtime-targets?url=', '/runtime-targets?url=http://beelinkk:5173/', '/runtime-targets?url=a&url=b', '/runtime-targets?other=1',
      '/runtime-targets?url=a#b', '/runtime-targets/../settings', '/runtime-targets?url=a/../b', `/runtime-targets?url=${'a'.repeat(4097)}`, '/projects?url=a', '/projects/id/logo']) {
      expect(validApiRequest({ ...request, path })).toBe(false);
    }
  });

  test('allows the device pairing routes, each only as a fixed path', () => {
    const id = '12345678-1234-1234-1234-123456789abc';
    for (const [path, method] of [['/auth/status', 'GET'], ['/auth/pair', 'POST'], ['/auth/enable', 'POST'], ['/auth/codes', 'POST'],
      ['/auth/sessions', 'GET'], ['/auth/sessions', 'DELETE'], [`/auth/sessions/${id}`, 'PATCH'], [`/auth/sessions/${id}`, 'DELETE']] as const) {
      expect(validApiRequest({ ...request, path, method })).toBe(true);
    }
    for (const path of ['/auth', '/auth/', '/auth/status/extra', '/auth/sessions/not-a-session', `/auth/sessions/${id}/extra`, '/auth/../settings', '/auth/status?x=1', '/auth/logout']) {
      expect(validApiRequest({ ...request, path })).toBe(false);
    }
  });

  test('answers a well-formed request it will not run with an error instead of leaving the page waiting', () => {
    expect(refusedRequestId({ ...request, path: '/extension/bridge' })).toBe(request.id);
    expect(refusedRequestId({ ...request, method: 'PUT' })).toBe(request.id);
    expect(refusedRequestId(request)).toBeNull();
    for (const input of [null, 'x', { ...request, id: 'not-an-id', path: '/nope' }, { ...request, channel: 'other', path: '/nope' }, { ...request, type: 'cancel', path: '/nope' }]) {
      expect(refusedRequestId(input)).toBeNull();
    }
  });

  test('passes an unpaired refusal through unchanged, so the app client sees code "unpaired"', async () => {
    const refusal = { error: 'Pair this browser to use Project Shelf.', code: UNPAIRED_CODE };
    const reply = { channel: BRIDGE_CHANNEL, type: 'reply', id: request.id, status: 401, data: refusal } as const;
    const response = replyResponse(reply);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(refusal);
    expect(() => replyResponse({ ...reply, status: undefined, error: 'Could not reach your Shelf server.' })).toThrow('Could not reach');
    expect(() => replyResponse({ ...reply, status: 99 })).toThrow('Invalid server response');

    // End to end through the shared API client as the extension new tab configures it.
    const events: Event[] = [];
    const target = new EventTarget();
    const previous = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = target;
    target.addEventListener(UNPAIRED_EVENT, event => events.push(event));
    configurePlatform({ request: async () => replyResponse(reply) });
    try {
      const error = await api.projects().then(() => null, (caught: unknown) => caught);
      expect(isUnpaired(error)).toBe(true);
      expect(error).toMatchObject({ status: 401, code: UNPAIRED_CODE, message: refusal.error });
      expect(events).toHaveLength(1);
    } finally { (globalThis as { window?: unknown }).window = previous; }
  });

  test('requires both the exact extension origin and the actual parent window', () => {
    const parent = {} as Window;
    const other = {} as Window;
    const id = 'abcdefghijklmnopabcdefghijklmnop';
    expect(trustedParent(`chrome-extension://${id}`, id, parent, parent)).toBe(true);
    expect(trustedParent('https://evil.test', id, parent, parent)).toBe(false);
    expect(trustedParent('chrome-extension://pppppppppppppppppppppppppppppppp', id, parent, parent)).toBe(false);
    expect(trustedParent(`chrome-extension://${id}`, id, other, parent)).toBe(false);
  });
});

describe('pairing status from extension pages', () => {
  const answer = (status: number, body: unknown) => (async () => Response.json(body, { status })) as unknown as typeof fetch;

  test('recognizes only the gate’s 401 with code "unpaired"', () => {
    expect(isUnpairedAnswer(401, { error: 'x', code: 'unpaired' })).toBe(true);
    for (const [status, body] of [[401, { error: 'x' }], [403, { code: 'unpaired' }], [401, null], [401, 'unpaired'], [200, { code: 'unpaired' }]] as const) {
      expect(isUnpairedAnswer(status, body)).toBe(false);
    }
  });

  test('asks the panel with this browser’s cookies and reads the answer', async () => {
    let requested = '';
    let options: RequestInit | undefined;
    const request = (async (url: string | URL | Request, init?: RequestInit) => {
      requested = String(url); options = init;
      return Response.json({ required: true, paired: true, session: null });
    }) as typeof fetch;
    expect(await checkPairing('http://beelinkk:4958/shelf/?secret=1#manage', request)).toBe('paired');
    expect(requested).toBe('http://beelinkk:4958/shelf/api/auth/status');
    expect(options).toMatchObject({ credentials: 'include', cache: 'no-store', redirect: 'error' });
    expect(await checkPairing('http://beelinkk:4958/', answer(200, { required: true, paired: false, session: null }))).toBe('unpaired');
    expect(await checkPairing('http://beelinkk:4958/', answer(401, { error: 'Pair first', code: 'unpaired' }))).toBe('unpaired');
    expect(await checkPairing('http://beelinkk:4958/', answer(200, { required: false, paired: false, session: null }))).toBe('off');
    // A server from before pairing has no status route.
    expect(await checkPairing('http://beelinkk:4958/', answer(404, { error: 'API route not found' }))).toBe('off');
    await expect(checkPairing('http://beelinkk:4958/', answer(500, { error: 'boom' }))).rejects.toThrow('HTTP 500');
  });
});

describe('Chrome companion connection check', () => {
  const respond = (response: Response) => (async () => response) as unknown as typeof fetch;

  test('validates the real health response and never caches, follows redirects, or sends cookies', async () => {
    let requested = '';
    let options: RequestInit | undefined;
    const request = (async (url: string | URL | Request, init?: RequestInit) => {
      requested = String(url);
      options = init;
      return Response.json({ ok: true });
    }) as typeof fetch;
    await checkConnection('http://beelinkk:4958/?secret=private#manage', request);
    expect(requested).toBe('http://beelinkk:4958/api/health');
    expect(options).toMatchObject({ cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
    expect(options?.signal).toBeInstanceOf(AbortSignal);
  });

  test('does not mistake an error, login HTML, or another server for a healthy shelf', async () => {
    await expect(checkConnection('http://beelinkk:4958/', respond(new Response('Unavailable', { status: 503 }))))
      .rejects.toThrow('HTTP 503');
    for (const response of [new Response('<html>Login</html>'), Response.json({ ok: false }), Response.json({}), Response.json(null)]) {
      await expect(checkConnection('http://beelinkk:4958/', respond(response)))
        .rejects.toThrow('did not return a Project Shelf health response');
    }
  });

  test('turns network errors into an actionable retry message', async () => {
    const request = (async () => { throw new TypeError('Failed to fetch'); }) as unknown as typeof fetch;
    await expect(checkConnection('http://beelinkk:4958/', request)).rejects.toThrow('Check the server, network, or Tailscale');
  });

  test('bounds slow requests and aborts them', async () => {
    let aborted = false;
    const request = ((_url: unknown, options?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => { aborted = true; reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
    })) as unknown as typeof fetch;
    await expect(checkConnection('http://beelinkk:4958/', request, 15)).rejects.toThrow('took too long');
    expect(aborted).toBe(true);
  });
});
