import type { Project } from '../../shared/types';
import type { TunnelState } from '../../shared/tunnels';
import { api } from './api';

/**
 * Opens a project's Cloudflare tunnel the way Home and the embed both do: unless production is
 * already serving, start or reuse development and wait until it answers locally, then open the tunnel.
 * `onProject` receives each updated project (after launch, then after opening); errors propagate.
 */
export async function launchAndOpenTunnel(project: Pick<Project, 'id' | 'runtime'>, onProject: (project: Project) => void): Promise<TunnelState> {
  if (!(project.runtime.status === 'running' && project.runtime.mode === 'prod')) onProject((await api.launch(project.id)).project);
  const result = await api.openTunnel(project.id);
  onProject(result.project);
  return result.tunnel;
}
