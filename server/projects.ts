import path from 'node:path';
import type { LogLine, Project, ProjectKind, RunMode } from '../shared/types';
import { sameMembers } from '../shared/ordering';
import { tunnelPort, type TunnelState } from '../shared/tunnels';
import { ApiError } from './errors';
import { waitForDevelopment, type LaunchOptions } from './launch';
import { copyProject } from './paths';
import type { ProcessManager, ProcessRuntime } from './processes';
import { projectView } from './project-view';
import type { ProjectData, Store } from './store';
import { projectTunnel, type TunnelManager, type TunnelTarget } from './tunnels';
import { tunnelRules, type ProjectAccessFields, type TunnelAccessResolver } from './tunnel-access';
import { duplicateInput, projectInput } from './validation';

/**
 * A value, or a reader that produces it once the per-id lock is held. HTTP routes pass a reader so the request
 * body is read and validated under the lock, as before: concurrent edits apply in arrival order and the
 * registration answers 404 before its body is read. The MCP passes values.
 */
export type LockedInput<T> = T | (() => Promise<T>);
const read = <T>(input: LockedInput<T>): Promise<T> | T => typeof input === 'function' ? (input as () => Promise<T>)() : input;

export interface ProjectServiceDeps {
  store: Store;
  processes: ProcessManager;
  tunnels: TunnelManager;
  /** Layered tunnel access over the given registrations (all of them by default) and the Settings default. */
  accessResolver: (projects?: ProjectData[]) => TunnelAccessResolver;
  /** True once the panel has started shutting down. */
  closing: () => boolean;
  launchOptions?: LaunchOptions;
}

/**
 * The registration use-cases shared by the HTTP routes and the agent MCP tools: both call these methods,
 * so there is one start, one launch and one tunnel open/close path. Start, stop, restart, edits, deletion,
 * duplication and tunnel changes for one id serialize on a per-id lock.
 */
export class ProjectService {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: ProjectServiceDeps) {}

  private async locked<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    this.locks.set(id, pending);
    try { return await pending; }
    finally { if (this.locks.get(id) === pending) this.locks.delete(id); }
  }

  private assertOpen() {
    if (this.deps.closing()) throw new ApiError(503, 'The server is shutting down');
  }

  /** The stored registration, or 404. */
  get(id: string): ProjectData {
    const project = this.deps.store.get(id);
    if (!project) throw new ApiError(404, 'Project not found');
    return project;
  }

  /**
   * Every Project the API returns passes through here, which adds the computed access fields and the tunnel.
   * Pass `runtime` to report the state a start returned rather than the current one.
   */
  view(data: ProjectData, runtime: ProcessRuntime = this.deps.processes.runtime(data.id),
    access: ProjectAccessFields = this.deps.accessResolver().fields(data)): Project {
    return projectView(data, runtime, this.deps.tunnels.get(projectTunnel(data.id)), access);
  }

  /** All registrations in API shape, resolving tunnel access once for the whole list. */
  list(): Project[] {
    const projects = this.deps.store.list();
    const access = this.deps.accessResolver(projects);
    return projects.map(project => this.view(project, undefined, access.fields(project)));
  }

  /** The port and access rules an open project tunnel follows; null once the registration is gone or a service. */
  tunnelTarget(id: string): TunnelTarget {
    const project = this.deps.store.get(id);
    if (!project || project.kind !== 'project') return null;
    return { port: tunnelPort(project), rules: tunnelRules(this.deps.accessResolver().fields(project).tunnelAccess!) };
  }

  logs(id: string): LogLine[] {
    this.get(id);
    return this.deps.processes.logs(id);
  }

  async create(value: Record<string, unknown>): Promise<Project> {
    const project = await projectInput(value, this.deps.store.settings());
    this.deps.store.insert(project);
    await this.deps.tunnels.sync();
    return this.view(project);
  }

  /** Validates the edit against the current registration under its lock. */
  update(id: string, input: LockedInput<Record<string, unknown>>): Promise<Project> {
    return this.locked(id, async () => {
      const project = this.get(id);
      const changed = await projectInput(await read(input), this.deps.store.settings(), project);
      if (this.deps.processes.active(project.id) && (changed.directory !== project.directory || changed.kind !== project.kind)) {
        throw new ApiError(409, 'Stop the project before changing its directory or kind');
      }
      this.deps.store.update(changed);
      await this.deps.tunnels.sync();
      return this.view(changed);
    });
  }

  /** Removes the registration (never its files) after stopping its process group. */
  delete(id: string): Promise<void> {
    return this.locked(id, async () => {
      this.get(id);
      await this.deps.processes.stop(id);
      // Deleting the registration is the user's explicit close; a Cloudflare failure keeps it.
      await this.deps.tunnels.forget(projectTunnel(id));
      this.deps.store.remove(id);
      this.deps.processes.forget(id);
      await this.deps.tunnels.sync();
    });
  }

  /** Registers a copy of `id`, optionally copying its files to a new directory. */
  duplicate(id: string, value: LockedInput<Record<string, unknown>>): Promise<Project> {
    return this.locked(id, async () => {
      const source = this.get(id);
      const input = duplicateInput(await read(value), source.kind);
      const name = input.name;
      let directory = source.directory;
      if (input.copyFiles) {
        const slug = name.normalize('NFKD').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '') || 'project-copy';
        directory = await copyProject(source.directory, input.directory ?? path.join(path.dirname(source.directory), slug));
      } else if (input.directory !== undefined) {
        directory = input.directory;
      }
      const result = await projectInput({ name, directory }, this.deps.store.settings(), source);
      const now = new Date().toISOString();
      result.id = crypto.randomUUID();
      result.createdAt = now;
      result.updatedAt = now;
      if (directory !== source.directory && !input.copyFiles) result.logo = '';
      this.deps.store.insert(result);
      await this.deps.tunnels.sync();
      return this.view(result);
    });
  }

  /**
   * Saves one kind's shelf order. `ids` must hold every entry of the kind exactly once and `previousIds` must
   * equal the current order, else 409 without writing. Compare and write stay synchronous (no await between).
   */
  reorder(kind: ProjectKind, ids: string[], previousIds: string[]): Project[] {
    const current = this.deps.store.orderedIds(kind);
    if (!sameMembers(current, ids) || !current.every((id, index) => id === previousIds[index]) || current.length !== previousIds.length) {
      throw new ApiError(409, 'This collection changed. Close Organize and reopen it to load the latest order.');
    }
    this.deps.store.setOrder(kind, ids);
    return this.list();
  }

  /** Starts the saved command; returns the project with the runtime as launched. */
  start(id: string, mode: LockedInput<RunMode>): Promise<Project> {
    return this.locked(id, async () => {
      this.assertOpen();
      const project = this.get(id);
      return this.view(project, await this.deps.processes.start(project, await read(mode)));
    });
  }

  stop(id: string): Promise<Project> {
    return this.locked(id, async () => {
      const project = this.get(id);
      await this.deps.processes.stop(id);
      return this.view(project);
    });
  }

  /** `ProcessManager.restart` validates what start would reject before it stops anything. */
  restart(id: string, mode: LockedInput<Exclude<RunMode, 'build'> | undefined>): Promise<Project> {
    return this.locked(id, async () => {
      const project = this.get(id);
      return this.view(project, await this.deps.processes.restart(project, await read(mode)));
    });
  }

  /**
   * Starts or reuses development and resolves once it answers HTTP locally. `signal` cancels the wait (408);
   * the process keeps running.
   */
  async launch(id: string, signal: AbortSignal): Promise<Project> {
    const launched = await this.locked(id, async () => {
      this.assertOpen();
      if (signal.aborted) throw new ApiError(408, 'Opening the project was cancelled');
      const project = this.get(id);
      if (project.kind !== 'project') throw new ApiError(400, 'Services are links and cannot be started');
      if (!project.url && !project.port) throw new ApiError(400, 'Configure a project address or port in project details before opening it');
      const runtime = this.deps.processes.runtime(id);
      if (this.deps.processes.active(id)) {
        if (runtime.mode !== 'dev' || runtime.status === 'stopping') {
          throw new ApiError(409, 'Stop the current command in project details before opening development');
        }
        return this.view(project);
      }
      return this.view(project, await this.deps.processes.start(project, 'dev'));
    });
    // Release the mutation lock while waiting, so Stop/Delete can still cancel
    // a slow launch and concurrent opens reuse the same development process.
    await waitForDevelopment(launched, this.deps.processes, signal, this.deps.closing, this.deps.launchOptions);
    return this.view(this.get(id));
  }

  /** Opens (or re-applies) a running project's tunnel; the dashboard route and the MCP tool both call this. */
  async openTunnel(id: string): Promise<{ project: Project; tunnel: TunnelState }> {
    const { tunnels, processes } = this.deps;
    const opening = await this.locked(id, async () => {
      this.assertOpen();
      const project = this.get(id);
      if (project.kind !== 'project') throw new ApiError(400, 'Services are links and cannot be tunneled');
      const runtime = processes.runtime(id);
      const port = tunnelPort(project);
      if (!port) throw new ApiError(400, 'Configure a project port or an address with a port before opening a tunnel');
      // Opening needs a running server; an open tunnel (which outlives stops) can always re-apply its port and access.
      if (!tunnels.get(projectTunnel(id)) && (runtime.status !== 'running' || runtime.mode === 'build')) throw new ApiError(409, 'Start development or production before opening a Cloudflare tunnel');
      const rules = tunnelRules(this.deps.accessResolver().fields(project).tunnelAccess!);
      // Wrapped so the mutation lock is released while Cloudflare connects; Delete can still run.
      return { ready: tunnels.open(projectTunnel(id), port, rules) };
    });
    const tunnel = await opening.ready;
    return { project: this.view(this.get(id)), tunnel };
  }

  closeTunnel(id: string): Promise<Project> {
    return this.locked(id, async () => {
      const project = this.get(id);
      await this.deps.tunnels.close(projectTunnel(id));
      return this.view(project);
    });
  }
}
