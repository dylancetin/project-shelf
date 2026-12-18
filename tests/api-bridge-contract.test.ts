import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createApp } from '../server/app';
import { api } from '../src/web-sdk/api';
import { configurePlatform } from '../src/web-sdk/platform';
import { BRIDGE_CHANNEL, validApiRequest } from '../extension/src/protocol';
import { activeThreads, cleanup, FakeAgentSupervisor, fixture, project } from './helpers';

// Contract: every request the shared client (`api` in src/web-sdk/api.ts) can make must pass the extension
// bridge's allowlist (`validApiRequest` in extension/src/protocol.ts), or the new-tab dashboard refuses it
// at runtime with REFUSED_REQUEST, and must reach a registered server route.
//
// `api` is enumerated, so a function added later is covered without editing this file.

/** `api` members that only build a value and make no request. None today (asset URLs are `apiAsset` in src/web-sdk/platform.ts). */
const NON_REQUESTING: string[] = [];

/**
 * Calls the bridge refuses today, as `METHOD /path`, while the owner decides between a missing bridge route
 * and an intended restriction. Keep empty unless such a gap is recorded as an open question.
 */
const KNOWN_GAPS: string[] = [];

const ID = '00000000-0000-4000-8000-000000000000';

/**
 * One argument that works in every parameter position: a real AbortSignal (accepted where `api` takes a
 * signal) that stringifies to an id-shaped value (paths) and serializes to `{}` (bodies). So no function needs
 * hand-written arguments. Bodies are then invalid on purpose; the server answers 400 from the matched route.
 */
function dummyArgument(): AbortSignal {
  const signal = new AbortController().signal;
  Object.defineProperty(signal, 'toString', { value: () => ID });
  return signal;
}

interface Call { name: string; method: string; path: string; body?: string }

async function recordCalls(): Promise<Call[]> {
  const calls: Call[] = [];
  let current = '';
  configurePlatform({
    request: async (path, init) => {
      calls.push({ name: current, method: init.method ?? 'GET', path, body: typeof init.body === 'string' ? init.body : undefined });
      return Response.json({});
    },
  });
  try {
    for (const [name, fn] of Object.entries(api)) {
      if (NON_REQUESTING.includes(name)) continue;
      current = name;
      const before = calls.length;
      const argument = dummyArgument();
      await (fn as (...args: unknown[]) => unknown)(...Array.from({ length: Math.max(fn.length, 3) }, () => argument));
      if (calls.length === before) throw new Error(`api.${name} made no request; list it in NON_REQUESTING if it only builds a value`);
    }
  } finally {
    configurePlatform({});
  }
  return calls;
}

const label = (call: Call) => `${call.method} ${call.path}`;

describe('api ↔ extension bridge ↔ server routes', () => {
  let calls: Call[];
  beforeAll(async () => { calls = await recordCalls(); });

  test('every api function is exercised', () => {
    const exercised = new Set(calls.map(call => call.name));
    expect(Object.keys(api).filter(name => !NON_REQUESTING.includes(name) && !exercised.has(name))).toEqual([]);
    expect(NON_REQUESTING.filter(name => !(name in api))).toEqual([]);
  });

  test('the extension bridge accepts every api request', () => {
    const refused = calls
      .filter(call => !validApiRequest({ channel: BRIDGE_CHANNEL, type: 'request', id: crypto.randomUUID(), path: call.path, method: call.method, body: call.body }))
      .map(label);
    expect(refused.filter(call => !KNOWN_GAPS.includes(call))).toEqual([]);
    // A gap that is no longer refused must leave the list.
    expect(KNOWN_GAPS.filter(gap => !refused.includes(gap))).toEqual([]);
  });

  describe('server routes', () => {
    let root: string;
    beforeAll(async () => { root = await fixture(); });
    afterAll(async () => { await cleanup(root); });

    test('every api request reaches a registered route', async () => {
      const unrouted: string[] = [];
      for (const call of calls) {
        // A fresh in-memory app per call: no shared state, no Cloudflare config (tunnels answer 503),
        // a fake agent supervisor, pairing off. The one project has no commands, so nothing can start.
        // It exists so project routes reach their handlers: with an unknown id the catch-all answers
        // 404 before it can report a wrong method (405).
        const app = await createApp({ dbPath: ':memory:', bootstrap: false, initialSettings: { roots: [root] },
          agentSupervisor: new FakeAgentSupervisor(), t3Threads: activeThreads });
        try {
          const registered = app.store.insert(project(root));
          const path = call.path.startsWith(`/projects/${ID}`) ? call.path.replace(ID, encodeURIComponent(registered.id)) : call.path;
          const response = await app.fetch(new Request(`http://shelf.test/api${path}`, {
            method: call.method, body: call.body, headers: call.body === undefined ? {} : { 'Content-Type': 'application/json' },
          }));
          const data = await response.clone().json().catch(() => null) as { error?: string } | null;
          if ((response.status === 404 && data?.error === 'API route not found') || response.status === 405) {
            unrouted.push(`${label(call)} → ${response.status} ${data?.error ?? ''}`);
          }
        } finally {
          await app.close();
        }
      }
      expect(unrouted).toEqual([]);
    });
  });
});
