import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { Project, ProjectKind, RunMode } from '../shared/types';
import { api, errorMessage, projectUrl } from './web-sdk/api';
import type { OpenProject } from './project-links';
import { reorderPlan, type DragSnapshot } from './reorder';

/**
 * Project mutations for the dashboard: launch-then-open (same tab or a pop-up placeholder), edits, run commands,
 * folder scans, and saving the shelf order with a refresh as rollback. Errors and notices go to the shell's banners.
 */
export function useProjectActions({ unavailable, setProjects, refresh, setError, setNotice, onOrderSaved }: {
  unavailable: boolean;
  setProjects: Dispatch<SetStateAction<Project[]>>;
  refresh: () => Promise<void>;
  setError: (message: string) => void;
  setNotice: (message: string) => void;
  onOrderSaved: () => void;
}) {
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [launching, setLaunching] = useState<Set<string>>(new Set());
  const [launchError, setLaunchError] = useState<{ id: string; message: string } | null>(null);
  const launches = useRef(new Map<string, AbortController>());
  const sameTabLaunch = useRef<AbortController | null>(null);
  const [scanning, setScanning] = useState(false);
  const [ordering, setOrdering] = useState(false);
  const orderPending = useRef(false);
  const manageDrag = useRef<DragSnapshot | null>(null);

  useEffect(() => () => { for (const controller of launches.current.values()) controller.abort(); }, []);

  const upsert = useCallback((project: Project) => setProjects(current => current.some(item => item.id === project.id) ? current.map(item => item.id === project.id ? project : item) : [...current, project]), [setProjects]);
  const openProject = useCallback<OpenProject>((project, newTab) => {
    if (unavailable) { setError('Reconnect to the server before starting a project. Saved service links can still open.'); return; }
    if (launches.current.has(project.id)) return;
    const destination = newTab ? window.open('about:blank', '_blank') : null;
    if (newTab && !destination) {
      const message = 'Allow pop-ups for Project Shelf, then try opening the project again.';
      setError(message); setLaunchError({ id: project.id, message }); return;
    }
    if (destination) {
      destination.opener = null;
      destination.document.title = `Starting ${project.name}`;
      destination.document.body.textContent = `Starting development for ${project.name}… This tab will open the project when it is ready.`;
    }
    const controller = new AbortController();
    if (!newTab) { sameTabLaunch.current?.abort(); sameTabLaunch.current = controller; }
    launches.current.set(project.id, controller);
    setLaunching(current => new Set(current).add(project.id));
    setError('');
    setLaunchError(null);
    void (async () => {
      try {
        const result = await api.launch(project.id, controller.signal);
        if (controller.signal.aborted) return;
        upsert(result.project);
        const url = projectUrl(result.project);
        if (!url) throw new Error('Configure a project address in project details before opening it.');
        if (destination) { if (!destination.closed) destination.location.replace(url); }
        else window.location.assign(url);
      } catch (err) {
        destination?.close();
        if (!controller.signal.aborted) {
          const message = `Could not open ${project.name}: ${errorMessage(err)}`;
          setError(message);
          setLaunchError({ id: project.id, message });
        }
      } finally {
        launches.current.delete(project.id);
        if (sameTabLaunch.current === controller) sameTabLaunch.current = null;
        setLaunching(current => { const next = new Set(current); next.delete(project.id); return next; });
      }
    })();
  }, [upsert, unavailable, setError]);
  const updateProject = useCallback(async (id: string, data: Partial<Project>) => {
    setBusy(current => new Set(current).add(id));
    try {
      const result = await api.update(id, data);
      upsert(result.project);
      if (data.hidden !== undefined) setNotice(data.hidden ? `${result.project.name} hidden. You can show it again in Manage → Hidden.` : `${result.project.name} shown on the dashboard.`);
      return result.project;
    }
    finally { setBusy(current => { const next = new Set(current); next.delete(id); return next; }); }
  }, [upsert, setNotice]);
  const action = useCallback(async (project: Project, mode: RunMode | 'stop') => {
    setBusy(current => new Set(current).add(project.id));
    try {
      const result = mode === 'stop' ? await api.stop(project.id) : await api.start(project.id, mode);
      upsert(result.project);
      setNotice(mode === 'stop' ? `${project.name} stopped.` : `${mode === 'build' ? 'Build' : mode === 'prod' ? 'Production' : 'Development'} started for ${project.name}.`);
    } catch (err) { setError(errorMessage(err)); throw err; }
    finally { setBusy(current => { const next = new Set(current); next.delete(project.id); return next; }); }
  }, [upsert, setError, setNotice]);
  const scan = async () => {
    setScanning(true);
    try {
      const result = await api.scan();
      await refresh();
      setNotice(`Scan complete. ${result.added} ${result.added === 1 ? 'project' : 'projects'} added; ${result.existing} already on your shelf.`);
      if (result.errors.length) setError(`Some folders could not be scanned: ${result.errors.join(' · ')}`);
    } catch (err) { setError(errorMessage(err)); }
    finally { setScanning(false); }
  };

  const reorderProjects = async (kind: ProjectKind, ids: string[], previousIds: string[]) => {
    if (unavailable) throw new Error('Reconnect to save the project or service order.');
    if (orderPending.current) throw new Error('Wait for the current order to save before moving another item.');
    orderPending.current = true; setOrdering(true);
    try {
      const result = await api.reorder(kind, ids, previousIds);
      setProjects(result.projects); onOrderSaved(); setNotice('Shelf order saved.');
    } catch (error) {
      setError(errorMessage(error));
      await refresh().catch(() => {});
      throw error;
    } finally { orderPending.current = false; setOrdering(false); }
  };
  /** Manage's grid captures what the drag could see when it starts; a drop then moves within that snapshot. */
  const startManageDrag = (snapshot: DragSnapshot) => { manageDrag.current = snapshot; };
  const reorderManagedItem = async (activeId: string, overId: string) => {
    const snapshot = manageDrag.current;
    if (!snapshot) return;
    const plan = reorderPlan(snapshot, activeId, overId);
    if (!plan.ok) {
      if (plan.reason === 'stale') setError('This collection changed. Try dragging again.');
      return;
    }
    await reorderProjects(plan.kind, plan.ids, plan.previousIds);
  };

  return { upsert, busy, launching, launchError, openProject, updateProject, action, scanning, scan, ordering, reorderProjects, startManageDrag, reorderManagedItem };
}
