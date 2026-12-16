import type { Project } from '../shared/types';
import { projectUrl } from '../shared/projects';

export function urlLabel(project: Project): string {
  const value = projectUrl(project);
  if (!value) return 'No address configured';
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  } catch { return value; }
}

export function sourceLabel(source: string) {
  if (!source) return 'Manually added';
  if (source === 'manual') return 'Manually added';
  if (/bookmark/i.test(source)) return 'Services';
  if (/nightly/i.test(source)) return 'T3 Nightly';
  if (/\.t3\/|^t3$/i.test(source)) return 'T3 projects';
  if (/workspace/i.test(source)) return 'Workspace';
  if (source === 'scan') return 'Discovered';
  return source.split('/').filter(Boolean).pop() || source;
}
