import { useEffect, useMemo, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { SquaresFour, Play, Star, GlobeHemisphereWest, Plus, MagnifyingGlass, ArrowClockwise, ArrowUpRight, ArrowsDownUp, DotsSixVertical, DotsThree, FolderOpen, X, Rows, ArrowRight, Stop, HardDrives, Eye, EyeSlash } from '@phosphor-icons/react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { Project, ProjectKind, RunMode, Settings } from '../shared/types';
import { errorMessage, isActive, projectUrl } from './web-sdk/api';
import { IconButton, ProjectAvatar, Spinner, Status } from './web-ui-kit/components';
import { sourceLabel, urlLabel } from './project-labels';
import { HostnameSelect, OpenLink, type OpenProject } from './project-links';
import { useServerAvailable } from './connection';
import { ProjectOrderGrid } from './ProjectOrderGrid';
import { shelfItemId, type ShelfItemDragData } from './shelf-columns';
import type { useProjectActions } from './useProjectActions';
import { filterShelf, shelfSources, type View } from './shelf-filter';

export const viewNames: Record<View, string> = { all: 'All projects', running: 'Running', favorites: 'Favorites', services: 'Services', hidden: 'Hidden' };

export const viewHref = (view: View) => view === 'all' ? '#manage' : `#manage/${view}`;

type ProjectActions = ReturnType<typeof useProjectActions>;

/** The Manage page heading; the shell renders it above the shared banners, so it is separate from the collection. */
export function ManageHeading({ loading, unavailable, scanning, scan, onAdd }: { loading: boolean; unavailable: boolean; scanning: boolean; scan: () => Promise<void>; onAdd: () => void }) {
  return <header className="page-heading"><div><h1>Manage</h1><p className="page-description">Projects, services, and running commands.</p></div><div className="page-actions"><button className="button scan-button" onClick={() => void scan()} disabled={unavailable || scanning || loading}>{scanning ? <Spinner /> : <ArrowClockwise size={16} weight="bold" />}<span>{scanning ? 'Scanning…' : 'Scan folders'}</span></button><button className="button button-primary" disabled={unavailable} onClick={() => onAdd()}><Plus size={17} weight="bold" />Add project</button></div></header>;
}

/**
 * The Manage screen below the banners: collection tabs, toolbar, filters, the sortable card grid or empty state, and
 * the footer. The shell owns the route, filter state and dialogs; this renders them and reports changes back.
 */
export function ManageView({ view, projects, settings, loading, unavailable, failed, counts, countLabel, query, setQuery, source, setSource, sort, setSort, layout, setLayout, searchRef, actions, setError, onRetry, onAdd, onSettings, onOrganize, onDetails }: {
  view: View;
  projects: Project[];
  settings: Settings | null;
  loading: boolean;
  unavailable: boolean;
  /** The shelf failed to load (or an action error is showing); an empty shelf then offers a retry. */
  failed: boolean;
  counts: Record<View, number>;
  countLabel: (view: View) => string | number;
  query: string;
  setQuery: (query: string) => void;
  source: string;
  setSource: (source: string) => void;
  sort: string;
  setSort: (sort: string) => void;
  layout: 'grid' | 'list';
  setLayout: Dispatch<SetStateAction<'grid' | 'list'>>;
  searchRef: RefObject<HTMLInputElement | null>;
  actions: Pick<ProjectActions, 'busy' | 'launching' | 'openProject' | 'updateProject' | 'action' | 'scanning' | 'scan' | 'ordering' | 'startManageDrag' | 'reorderManagedItem'>;
  setError: (message: string) => void;
  onRetry: () => void;
  onAdd: () => void;
  onSettings: () => void;
  onOrganize: (kind: ProjectKind) => void;
  onDetails: (id: string) => void;
}) {
  const { busy, launching, openProject, updateProject, action, scanning, scan, ordering, startManageDrag, reorderManagedItem } = actions;
  const currentViewRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    currentViewRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [view, loading]);
  const patchFromCard = (project: Project, data: Partial<Project>) => {
    void updateProject(project.id, data).then(() => {
      if (data.hidden === false) searchRef.current?.focus();
    }).catch(err => setError(errorMessage(err)));
  };
  const sources = useMemo(() => shelfSources(projects, view), [projects, view]);
  const visible = useMemo(() => filterShelf(projects, { view, query, source, sort }), [projects, query, view, source, sort]);
  const orderDisabled = unavailable || ordering || sort !== 'shelf' || Boolean(query) || source !== 'all';

  return <>
    <nav className="management-views" aria-label="Manage collections">{(Object.keys(viewNames) as View[]).map(key => <a href={viewHref(key)} key={key} ref={view === key ? currentViewRef : undefined} className={view === key ? 'active' : ''} aria-current={view === key ? 'page' : undefined}>{viewNames[key]}<span>{countLabel(key)}</span></a>)}</nav>
    <section className="collection" aria-label={viewNames[view]}>
      {view === 'hidden' && <p className="hidden-description">Hidden entries stay off Home and other collections, even after a rescan. Running commands are not stopped.</p>}
      <div className="collection-toolbar"><div className="collection-title"><h2>{viewNames[view]}</h2><span className="count-badge">{loading ? '–' : visible.length}</span>{!loading && counts.running > 0 && <span className="running-summary"><span className="status-dot" />{counts.running} active</span>}</div><div className="toolbar-right"><div className="search"><MagnifyingGlass size={17} /><input ref={searchRef} value={query} onChange={event => setQuery(event.target.value)} placeholder="Find a project…" aria-label="Search projects" />{query ? <IconButton label="Clear search" onClick={() => setQuery('')}><X size={14} /></IconButton> : <kbd>/</kbd>}</div><div className="view-switch" aria-label="Project layout"><IconButton label="Grid view" className={layout === 'grid' ? 'selected' : ''} aria-pressed={layout === 'grid'} onClick={() => setLayout('grid')}><SquaresFour size={17} weight={layout === 'grid' ? 'fill' : 'regular'} /></IconButton><IconButton label="List view" className={layout === 'list' ? 'selected' : ''} aria-pressed={layout === 'list'} onClick={() => setLayout('list')}><Rows size={18} /></IconButton></div></div></div>
      <div className="management-order-actions"><span>Shelf order</span>{(['project', 'service'] as const).map(kind => <button key={kind} className="text-button" disabled={loading || !projects.some(project => project.kind === kind)} onClick={() => onOrganize(kind)}><ArrowsDownUp size={14} />Organize {kind === 'project' ? 'projects' : 'services'}</button>)}</div>
      <div className="filter-bar"><div className="source-filters" aria-label="Filter by source"><button className={`source-filter ${source === 'all' ? 'selected' : ''}`} onClick={() => setSource('all')}>All sources</button>{sources.map(item => <button key={item} className={`source-filter ${source === item ? 'selected' : ''}`} onClick={() => setSource(item)} title={item}>{sourceLabel(item)}</button>)}</div><label className="sort-control"><span className="sr-only">Sort projects</span><select value={sort} onChange={event => setSort(event.target.value)}><option value="shelf">Shelf order</option><option value="name">Name, A–Z</option><option value="recent">Recently added</option><option value="running">Active first</option></select></label></div>

      {loading ? <div className="project-grid loading-grid" aria-label="Loading projects" aria-busy="true">{Array.from({ length: 6 }, (_, index) => <div className="skeleton-card" key={index}><div className="skeleton-avatar" /><div className="skeleton-line" /><div className="skeleton-line short" /><div className="skeleton-bottom" /></div>)}</div> : visible.length ? <ProjectOrderGrid projects={visible} disabled={orderDisabled} onStart={() => startManageDrag({ projects, visible: visible.map(project => project.id) })} onMove={reorderManagedItem}><div className={`project-grid ${layout === 'list' ? 'list-layout' : ''}`}>{visible.map(project => <ProjectCard key={project.id} project={project} settings={settings} orderDisabled={orderDisabled} busy={busy.has(project.id)} launching={launching.has(project.id)} onOpen={openProject} onDetails={() => onDetails(project.id)} onUpdate={data => patchFromCard(project, data)} onAction={mode => { void action(project, mode).catch(() => {}); }} />)}</div></ProjectOrderGrid> : <div className="empty-state">
        <span className="empty-icon">{query || source !== 'all' ? <MagnifyingGlass size={30} /> : view === 'hidden' ? <EyeSlash size={30} /> : view === 'favorites' ? <Star size={30} /> : view === 'running' ? <Play size={30} /> : <FolderOpen size={32} weight="duotone" />}</span>
        <h3>{unavailable && view === 'running' ? 'Process status is unavailable.' : query || source !== 'all' ? 'No matching entries.' : failed && !projects.length ? 'Your shelf is unavailable.' : view === 'hidden' ? 'No hidden entries.' : view === 'favorites' ? 'No favorites yet.' : view === 'running' ? 'No active projects.' : view === 'services' ? 'No services yet.' : 'No projects yet.'}</h3>
        <p>{unavailable && view === 'running' ? 'Reconnect to see running processes. Saved destinations are in All projects.' : query || source !== 'all' ? 'Try another name or choose a different source.' : failed && !projects.length ? 'Check that the server is running, then try again.' : view === 'hidden' ? 'Hide an entry from its details to keep it off the dashboard without removing it.' : view === 'favorites' ? 'Star a project or service to keep it nearby.' : view === 'running' ? 'Start a development server from All projects. It will appear here while it’s active.' : view === 'services' ? 'Add a service address or import bookmarks in Settings.' : counts.hidden ? 'Your hidden entries are still available in the Hidden collection.' : 'Scan your project folders or add an existing project.'}</p>
        <div className="empty-actions">{query || source !== 'all' ? <button className="button" onClick={() => { setQuery(''); setSource('all'); }}>Clear filters</button> : failed && !projects.length ? <button className="button" onClick={onRetry}><ArrowClockwise size={16} />Try again</button> : view === 'running' || view === 'favorites' || view === 'hidden' ? <a className="button" href="#manage">Browse all projects<ArrowRight size={16} /></a> : view === 'all' && counts.hidden ? <a className="button" href="#manage/hidden"><EyeSlash size={16} />View hidden entries</a> : <><button className="button button-primary" disabled={unavailable} onClick={() => onAdd()}><Plus size={16} />Add {view === 'services' ? 'a service' : 'a project'}</button><button className="button" onClick={() => view === 'services' ? onSettings() : void scan()} disabled={unavailable || scanning}>{scanning ? <Spinner /> : view === 'services' ? <GlobeHemisphereWest size={16} /> : <ArrowClockwise size={16} />}{view === 'services' ? 'Import bookmarks' : 'Scan folders'}</button></>}</div>
      </div>}
    </section>
    <footer className="page-footer"><a className="text-button" href="#"><ArrowRight size={13} className="back-arrow" />Back to Home</a><button className="text-button" onClick={() => onSettings()}><HardDrives size={14} />{settings ? `${settings.roots.length} project ${settings.roots.length === 1 ? 'root' : 'roots'}` : 'Manage folders'}<ArrowUpRight size={12} /></button></footer>
  </>;
}

function ProjectCard({ project, settings, orderDisabled, busy, launching, onOpen, onDetails, onUpdate, onAction }: { project: Project; settings: Settings | null; orderDisabled: boolean; busy: boolean; launching: boolean; onOpen: OpenProject; onDetails: () => void; onUpdate: (data: Partial<Project>) => void; onAction: (mode: RunMode | 'stop') => void }) {
  const unavailable = !useServerAvailable();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: shelfItemId(project.id), data: { type: 'shelf-item', group: 'manage', kind: project.kind, name: project.name } satisfies ShelfItemDragData, disabled: orderDisabled });
  const active = isActive(project);
  const url = projectUrl(project);
  const transitional = ['starting', 'stopping'].includes(project.runtime.status);
  return <article ref={setNodeRef} className={`project-card ${active ? 'is-active' : ''}${isDragging ? ' project-card-dragging' : ''}`} style={{ transform: CSS.Transform.toString(transform), transition }}>
    <div className="card-top"><button ref={setActivatorNodeRef} type="button" className="icon-button card-order-handle" {...attributes} {...listeners} disabled={orderDisabled} aria-label={`Reorder ${project.name}`} title={orderDisabled ? 'Choose Shelf order, clear filters, and reconnect to reorder' : 'Drag to change saved shelf order'}><DotsSixVertical size={17} /></button><button className="avatar-button" aria-label={`View ${project.name}`} onClick={onDetails}><ProjectAvatar project={project} /></button><Status project={project} /><IconButton label={project.favorite ? `Unfavorite ${project.name}` : `Favorite ${project.name}`} className={`favorite-button ${project.favorite ? 'is-favorite' : ''}`} disabled={unavailable || busy} onClick={() => onUpdate({ favorite: !project.favorite })}><Star size={18} weight={project.favorite ? 'fill' : 'regular'} /></IconButton></div>
    <div className="card-info"><h3><button onClick={onDetails}>{project.name}</button></h3><p className={`card-description ${!project.description ? 'no-description' : ''}`}>{project.description || (project.kind === 'service' ? url ? urlLabel(project) : 'A place on your local network.' : project.directory || 'Local development project.')}</p></div>
    <div className="card-meta"><span className="source-label" title={project.source}>{project.kind === 'service' ? <GlobeHemisphereWest size={13} /> : <FolderOpen size={13} />}{sourceLabel(project.source)}</span>{project.port !== null && <span className="port-label">:{project.port}</span>}</div>
    <div className="card-address"><span className="address-label" title={url || 'No URL configured'}><span className="address-dot" />{url ? urlLabel(project) : 'No address configured'}</span><HostnameSelect project={project} settings={settings} disabled={unavailable || busy} onChange={hostname => onUpdate({ hostname })} compact /></div>
    <div className="card-actions">{project.hidden ? <button className="button card-run" disabled={unavailable || busy} aria-label={`Show ${project.name} on dashboard`} onClick={() => onUpdate({ hidden: false })}>{busy ? <Spinner size={14} /> : <Eye size={15} />}Show</button> : project.kind === 'project' ? <button className={`button card-run ${active ? 'button-stop' : ''}`} disabled={unavailable || busy || transitional || (!active && !project.devCommand)} title={unavailable ? 'Reconnect to run commands' : !active && !project.devCommand ? 'Add a development command in project details' : undefined} onClick={() => onAction(active ? 'stop' : 'dev')}>{busy || transitional ? <Spinner size={14} /> : active ? <Stop size={13} weight="fill" /> : <Play size={13} weight="fill" />}{transitional ? project.runtime.status === 'starting' ? 'Starting…' : 'Stopping…' : active ? 'Stop' : 'Start dev'}</button> : <button className="button card-run" onClick={onDetails}><GlobeHemisphereWest size={15} />Details</button>}<div className="card-actions-right"><OpenLink project={project} onOpen={onOpen} busy={launching} className="button-open" /><IconButton label={`Details for ${project.name}`} className="more-button" onClick={onDetails}><DotsThree size={22} weight="bold" /></IconButton></div></div>
  </article>;
}
