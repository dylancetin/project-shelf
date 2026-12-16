import { describe, expect, test } from 'bun:test';
import type { Project, ProjectKind } from '../shared/types';
import { launcherGroups, matchesWords, type Destination } from '../src/shelf-filter';

const destination = (id: string, kind: ProjectKind, fields: Partial<Project> = {}): Destination => ({
  project: { id, kind, name: id, description: '', directory: '', source: 'manual', favorite: false, ...fields } as Project,
  url: `http://beelinkk:${4000 + Number(id.replace(/\D/g, '') || 0)}/`,
});

const destinations = [
  destination('p1', 'project', { name: 'Shelf Panel', directory: '/home/taytay/workspace/shelf' }),
  destination('p2', 'project', { name: 'Notes', description: 'Panel for notes' }),
  destination('s1', 'service', { name: 'Grafana', source: 'bookmarks' }),
  destination('f1', 'project', { name: 'Favorite shelf', favorite: true }),
  destination('f2', 'service', { name: 'Jellyfin', favorite: true }),
];

const ids = (groups: ReturnType<typeof launcherGroups>) => groups.map(group => ({ id: group.id, title: group.title, items: group.items.map(item => item.project.id) }));

describe('launcherGroups', () => {
  test('an empty query keeps every destination, split into Projects, Services and Favorites', () => {
    expect(ids(launcherGroups(destinations, '  '))).toEqual([
      { id: 'projects', title: 'Projects', items: ['p1', 'p2'] },
      { id: 'services', title: 'Services', items: ['s1'] },
      { id: 'favorites', title: 'Favorites', items: ['f1', 'f2'] },
    ]);
  });

  test('a two-word query needs every word, case-insensitively, across name, description, directory, source and url', () => {
    expect(ids(launcherGroups(destinations, 'SHELF  panel'))).toEqual([{ id: 'projects', title: 'Projects', items: ['p1'] }]);
    expect(ids(launcherGroups(destinations, 'panel notes'))).toEqual([{ id: 'projects', title: 'Projects', items: ['p2'] }]);
    expect(ids(launcherGroups(destinations, 'bookmarks :4002'))).toEqual([{ id: 'projects', title: 'Projects', items: [] }]);
    expect(ids(launcherGroups(destinations, 'bookmarks beelinkk'))).toEqual([
      { id: 'projects', title: 'Projects', items: [] },
      { id: 'services', title: 'Services', items: ['s1'] },
    ]);
  });
});

describe('matchesWords', () => {
  test('each word may match a different field, but no word spans two fields', () => {
    expect(matchesWords(['alpha', 'Beta'], 'BET pha')).toBe(true);
    expect(matchesWords(['alpha', 'beta'], 'ab')).toBe(false);
    expect(matchesWords(['alpha', ''], ' ')).toBe(true);
  });
});
