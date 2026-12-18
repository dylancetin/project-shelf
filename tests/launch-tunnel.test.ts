import { afterEach, describe, expect, test } from 'bun:test';
import { launchAndOpenTunnel } from '../src/web-sdk/tunnel-actions';
import { configurePlatform } from '../src/web-sdk/platform';
import type { Project, RunMode, RunStatus } from '../shared/types';

afterEach(() => configurePlatform({}));

// Records what Home and the embed send when the tunnel switch is turned on, without a server or Cloudflare.
function recordRequests() {
  const calls: string[] = [];
  configurePlatform({
    request: async (path, init) => {
      calls.push(`${init.method ?? 'GET'} ${path}`);
      const project = { id: 'p1', name: path.endsWith('/launch') ? 'after launch' : 'after tunnel' };
      return Response.json(path.endsWith('/tunnel') ? { project, tunnel: { status: 'open' } } : { project });
    },
  });
  return calls;
}

const project = (status: RunStatus, mode: RunMode | null) => ({ id: 'p1', runtime: { status, mode } }) as unknown as Pick<Project, 'id' | 'runtime'>;

describe('launchAndOpenTunnel', () => {
  test('starts or reuses development first, then opens the tunnel', async () => {
    for (const [status, mode] of [['stopped', null], ['running', 'dev'], ['failed', 'prod'], ['starting', 'prod']] as const) {
      const calls = recordRequests();
      const seen: string[] = [];
      const tunnel = await launchAndOpenTunnel(project(status, mode), next => seen.push(next.name));
      expect(calls).toEqual(['POST /projects/p1/launch', 'POST /projects/p1/tunnel']);
      expect(seen).toEqual(['after launch', 'after tunnel']);
      expect(tunnel).toEqual({ status: 'open' } as never);
    }
  });

  test('opens the tunnel directly when production is already serving', async () => {
    const calls = recordRequests();
    const seen: string[] = [];
    await launchAndOpenTunnel(project('running', 'prod'), next => seen.push(next.name));
    expect(calls).toEqual(['POST /projects/p1/tunnel']);
    expect(seen).toEqual(['after tunnel']);
  });

  test('a failed launch does not open the tunnel', async () => {
    const calls: string[] = [];
    configurePlatform({ request: async (path, init) => { calls.push(`${init.method} ${path}`); return Response.json({ error: 'No development command.' }, { status: 400 }); } });
    await expect(launchAndOpenTunnel(project('stopped', null), () => {})).rejects.toThrow('No development command.');
    expect(calls).toEqual(['POST /projects/p1/launch']);
  });
});
