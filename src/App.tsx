import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SquaresFour, Play, Star, GlobeHemisphereWest, GearSix, Plus, MagnifyingGlass, ArrowClockwise, ArrowUpRight, ArrowsDownUp, DotsSixVertical, DotsThree, FolderOpen, X, List, Rows, ArrowRight, Stop, HardDrives, House, Eye, EyeSlash } from '@phosphor-icons/react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { Project, ProjectKind, RunMode, Settings } from '../shared/types';
import { errorMessage, isActive, projectUrl, sourceLabel, urlLabel } from './api';
import { Dialog, ErrorNotice, HostnameSelect, IconButton, OpenLink, ProjectAvatar, ShelfMark, Spinner, Status, Toast, type OpenProject } from './components';
import { PairingGate } from './Pairing';
import { AddProjectDialog } from './AddProjectDialog';
import { DetailsSheet } from './DetailsSheet';
import { SettingsDialog } from './SettingsDialog';
import { Launcher } from './Launcher';
import { ServerAvailable, useServerAvailable } from './connection';
import { useShelfData } from './useShelfData';
import { UpdateNotice } from './Pwa';
import { shelfPlatform } from './platform';
import { OrganizeDialog } from './OrganizeDialog';
import { ProjectOrderGrid } from './ProjectOrderGrid';
import { shelfItemId, type ShelfItemDragData } from './shelf-columns';
import { useProjectActions } from './useProjectActions';
import { filterShelf, shelfCounts, shelfSources, type View } from './shelf-filter';

type Route = 'home' | View;
const viewNames: Record<View, string> = { all: 'All projects', running: 'Running', favorites: 'Favorites', services: 'Services', hidden: 'Hidden' };

const PROJECT_HASH = /^#manage\/project\/([^/?]+)$/;

/** `#manage/project/<id>` opens that project's details over All projects; the embedded controls link here. */
function readProjectId(): string | null {
  const id = PROJECT_HASH.exec(window.location.hash)?.[1];
  if (!id) return null;
  try { return decodeURIComponent(id); } catch { return null; }
}

function readRoute(): Route {
  const hash = window.location.hash;
  if (hash === '#manage' || PROJECT_HASH.test(hash)) return 'all';
  const view = hash.replace(/^#manage\//, '');
  return ['running', 'favorites', 'services', 'hidden'].includes(view) ? view as View : 'home';
}

const viewHref = (view: View) => view === 'all' ? '#manage' : `#manage/${view}`;

/** Pairing decides whether the shelf mounts at all; an unpaired browser sees the pairing screen. */
export default function App() {
  return <PairingGate><Shelf /></PairingGate>;
}

function Shelf() {
  const { projects, setProjects, settings, setSettings, loading, unavailable, checking, savedAt, loadError, refresh } = useShelfData();
  const [error, setError] = useState('');
  const [route, setRoute] = useState<Route>(readRoute);
  const management = route !== 'home';
  const view: View = management ? route : 'all';
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('all');
  const [sort, setSort] = useState('shelf');
  const [organizeKind, setOrganizeKind] = useState<ProjectKind | null>(null);
  const [layout, setLayout] = useState<'grid' | 'list'>('grid');
  const [selectedId, setSelectedId] = useState<string | null>(readProjectId);
  const [addOpen, setAddOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [searchContainer, setSearchContainer] = useState<HTMLDivElement | null>(null);
  const [notice, setNotice] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const currentViewRef = useRef<HTMLAnchorElement>(null);
  const dismissToast = useCallback(() => setNotice(''), []);

  const load = () => { setError(''); void refresh().catch(() => {}); };
  useEffect(() => {
    if (management) currentViewRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [management, view, loading]);
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      const target = event.target as HTMLElement;
      if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey && !['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) && !target.isContentEditable && !selectedId && !addOpen && !settingsOpen && !navOpen && !organizeKind && !document.querySelector('[role="dialog"][aria-modal="true"]')) {
        event.preventDefault(); searchRef.current?.focus();
      }
    }
    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  }, [selectedId, addOpen, settingsOpen, navOpen, organizeKind]);
  useEffect(() => {
    const navigate = () => {
      setRoute(readRoute());
      setSource('all');
      setQuery('');
      setNavOpen(false);
      setSelectedId(readProjectId());
      setAddOpen(false);
      setSettingsOpen(false);
      setOrganizeKind(null);
      window.scrollTo({ top: 0 });
    };
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);

  const { upsert, busy, launching, launchError, openProject, updateProject, action, scanning, scan, ordering, reorderProjects, startManageDrag, reorderManagedItem } = useProjectActions({ unavailable, setProjects, refresh, setError, setNotice, onOrderSaved: () => setSort('shelf') });
  const patchFromCard = (project: Project, data: Partial<Project>) => {
    void updateProject(project.id, data).then(() => {
      if (data.hidden === false) searchRef.current?.focus();
    }).catch(err => setError(errorMessage(err)));
  };

  const counts = useMemo(() => shelfCounts(projects), [projects]);
  const countLabel = (key: View) => loading || (key === 'running' && unavailable) ? '–' : counts[key];
  const sources = useMemo(() => shelfSources(projects, view), [projects, view]);
  const visible = useMemo(() => filterShelf(projects, { view, query, source, sort }), [projects, query, view, source, sort]);
  const selected = projects.find(project => project.id === selectedId);
  const closeDetails = () => {
    setSelectedId(null);
    // Leave the deep link, or a reload would reopen the sheet that was just closed.
    if (PROJECT_HASH.test(window.location.hash)) window.history.replaceState(null, '', '#manage');
  };
  const orderDisabled = unavailable || ordering || sort !== 'shelf' || Boolean(query) || source !== 'all';
  const navIcons = { all: SquaresFour, running: Play, favorites: Star, services: GlobeHemisphereWest, hidden: EyeSlash };

  return <ServerAvailable.Provider value={!unavailable}><div className="app-shell">
    {navOpen && <Dialog title="Project Shelf" className="navigation-dialog" onClose={() => setNavOpen(false)}>
      <nav id="shelf-navigation" className="main-navigation" aria-label="Main navigation">
        <a className={`nav-item ${!management ? 'active' : ''}`} href="#" aria-current={!management ? 'page' : undefined} onClick={() => setNavOpen(false)}><House size={19} weight={!management ? 'fill' : 'regular'} /><span>Home</span></a>
        <p className="sidebar-group-label">Manage</p>
        {(Object.keys(viewNames) as View[]).map(key => {
        const Icon = navIcons[key];
        const current = management && view === key;
        return <a key={key} href={viewHref(key)} className={`nav-item ${current ? 'active' : ''}`} aria-current={current ? 'page' : undefined} onClick={() => setNavOpen(false)}><Icon size={19} weight={current ? 'fill' : 'regular'} /><span>{viewNames[key]}</span><span className="nav-count">{countLabel(key)}</span></a>;
      })}</nav>
      <div className="sidebar-bottom"><button className="nav-item" onClick={() => { setSettingsOpen(true); setNavOpen(false); }}><GearSix size={19} /><span>Settings</span></button></div>
    </Dialog>}

    <div className="workspace">
      <header className={`topbar${!management ? ' topbar-home' : ''}`}><div className="topbar-inner"><div className="topbar-start"><IconButton label="Open navigation" aria-expanded={navOpen} aria-controls={navOpen ? 'shelf-navigation' : undefined} onClick={() => setNavOpen(true)}><List size={20} weight="bold" /></IconButton><a className="brand" href="#" aria-label="Project Shelf home"><ShelfMark /><span>Project Shelf</span></a></div>{!management && <div className="topbar-search" ref={setSearchContainer} />}<div className="topbar-actions"><a className={`manage-link ${management ? 'active' : ''}`} href="#manage" aria-current={management ? 'page' : undefined}>Manage</a>{shelfPlatform().openExtensionSettings && <IconButton label="Extension connection settings" onClick={() => { void shelfPlatform().openExtensionSettings?.().catch(err => setError(errorMessage(err))); }}><HardDrives size={19} /></IconButton>}<IconButton label="Open settings" onClick={() => setSettingsOpen(true)}><GearSix size={19} /></IconButton></div></div></header>
      <main className={management ? 'main-content' : 'launcher-main'}>
        {management && <header className="page-heading"><div><h1>Manage</h1><p className="page-description">Projects, services, and running commands.</p></div><div className="page-actions"><button className="button scan-button" onClick={() => void scan()} disabled={unavailable || scanning || loading}>{scanning ? <Spinner /> : <ArrowClockwise size={16} weight="bold" />}<span>{scanning ? 'Scanning…' : 'Scan folders'}</span></button><button className="button button-primary" disabled={unavailable} onClick={() => setAddOpen(true)}><Plus size={17} weight="bold" />Add project</button></div></header>}

        {error && <ErrorNotice message={error} onDismiss={() => setError('')} />}
        <UpdateNotice />
        {unavailable && !loading && !checking && <div className="connection-notice" role="status"><strong>Server unavailable.</strong> {savedAt ? <>Showing destinations saved <time dateTime={savedAt}>{new Date(savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>. Search and service links still work. Process status is unknown; server actions are paused.</> : 'No saved destinations on this device yet. Connect once to save your shelf for offline use.'} Reconnecting automatically. <button className="text-button" onClick={load}>Retry now</button></div>}

        {!management ? <Launcher projects={projects} defaultSearchEngine={settings?.defaultSearchEngine} loading={loading} failed={Boolean(error || loadError)} searchRef={searchRef} searchContainer={searchContainer} onDetails={setSelectedId} busy={busy} launching={launching} onOpen={openProject} onOrganize={setOrganizeKind} ordering={ordering} onReorder={reorderProjects} onAction={(project, mode) => { void action(project, mode).catch(() => {}); }} onProjectChange={upsert} /> : <>
        <nav className="management-views" aria-label="Manage collections">{(Object.keys(viewNames) as View[]).map(key => <a href={viewHref(key)} key={key} ref={view === key ? currentViewRef : undefined} className={view === key ? 'active' : ''} aria-current={view === key ? 'page' : undefined}>{viewNames[key]}<span>{countLabel(key)}</span></a>)}</nav>
        <section className="collection" aria-label={viewNames[view]}>
          {view === 'hidden' && <p className="hidden-description">Hidden entries stay off Home and other collections, even after a rescan. Running commands are not stopped.</p>}
          <div className="collection-toolbar"><div className="collection-title"><h2>{viewNames[view]}</h2><span className="count-badge">{loading ? '–' : visible.length}</span>{!loading && counts.running > 0 && <span className="running-summary"><span className="status-dot" />{counts.running} active</span>}</div><div className="toolbar-right"><div className="search"><MagnifyingGlass size={17} /><input ref={searchRef} value={query} onChange={event => setQuery(event.target.value)} placeholder="Find a project…" aria-label="Search projects" />{query ? <IconButton label="Clear search" onClick={() => setQuery('')}><X size={14} /></IconButton> : <kbd>/</kbd>}</div><div className="view-switch" aria-label="Project layout"><IconButton label="Grid view" className={layout === 'grid' ? 'selected' : ''} aria-pressed={layout === 'grid'} onClick={() => setLayout('grid')}><SquaresFour size={17} weight={layout === 'grid' ? 'fill' : 'regular'} /></IconButton><IconButton label="List view" className={layout === 'list' ? 'selected' : ''} aria-pressed={layout === 'list'} onClick={() => setLayout('list')}><Rows size={18} /></IconButton></div></div></div>
          <div className="management-order-actions"><span>Shelf order</span>{(['project', 'service'] as const).map(kind => <button key={kind} className="text-button" disabled={loading || !projects.some(project => project.kind === kind)} onClick={() => setOrganizeKind(kind)}><ArrowsDownUp size={14} />Organize {kind === 'project' ? 'projects' : 'services'}</button>)}</div>
          <div className="filter-bar"><div className="source-filters" aria-label="Filter by source"><button className={`source-filter ${source === 'all' ? 'selected' : ''}`} onClick={() => setSource('all')}>All sources</button>{sources.map(item => <button key={item} className={`source-filter ${source === item ? 'selected' : ''}`} onClick={() => setSource(item)} title={item}>{sourceLabel(item)}</button>)}</div><label className="sort-control"><span className="sr-only">Sort projects</span><select value={sort} onChange={event => setSort(event.target.value)}><option value="shelf">Shelf order</option><option value="name">Name, A–Z</option><option value="recent">Recently added</option><option value="running">Active first</option></select></label></div>

          {loading ? <div className="project-grid loading-grid" aria-label="Loading projects" aria-busy="true">{Array.from({ length: 6 }, (_, index) => <div className="skeleton-card" key={index}><div className="skeleton-avatar" /><div className="skeleton-line" /><div className="skeleton-line short" /><div className="skeleton-bottom" /></div>)}</div> : visible.length ? <ProjectOrderGrid projects={visible} disabled={orderDisabled} onStart={() => startManageDrag({ projects, visible: visible.map(project => project.id) })} onMove={reorderManagedItem}><div className={`project-grid ${layout === 'list' ? 'list-layout' : ''}`}>{visible.map(project => <ProjectCard key={project.id} project={project} settings={settings} orderDisabled={orderDisabled} busy={busy.has(project.id)} launching={launching.has(project.id)} onOpen={openProject} onDetails={() => setSelectedId(project.id)} onUpdate={data => patchFromCard(project, data)} onAction={mode => { void action(project, mode).catch(() => {}); }} />)}</div></ProjectOrderGrid> : <div className="empty-state">
            <span className="empty-icon">{query || source !== 'all' ? <MagnifyingGlass size={30} /> : view === 'hidden' ? <EyeSlash size={30} /> : view === 'favorites' ? <Star size={30} /> : view === 'running' ? <Play size={30} /> : <FolderOpen size={32} weight="duotone" />}</span>
            <h3>{unavailable && view === 'running' ? 'Process status is unavailable.' : query || source !== 'all' ? 'No matching entries.' : (error || loadError) && !projects.length ? 'Your shelf is unavailable.' : view === 'hidden' ? 'No hidden entries.' : view === 'favorites' ? 'No favorites yet.' : view === 'running' ? 'No active projects.' : view === 'services' ? 'No services yet.' : 'No projects yet.'}</h3>
            <p>{unavailable && view === 'running' ? 'Reconnect to see running processes. Saved destinations are in All projects.' : query || source !== 'all' ? 'Try another name or choose a different source.' : (error || loadError) && !projects.length ? 'Check that the server is running, then try again.' : view === 'hidden' ? 'Hide an entry from its details to keep it off the dashboard without removing it.' : view === 'favorites' ? 'Star a project or service to keep it nearby.' : view === 'running' ? 'Start a development server from All projects. It will appear here while it’s active.' : view === 'services' ? 'Add a service address or import bookmarks in Settings.' : counts.hidden ? 'Your hidden entries are still available in the Hidden collection.' : 'Scan your project folders or add an existing project.'}</p>
            <div className="empty-actions">{query || source !== 'all' ? <button className="button" onClick={() => { setQuery(''); setSource('all'); }}>Clear filters</button> : (error || loadError) && !projects.length ? <button className="button" onClick={load}><ArrowClockwise size={16} />Try again</button> : view === 'running' || view === 'favorites' || view === 'hidden' ? <a className="button" href="#manage">Browse all projects<ArrowRight size={16} /></a> : view === 'all' && counts.hidden ? <a className="button" href="#manage/hidden"><EyeSlash size={16} />View hidden entries</a> : <><button className="button button-primary" disabled={unavailable} onClick={() => setAddOpen(true)}><Plus size={16} />Add {view === 'services' ? 'a service' : 'a project'}</button><button className="button" onClick={() => view === 'services' ? setSettingsOpen(true) : void scan()} disabled={unavailable || scanning}>{scanning ? <Spinner /> : view === 'services' ? <GlobeHemisphereWest size={16} /> : <ArrowClockwise size={16} />}{view === 'services' ? 'Import bookmarks' : 'Scan folders'}</button></>}</div>
          </div>}
        </section>
        <footer className="page-footer"><a className="text-button" href="#"><ArrowRight size={13} className="back-arrow" />Back to Home</a><button className="text-button" onClick={() => setSettingsOpen(true)}><HardDrives size={14} />{settings ? `${settings.roots.length} project ${settings.roots.length === 1 ? 'root' : 'roots'}` : 'Manage folders'}<ArrowUpRight size={12} /></button></footer>
        </>}
      </main>
    </div>
    {addOpen && <AddProjectDialog initialKind={view === 'services' ? 'service' : 'project'} onClose={() => setAddOpen(false)} onCreated={project => { upsert(project); setAddOpen(false); setNotice(`${project.name} added to your shelf.`); }} />}
    {selected && <DetailsSheet project={selected} settings={settings} busy={busy.has(selected.id)} launching={launching.has(selected.id)} launchError={launchError?.id === selected.id ? launchError.message : ''} onOpen={openProject} onClose={closeDetails} onUpdate={data => updateProject(selected.id, data)} onProjectChange={upsert} onAction={mode => action(selected, mode)} onDuplicated={project => { upsert(project); setSelectedId(project.id); setNotice(`${project.name} added to your shelf.`); }} onRemoved={() => { setProjects(current => current.filter(p => p.id !== selected.id)); closeDetails(); setNotice('Project removed from your shelf.'); }} />}
    {settingsOpen && <SettingsDialog settings={settings} onClose={() => setSettingsOpen(false)} onSaved={setSettings} onChanged={refresh} notify={setNotice} />}
    {organizeKind && <OrganizeDialog title={`Organize ${organizeKind === 'project' ? 'projects' : 'services'}`} description="This order is shared by Home, Manage, and every connected extension. Hidden entries and projects without an address are included; favorites remain in their own Home group." items={projects.filter(project => project.kind === organizeKind).map(project => ({ id: project.id, name: project.name, detail: `${project.hidden ? 'Hidden · ' : ''}${project.favorite ? 'Favorite · ' : ''}${projectUrl(project) || project.directory || 'No address configured'}`, icon: <ProjectAvatar project={project} /> }))} disabled={unavailable || ordering} onClose={() => setOrganizeKind(null)} onSave={(ids, previousIds) => reorderProjects(organizeKind, ids, previousIds)} />}
    {notice && <Toast message={notice} onDismiss={dismissToast} />}
  </div></ServerAvailable.Provider>;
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
