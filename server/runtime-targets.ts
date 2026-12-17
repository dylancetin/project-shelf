import { isLoopbackHostname } from '../shared/hostnames';
import { effectivePort, resolveRuntimeTargets, type RuntimeTarget } from '../shared/runtime-targets';
import type { AgentServers } from './agent-servers';
import { TRUSTED_PANEL_ORIGIN } from './config';
import type { ProjectService } from './projects';
import type { Store } from './store';

export interface RuntimeTargetsDeps {
  projects: Pick<ProjectService, 'list'>;
  agentServers: Pick<AgentServers, 'list'>;
  store: Pick<Store, 'settings'>;
}

/** How the panel was reached: the request's own address and the listener port Bun reports, if any. */
export interface PanelRequest { url: URL; port: number | undefined }

/**
 * Gathers the registered projects, the agent previews on the page's port, the Settings hostnames and the
 * panel's own origins, and resolves which runtimes serve a browser `page` (`GET /api/runtime-targets`).
 */
export function createRuntimeTargets({ projects, agentServers, store }: RuntimeTargetsDeps) {
  return {
    async resolve(page: URL, reached: PanelRequest): Promise<RuntimeTarget[]> {
      // Only a preview on this port can match, so skip checking every preview's systemd unit and listener.
      const agentServersOnPort = await agentServers.list(effectivePort(page));
      return resolveRuntimeTargets(page, {
        projects: projects.list(),
        agentServers: agentServersOnPort,
        hostnames: store.settings().hostnames,
        panel: { port: reached.port ?? null, origins: [reached.url.origin, TRUSTED_PANEL_ORIGIN], loopback: isLoopbackHostname(reached.url.hostname) },
      });
    },
  };
}
