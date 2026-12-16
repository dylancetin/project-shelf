import { describe, expect, test } from 'bun:test';
import { isActiveStatus, MANAGE_PROJECT_HASH, manageProjectHash, manageProjectHref, projectUrl } from '../shared/projects';
import { projectPageOrigins } from '../shared/runtime-targets';
import { projectTunnelAccess } from '../shared/tunnels';
import type { TunnelAccess } from '../shared/tunnels';

describe('projectUrl', () => {
  test('applies the hostname override and keeps protocol, port, path, query and fragment', () => {
    expect(projectUrl({ url: 'https://localhost:5173/app/?q=1#top', port: 9999, hostname: 'beelinkk' })).toBe('https://beelinkk:5173/app/?q=1#top');
    expect(projectUrl({ url: 'http://app.tail750ac6.ts.net/', port: null, hostname: '' })).toBe('http://app.tail750ac6.ts.net/');
  });

  test('falls back to the port on localhost, then on the override', () => {
    expect(projectUrl({ url: '', port: 3000, hostname: '' })).toBe('http://localhost:3000/');
    expect(projectUrl({ url: '', port: 3000, hostname: '192.168.1.50' })).toBe('http://192.168.1.50:3000/');
  });

  test('has no address without an http(s) URL or port', () => {
    expect(projectUrl({ url: '', port: null, hostname: 'beelinkk' })).toBe('');
    expect(projectUrl({ url: 'ftp://localhost/files', port: 21, hostname: '' })).toBe('');
    expect(projectUrl({ url: 'not a url', port: 3000, hostname: '' })).toBe('');
  });

  test('is the origin the bubble may frame for a hostname override', () => {
    const project = { url: 'http://localhost:5173/app', port: null, hostname: 'beelinkk' };
    expect(projectPageOrigins(project, { loopback: true })).toEqual(['http://localhost:5173', new URL(projectUrl(project)).origin]);
    expect(projectPageOrigins({ ...project, hostname: '' }, { loopback: true })).toEqual(['http://localhost:5173']);
  });
});

test('a process may be up while it is running, starting or stopping', () => {
  expect(['running', 'starting', 'stopping', 'stopped', 'failed', 'unknown'].filter(status => isActiveStatus(status as never))).toEqual(['running', 'starting', 'stopping']);
});

describe('projectTunnelAccess', () => {
  const layered: TunnelAccess = { allowedEmails: ['a@example.com'], source: 'project', from: [{ id: 'p1', name: 'Parent' }] };

  test('prefers the server-computed access', () => {
    expect(projectTunnelAccess({ kind: 'project', tunnelAccess: layered, tunnelAllowedEmails: ['b@example.com'] })).toBe(layered);
  });

  test('falls back to the project\'s own list for servers that predate layered access', () => {
    expect(projectTunnelAccess({ kind: 'project', tunnelAllowedEmails: ['b@example.com'] })).toEqual({ allowedEmails: ['b@example.com'], source: 'own', from: [] });
    expect(projectTunnelAccess({ kind: 'project' })).toEqual({ allowedEmails: [], source: 'none', from: [] });
  });

  test('services have no tunnel access', () => {
    expect(projectTunnelAccess({ kind: 'service', tunnelAllowedEmails: ['b@example.com'] })).toBeNull();
  });
});

describe('manage project links', () => {
  test('encode the id, and the dashboard route parses it back', () => {
    const id = 'a b/c?d#e%f';
    expect(manageProjectHash(id)).toBe('#manage/project/a%20b%2Fc%3Fd%23e%25f');
    expect(manageProjectHref(id)).toBe('/#manage/project/a%20b%2Fc%3Fd%23e%25f');
    const encoded = MANAGE_PROJECT_HASH.exec(manageProjectHash(id))?.[1];
    expect(encoded && decodeURIComponent(encoded)).toBe(id);
    expect(MANAGE_PROJECT_HASH.test('#manage/project/')).toBe(false);
  });
});
