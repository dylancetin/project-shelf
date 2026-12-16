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

/**
 * The dashboard route that opens a project's details over All projects, as a same-document hash.
 * The dashboard parses it back with `MANAGE_PROJECT_HASH`; the embed and tunnel lines link to it.
 */
export const manageProjectHash = (id: string): string => `#manage/project/${encodeURIComponent(id)}`;

/** `manageProjectHash` from the panel root, for links that open a new tab (embed, tunnel line). */
export const manageProjectHref = (id: string): string => `/${manageProjectHash(id)}`;

/** Matches `manageProjectHash`; group 1 is the still-encoded id. */
export const MANAGE_PROJECT_HASH = /^#manage\/project\/([^/?]+)$/;
