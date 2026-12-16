import { describe, expect, test } from 'bun:test';
import type { Project, ProjectKind } from '../shared/types';
import { reorderPlan } from '../src/reorder';

// Only id and kind take part in the plan.
const entry = (id: string, kind: ProjectKind) => ({ id, kind }) as Project;
const projects = [entry('p1', 'project'), entry('s1', 'service'), entry('p2', 'project'), entry('p3', 'project'), entry('s2', 'service')];

describe('reorderPlan', () => {
  test('moves within the visible subset and keeps omitted entries of that kind in their slots', () => {
    expect(reorderPlan({ projects, visible: ['p1', 'p3'] }, 'p3', 'p1')).toEqual({ ok: true, kind: 'project', ids: ['p3', 'p2', 'p1'], previousIds: ['p1', 'p2', 'p3'] });
  });

  test('ignores visible ids of the other kind and orders services separately', () => {
    expect(reorderPlan({ projects, visible: ['p1', 's1', 'p2', 's2'] }, 's2', 's1')).toEqual({ ok: true, kind: 'service', ids: ['s2', 's1'], previousIds: ['s1', 's2'] });
  });

  test('rejects drops across kinds or onto unknown ids', () => {
    const snapshot = { projects, visible: projects.map(project => project.id) };
    expect(reorderPlan(snapshot, 'p1', 's1')).toEqual({ ok: false, reason: 'kind-mismatch' });
    expect(reorderPlan(snapshot, 'gone', 'p1')).toEqual({ ok: false, reason: 'kind-mismatch' });
    expect(reorderPlan(snapshot, 'p1', 'gone')).toEqual({ ok: false, reason: 'kind-mismatch' });
  });

  test('reports a stale snapshot when the visible order no longer matches the collection', () => {
    expect(reorderPlan({ projects, visible: ['p3', 'p1'] }, 'p1', 'p3')).toEqual({ ok: false, reason: 'stale' });
    expect(reorderPlan({ projects, visible: ['p1'] }, 'p1', 'p2')).toEqual({ ok: false, reason: 'stale' });
  });
});
