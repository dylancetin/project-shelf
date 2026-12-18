import type { Project } from '../shared/types';
import { isActive } from './web-sdk/api';
import { sourceLabel } from './project-labels';

/** Manage collections. Hidden entries appear only in `hidden`. */
export type View = 'all' | 'running' | 'favorites' | 'services' | 'hidden';

export function shelfCounts(projects: Project[]): Record<View, number> {
  const dashboard = projects.filter(project => !project.hidden);
  return { all: dashboard.length, running: dashboard.filter(p => p.kind === 'project' && isActive(p)).length, favorites: dashboard.filter(p => p.favorite).length, services: dashboard.filter(p => p.kind === 'service').length, hidden: projects.length - dashboard.length };
}

/** Sources offered as filters: those of the hidden entries in `hidden`, otherwise of the dashboard entries. */
export function shelfSources(projects: Project[], view: View): string[] {
  return [...new Set(projects.filter(project => view === 'hidden' ? project.hidden : !project.hidden).map(p => p.source))].sort((a, b) => sourceLabel(a).localeCompare(sourceLabel(b)));
}

export function filterShelf(projects: Project[], { view, query, source, sort }: { view: View; query: string; source: string; sort: string }): Project[] {
  const words = query.trim().toLowerCase();
  return projects.filter(project => {
    if (view === 'hidden' ? !project.hidden : project.hidden) return false;
    if (view === 'running' && (project.kind !== 'project' || !isActive(project))) return false;
    if (view === 'favorites' && !project.favorite) return false;
    if (view === 'services' && project.kind !== 'service') return false;
    if (source !== 'all' && project.source !== source) return false;
    return !words || [project.name, project.description, project.directory, project.url, project.source].some(value => value.toLowerCase().includes(words));
  }).sort((a, b) => sort === 'shelf' ? 0 : sort === 'recent' ? b.createdAt.localeCompare(a.createdAt) : sort === 'running' ? Number(isActive(b)) - Number(isActive(a)) || a.name.localeCompare(b.name) : a.name.localeCompare(b.name));
}

/** A Home destination: a visible entry and the address it opens. */
export type Destination = { project: Project; url: string };

/** Home/Agents search: every whitespace-separated query word occurs somewhere in the fields (case-insensitive). */
export function matchesWords(fields: string[], query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searchable = fields.join(' ').toLowerCase();
  return words.every(word => searchable.includes(word));
}

/** Home collections: matching destinations split into Projects, Services and Favorites; Projects is always kept. */
export function launcherGroups(destinations: Destination[], query: string) {
  const matches = destinations.filter(({ project, url }) => matchesWords([project.name, project.description, project.directory, project.source, url], query));
  return [
    { id: 'projects', title: 'Projects', items: matches.filter(({ project }) => !project.favorite && project.kind === 'project') },
    { id: 'services', title: 'Services', items: matches.filter(({ project }) => !project.favorite && project.kind === 'service') },
    { id: 'favorites', title: 'Favorites', items: matches.filter(({ project }) => project.favorite) },
  ].filter(group => group.items.length || group.id === 'projects');
}
