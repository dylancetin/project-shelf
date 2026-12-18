import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SquaresFour, Play, Star, GlobeHemisphereWest, GearSix, List, HardDrives, House, EyeSlash } from '@phosphor-icons/react';
import { MANAGE_PROJECT_HASH } from '../shared/projects';
import type { ProjectKind } from '../shared/types';
import { errorMessage, projectUrl } from './web-sdk/api';
import { Dialog, ErrorNotice, IconButton, ProjectAvatar, ShelfMark, Toast } from './web-ui-kit/components';
import { PairingGate } from './Pairing';
import { AddProjectDialog } from './AddProjectDialog';
import { DetailsSheet } from './DetailsSheet';
import { SettingsDialog } from './SettingsDialog';
import { Launcher } from './Launcher';
import { ServerAvailable } from './connection';
import { useShelfData } from './useShelfData';
import { UpdateNotice } from './Pwa';
import { shelfPlatform } from './web-sdk/platform';
import { OrganizeDialog } from './OrganizeDialog';
import { useProjectActions } from './useProjectActions';
import { shelfCounts, type View } from './shelf-filter';
import { ManageHeading, ManageView, viewHref, viewNames } from './ManageView';

type Route = 'home' | View;

/** `#manage/project/<id>` opens that project's details over All projects; the embedded controls link here. */
function readProjectId(): string | null {
  const id = MANAGE_PROJECT_HASH.exec(window.location.hash)?.[1];
  if (!id) return null;
  try { return decodeURIComponent(id); } catch { return null; }
}

function readRoute(): Route {
  const hash = window.location.hash;
  if (hash === '#manage' || MANAGE_PROJECT_HASH.test(hash)) return 'all';
  const view = hash.replace(/^#manage\//, '');
  return ['running', 'favorites', 'services', 'hidden'].includes(view) ? view as View : 'home';
}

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
  const dismissToast = useCallback(() => setNotice(''), []);

  const load = () => { setError(''); void refresh().catch(() => {}); };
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

  const actions = useProjectActions({ unavailable, setProjects, refresh, setError, setNotice, onOrderSaved: () => setSort('shelf') });
  const { upsert, busy, launching, launchError, openProject, updateProject, action, scanning, scan, ordering, reorderProjects } = actions;

  const counts = useMemo(() => shelfCounts(projects), [projects]);
  const countLabel = (key: View) => loading || (key === 'running' && unavailable) ? '–' : counts[key];
  const selected = projects.find(project => project.id === selectedId);
  const closeDetails = () => {
    setSelectedId(null);
    // Leave the deep link, or a reload would reopen the sheet that was just closed.
    if (MANAGE_PROJECT_HASH.test(window.location.hash)) window.history.replaceState(null, '', '#manage');
  };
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
        {management && <ManageHeading loading={loading} unavailable={unavailable} scanning={scanning} scan={scan} onAdd={() => setAddOpen(true)} />}

        {error && <ErrorNotice message={error} onDismiss={() => setError('')} />}
        <UpdateNotice />
        {unavailable && !loading && !checking && <div className="connection-notice" role="status"><strong>Server unavailable.</strong> {savedAt ? <>Showing destinations saved <time dateTime={savedAt}>{new Date(savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>. Search and service links still work. Process status is unknown; server actions are paused.</> : 'No saved destinations on this device yet. Connect once to save your shelf for offline use.'} Reconnecting automatically. <button className="text-button" onClick={load}>Retry now</button></div>}

        {!management ? <Launcher projects={projects} defaultSearchEngine={settings?.defaultSearchEngine} loading={loading} failed={Boolean(error || loadError)} searchRef={searchRef} searchContainer={searchContainer} onDetails={setSelectedId} busy={busy} launching={launching} onOpen={openProject} onOrganize={setOrganizeKind} ordering={ordering} onReorder={reorderProjects} onAction={(project, mode) => { void action(project, mode).catch(() => {}); }} onProjectChange={upsert} /> : <ManageView view={view} projects={projects} settings={settings} loading={loading} unavailable={unavailable} failed={Boolean(error || loadError)} counts={counts} countLabel={countLabel} query={query} setQuery={setQuery} source={source} setSource={setSource} sort={sort} setSort={setSort} layout={layout} setLayout={setLayout} searchRef={searchRef} actions={actions} setError={setError} onRetry={load} onAdd={() => setAddOpen(true)} onSettings={() => setSettingsOpen(true)} onOrganize={setOrganizeKind} onDetails={setSelectedId} />}
      </main>
    </div>
    {addOpen && <AddProjectDialog initialKind={view === 'services' ? 'service' : 'project'} onClose={() => setAddOpen(false)} onCreated={project => { upsert(project); setAddOpen(false); setNotice(`${project.name} added to your shelf.`); }} />}
    {selected && <DetailsSheet project={selected} settings={settings} busy={busy.has(selected.id)} launching={launching.has(selected.id)} launchError={launchError?.id === selected.id ? launchError.message : ''} onOpen={openProject} onClose={closeDetails} onUpdate={data => updateProject(selected.id, data)} onProjectChange={upsert} onAction={mode => action(selected, mode)} onDuplicated={project => { upsert(project); setSelectedId(project.id); setNotice(`${project.name} added to your shelf.`); }} onRemoved={() => { setProjects(current => current.filter(p => p.id !== selected.id)); closeDetails(); setNotice('Project removed from your shelf.'); }} />}
    {settingsOpen && <SettingsDialog settings={settings} onClose={() => setSettingsOpen(false)} onSaved={setSettings} onChanged={refresh} notify={setNotice} />}
    {organizeKind && <OrganizeDialog title={`Organize ${organizeKind === 'project' ? 'projects' : 'services'}`} description="This order is shared by Home, Manage, and every connected extension. Hidden entries and projects without an address are included; favorites remain in their own Home group." items={projects.filter(project => project.kind === organizeKind).map(project => ({ id: project.id, name: project.name, detail: `${project.hidden ? 'Hidden · ' : ''}${project.favorite ? 'Favorite · ' : ''}${projectUrl(project) || project.directory || 'No address configured'}`, icon: <ProjectAvatar project={project} /> }))} disabled={unavailable || ordering} onClose={() => setOrganizeKind(null)} onSave={(ids, previousIds) => reorderProjects(organizeKind, ids, previousIds)} />}
    {notice && <Toast message={notice} onDismiss={dismissToast} />}
  </div></ServerAvailable.Provider>;
}
