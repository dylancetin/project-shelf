import type { Project, ProjectKind } from '../shared/types';
import { moveWithinSubset } from '../shared/ordering';

/** Projects and the ids a drag could see, captured when the drag starts. */
export interface DragSnapshot { projects: Project[]; visible: string[] }

export type ReorderPlan =
  | { ok: true; kind: ProjectKind; ids: string[]; previousIds: string[] }
  /** `kind-mismatch`: either id is gone or they have different kinds (separate saved orders). `stale`: the visible order no longer matches the collection. */
  | { ok: false; reason: 'kind-mismatch' | 'stale' };

/** The full saved order for the dragged item's kind after moving `activeId` onto `overId` within the visible subset. */
export function reorderPlan(snapshot: DragSnapshot, activeId: string, overId: string): ReorderPlan {
  const active = snapshot.projects.find(project => project.id === activeId);
  const over = snapshot.projects.find(project => project.id === overId);
  if (!active || !over || active.kind !== over.kind) return { ok: false, reason: 'kind-mismatch' };
  const previousIds = snapshot.projects.filter(project => project.kind === active.kind).map(project => project.id);
  const kindIds = new Set(previousIds);
  const ids = moveWithinSubset(previousIds, snapshot.visible.filter(id => kindIds.has(id)), activeId, overId);
  if (!ids) return { ok: false, reason: 'stale' };
  return { ok: true, kind: active.kind, ids, previousIds };
}
