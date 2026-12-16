import type { Project } from '../shared/types';
import type { TunnelState } from '../shared/tunnels';
import type { ProcessRuntime } from './processes';
import type { ProjectData } from './store';
import type { ProjectAccessFields } from './tunnel-access';

/**
 * The API shape of a registration: its stored fields, the server-computed tunnel access fields (none for
 * services), and the managed process state with the project's tunnel.
 */
export function projectView(data: ProjectData, runtime: ProcessRuntime, tunnel: TunnelState | null, access: ProjectAccessFields): Project {
  return { ...data, ...access, runtime: { ...runtime, tunnel } };
}
