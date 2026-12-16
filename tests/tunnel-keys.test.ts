import { describe, expect, test } from 'bun:test';
import { agentTunnel, parseTunnelKey, projectTunnel } from '../server/tunnels';

describe('tunnel keys', () => {
  test('parseTunnelKey inverts projectTunnel and agentTunnel, including ids containing ":"', () => {
    for (const id of ['abc123', 'with:colon', ':leading', '']) {
      expect(parseTunnelKey(projectTunnel(id))).toEqual({ kind: 'project', id });
      expect(parseTunnelKey(agentTunnel(id))).toEqual({ kind: 'agent', id });
    }
  });

  test('unknown or unparseable keys parse to null', () => {
    for (const key of ['', 'project', 'agent', 'service:x', 'Project:x', ':x']) expect(parseTunnelKey(key)).toBeNull();
  });
});
