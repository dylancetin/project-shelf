import { ArrowUpRight } from '@phosphor-icons/react';
import type { Project, Settings } from '../shared/types';
import { projectUrl } from './web-sdk/api';
import { Spinner } from './web-ui-kit/components';
import { useServerAvailable } from './connection';
import { urlLabel } from './project-labels';

export function HostnameSelect({ project, settings, disabled, onChange, compact = false }: { project: Project; settings: Settings | null; disabled?: boolean; onChange: (hostname: string) => void; compact?: boolean }) {
  const hosts = [...new Set([...(settings?.hostnames || []), project.hostname].filter(Boolean))];
  return <div className={`hostname-select ${compact ? 'compact' : ''}`}>
    <select aria-label={`Hostname for ${project.name}`} value={project.hostname} disabled={disabled} onChange={event => onChange(event.target.value)}>
      <option value="">Original hostname</option>
      {hosts.map(host => <option key={host} value={host}>{host}</option>)}
    </select>
  </div>;
}

export type OpenProject = (project: Project, newTab: boolean) => void;

export function ProjectLink({ project, onOpen, busy = false, children, ...props }: Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'onClick' | 'onAuxClick'> & { project: Project; onOpen: OpenProject; busy?: boolean }) {
  const available = useServerAvailable();
  const url = projectUrl(project);
  if (!url) return null;
  const managed = project.kind === 'project';
  const disabled = managed && (busy || !available);
  function open(event: React.MouseEvent<HTMLAnchorElement>) {
    if (!managed || (event.type === 'auxclick' && event.button !== 1)) return;
    event.preventDefault();
    if (!disabled) onOpen(project, props.target === '_blank' || event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey);
  }
  return <a {...props} href={url} title={managed && !available ? 'Reconnect to the server to start and open this project' : props.title} aria-busy={managed && busy || undefined} aria-disabled={disabled || undefined} onClick={open} onAuxClick={open}>{children}</a>;
}

export function OpenLink({ project, className = '', busy = false, onOpen }: { project: Project; className?: string; busy?: boolean; onOpen: OpenProject }) {
  return <ProjectLink project={project} onOpen={onOpen} busy={busy} target="_blank" rel="noreferrer" className={`button ${className}`} title={project.kind === 'project' ? `Start development and open ${urlLabel(project)}` : `Open ${urlLabel(project)}`} aria-label={`Open ${project.name}`}>
    {busy && project.kind === 'project' ? <>Starting dev… <Spinner size={15} /></> : <>Open <ArrowUpRight size={15} weight="bold" /></>}
  </ProjectLink>;
}
