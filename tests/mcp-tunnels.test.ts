import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../server/app';
import type { AgentServer } from '../shared/agent-servers';
import type { TunnelState } from '../shared/tunnels';
import type { Project } from '../shared/types';
import { activeThreads, cleanup, FakeAgentSupervisor, FakeCloudflare, files, fixture, project, request, shellCommand } from './helpers';

const HOSTNAME = /^[a-z]+-[a-z]+-[a-z]+-tunnel\.example\.com$/;
const THREAD = 'fixture-thread';

// Real TunnelManager behind the MCP; the Cloudflare API and the cloudflared connector are fakes.
describe('Cloudflare tunnels through the agent MCP', () => {
  let root: string;
  let app: Awaited<ReturnType<typeof createApp>>;
  let http: ReturnType<typeof Bun.serve>;
  let client: Client;
  let cf: FakeCloudflare;
  let supervisor: FakeAgentSupervisor;
  let token: string;

  beforeEach(async () => {
    root = await fixture();
    cf = new FakeCloudflare();
    supervisor = new FakeAgentSupervisor();
    app = await createApp({ dbPath: `${root}/panel.sqlite`, bootstrap: false, initialSettings: { roots: [] }, agentSupervisor: supervisor, t3Threads: activeThreads,
      processOptions: { stopGraceMs: 150 }, launchOptions: { timeoutMs: 3000 }, tunnelOptions: cf.options() });
    http = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
    token = (await Bun.file(`${root}/panel.sqlite.mcp.json`).json()).bearerToken;
    client = new Client({ name: 'tunnel-tools-fixture', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
  });

  afterEach(async () => {
    await client.close();
    await http.stop(true);
    await app.close();
    cf.stop();
    await cleanup(root);
  });

  async function tool(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text: string }[];
    return { isError: result.isError === true, text: content.filter(item => item.type === 'text').map(item => item.text).join('\n') };
  }
  function data<T>(result: { isError: boolean; text: string }): T {
    if (result.isError) throw new Error(`Tool error: ${result.text}`);
    return JSON.parse(result.text) as T;
  }
  const preview = async (name = 'Tunnel preview') => data<AgentServer>(await tool('add', { name, cwd: root, command: 'fixture', threadId: THREAD }));
  const listed = async () => {
    const resource = await client.readResource({ uri: 'shelf://agent-servers' });
    return JSON.parse((resource.contents[0] as { text: string }).text) as AgentServer[];
  };

  test('tools are listed next to the preview and project tools', async () => {
    expect((await client.listTools()).tools.map(item => item.name).sort()).toEqual(['add', 'delete', 'project_logs', 'project_run', 'project_tunnel_close', 'project_tunnel_open',
      'projects_list', 'restart', 'stop', 'tunnel_close', 'tunnel_open']);
  });

  test('tunnel_open returns the public URL and the preview, reuses an open tunnel, and tunnel_close removes it', async () => {
    const server = await preview();
    expect(server.tunnel).toBeNull();
    const opened = data<{ url: string; tunnel: TunnelState; server: AgentServer }>(await tool('tunnel_open', { id: server.id }));
    expect(opened.url).toMatch(/^https:\/\//);
    const host = new URL(opened.url).hostname;
    expect(host).toMatch(HOSTNAME);
    expect(opened.tunnel).toMatchObject({ status: 'running', url: opened.url, port: server.port, allowedEmails: [] });
    expect(opened.server).toMatchObject({ id: server.id, port: server.port, tunnel: opened.tunnel });
    // The same path the dashboard uses: one named tunnel, a route to the preview's port, a proxied CNAME, the connector.
    expect(cf.routes()).toEqual([{ hostname: host, service: `http://127.0.0.1:${server.port}` }]);
    expect(cf.record(host)).toMatchObject({ type: 'CNAME', proxied: true });
    expect(cf.connector.running).toBe(true);

    // Visible in the resource and in add/restart/stop results.
    expect((await listed()).find(item => item.id === server.id)!.tunnel).toEqual(opened.tunnel);
    expect((await preview()).tunnel).toEqual(opened.tunnel); // add retry with the same inputs reuses it
    expect(data<AgentServer>(await tool('restart', { id: server.id })).tunnel).toEqual(opened.tunnel);
    expect(data<AgentServer>(await tool('stop', { id: server.id })).tunnel).toEqual(opened.tunnel);
    data(await tool('restart', { id: server.id }));

    // Opening again reuses the open tunnel: same URL, no new DNS record or Cloudflare tunnel.
    const again = data<{ url: string; tunnel: TunnelState }>(await tool('tunnel_open', { id: server.id }));
    expect(again.url).toBe(opened.url);
    expect(again.tunnel.startedAt).toBe(opened.tunnel.startedAt);
    expect(cf.dns).toHaveLength(1);
    expect(cf.tunnels).toHaveLength(1);

    // An agent cannot delete a tunneled preview until the tunnel is closed.
    const refused = await tool('delete', { id: server.id });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('tunnel_close');

    const closed = data<{ ok: boolean; server: AgentServer }>(await tool('tunnel_close', { id: server.id }));
    expect(closed).toMatchObject({ ok: true, server: { id: server.id, tunnel: null, status: 'running' } });
    expect(cf.record(host)).toBeNull();
    expect(cf.routes()).toEqual([]);
    expect(cf.connector.running).toBe(false);
    expect((await listed()).find(item => item.id === server.id)!.tunnel).toBeNull();
    expect(data<{ ok: boolean }>(await tool('tunnel_close', { id: server.id })).ok).toBe(true); // repeated close is safe

    // Reopening keeps the reserved name, so the link is the same.
    expect(data<{ url: string }>(await tool('tunnel_open', { id: server.id })).url).toBe(opened.url);
    data(await tool('tunnel_close', { id: server.id }));
    data(await tool('delete', { id: server.id }));
    expect(app.tunnels.get(`agent:${server.id}`)).toBeNull();
  });

  test('access follows the preview folder\'s layered rules', async () => {
    app.store.insert(project(root, { name: 'Owner', tunnelAccessMode: 'custom', tunnelAllowedEmails: ['me@example.com'] }));
    const server = await preview();
    const opened = data<{ url: string; tunnel: TunnelState }>(await tool('tunnel_open', { id: server.id }));
    expect(opened.tunnel.allowedEmails).toEqual(['me@example.com']);
    expect(cf.app(new URL(opened.url).hostname)?.rules).toEqual(['me@example.com']);
    data(await tool('tunnel_close', { id: server.id }));
  });

  test('unknown IDs, unready or stopped previews, and invalid IDs are tool errors that never reach Cloudflare', async () => {
    for (const name of ['tunnel_open', 'tunnel_close']) {
      const missing = await tool(name, { id: crypto.randomUUID() });
      expect(missing).toMatchObject({ isError: true, text: expect.stringContaining('Agent server not found') });
      expect((await tool(name, { id: 'not-a-uuid' })).isError).toBe(true);
    }
    const server = await preview();
    supervisor.ready = async () => false;
    expect(await tool('tunnel_open', { id: server.id })).toMatchObject({ isError: true, text: expect.stringContaining('Wait until the preview is ready') });
    data(await tool('stop', { id: server.id }));
    expect(await tool('tunnel_open', { id: server.id })).toMatchObject({ isError: true, text: expect.stringContaining('restart it before opening') });
    for (const name of ['project_tunnel_open', 'project_tunnel_close']) {
      expect(await tool(name, { id: crypto.randomUUID() })).toMatchObject({ isError: true, text: expect.stringContaining('Project not found') });
    }
    expect(cf.calls).toEqual([]);
    expect(app.tunnels.openKeys()).toEqual([]);
  });

  test('without the bearer credential the tunnel tools are refused and nothing opens', async () => {
    const server = await preview();
    const call = (authorization?: string) => app.fetch(new Request('http://127.0.0.1:4958/mcp', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(authorization ? { Authorization: authorization } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tunnel_open', arguments: { id: server.id } } }) }));
    expect((await call()).status).toBe(401);
    expect((await call(`Bearer ${'0'.repeat(64)}`)).status).toBe(401);
    expect(cf.calls).toEqual([]);
    expect(app.tunnels.openKeys()).toEqual([]);
    // With device pairing on, the browser route refuses an unpaired caller; the MCP keeps its own bearer auth.
    app.auth.enable('Fixture browser', { userAgent: 'fixture', address: '127.0.0.1', host: '127.0.0.1' });
    expect(app.auth.required()).toBe(true);
    const route = await app.fetch(new Request(`http://127.0.0.1:4958/api/agent-servers/${server.id}/tunnel`, { method: 'POST' }));
    expect(route.status).toBe(401);
    expect((await route.json()).code).toBe('unpaired');
    expect(cf.calls).toEqual([]);
    const response = await call(`Bearer ${token}`);
    expect(response.status).toBe(200);
    expect((await response.json()).result.isError).not.toBe(true);
    expect(app.tunnels.openKeys()).toEqual([`agent:${server.id}`]);
  });

  test('registered projects get the same tunnel through project_tunnel_open and project_tunnel_close', async () => {
    const reservation = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('reserved') });
    const port = reservation.port!;
    await reservation.stop(true);
    await files(root, { 'dev.ts': `Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('fixture') });` });
    const item = project(root, { port, devCommand: shellCommand(path.join(root, 'dev.ts')) });
    const service = project('', { kind: 'service', url: 'http://localhost:9000/' });
    app.store.insert(item);
    app.store.insert(service);
    expect(await tool('project_tunnel_open', { id: service.id })).toMatchObject({ isError: true, text: expect.stringContaining('Services are links') });
    expect(await tool('project_tunnel_open', { id: item.id })).toMatchObject({ isError: true, text: expect.stringContaining('Start development or production') });
    expect((await app.fetch(request(`/api/projects/${item.id}/launch`, 'POST', {}))).status).toBe(200);
    const opened = data<{ url: string; tunnel: TunnelState; project: Project }>(await tool('project_tunnel_open', { id: item.id }));
    expect(new URL(opened.url).hostname).toMatch(HOSTNAME);
    expect(opened.project.runtime.tunnel).toEqual(opened.tunnel);
    expect(cf.routes()).toEqual([{ hostname: new URL(opened.url).hostname, service: `http://127.0.0.1:${port}` }]);
    // The dashboard sees the same tunnel, and reopening reuses it.
    expect((await (await app.fetch(request('/api/projects'))).json()).projects.find((entry: Project) => entry.id === item.id).runtime.tunnel).toEqual(opened.tunnel);
    expect(data<{ url: string }>(await tool('project_tunnel_open', { id: item.id })).url).toBe(opened.url);
    const closed = data<{ project: Project }>(await tool('project_tunnel_close', { id: item.id }));
    expect(closed.project.runtime).toMatchObject({ status: 'running', tunnel: null });
    expect(cf.routes()).toEqual([]);
    expect((await app.fetch(request(`/api/projects/${item.id}/stop`, 'POST', {}))).status).toBe(200);
  });
});
