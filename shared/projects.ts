import type { Project, RunStatus } from './types';

/**
 * A project's own address: the stored URL on its hostname override, else its port on localhost.
 * Only http(s) addresses count; anything else, or no address at all, is ''.
 */
export function projectUrl(project: Pick<Project, 'url' | 'port' | 'hostname'>): string {
  const original = project.url || (project.port ? `http://localhost:${project.port}` : '');
  if (!original) return '';
  try {
    const url = new URL(original);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    if (project.hostname) url.hostname = project.hostname;
    return url.toString();
  } catch { return ''; }
}

/** A managed process may be up: running, starting, or not yet gone. */
export const isActiveStatus = (status: RunStatus): boolean => status === 'running' || status === 'starting' || status === 'stopping';

export const isActive = (project: Pick<Project, 'runtime'>): boolean => isActiveStatus(project.runtime.status);
