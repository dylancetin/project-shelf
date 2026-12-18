import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ArrowClockwise, ArrowSquareOut, Check, Copy, Desktop, DeviceMobile, DeviceTablet, GlobeHemisphereWest, LinkSimple, LockSimple, PencilSimple, Plus, Power, PuzzlePiece, SignOut, Terminal, Trash, X } from '@phosphor-icons/react';
import { type AuthStatus, type DeviceSession, type PairingCode } from '../shared/auth';
import { api, errorMessage, isUnpaired } from './web-sdk/api';
import { ErrorNotice, Field, IconButton, Spinner } from './web-ui-kit/components';
import { copyText } from './web-sdk/clipboard';
import { useServerAvailable } from './connection';
import { usePairing } from './Pairing';
import { codeLifetime, defaultDeviceName, describeUserAgent, displayCode, deviceKind, formatCountdown, formatDate, inExtension, pairingLink, panelBaseUrl, relativeTime } from './devices';
import './pairing.css';

type Busy = 'enable' | 'code' | 'disable' | `rename:${string}` | `revoke:${string}` | null;
const deviceIcons = { phone: DeviceMobile, tablet: DeviceTablet, desktop: Desktop };

/** Settings → Devices. Every action applies right away; the dialog's Save button does not cover it. */
export function DevicesSettings({ notify }: { notify: (message: string) => void }) {
  const available = useServerAvailable();
  const pairing = usePairing();
  const extension = inExtension();
  const panelHost = new URL(panelBaseUrl()).host;
  const [status, setStatus] = useState<AuthStatus | null>(pairing.status);
  const [sessions, setSessions] = useState<DeviceSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState('');
  const [name, setName] = useState(defaultDeviceName);
  const [code, setCode] = useState<PairingCode | null>(null);
  const [now, setNow] = useState(Date.now);
  const [confirming, setConfirming] = useState<string | null>(null);
  const knownIds = useRef<Set<string>>(new Set());
  const { update } = pairing;

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await api.authStatus(signal);
      const list = next.required && next.paired ? (await api.sessions(signal)).sessions : [];
      if (signal?.aborted) return;
      setStatus(next); setSessions(list); setLoadError('');
      update(next);
    } catch (err) {
      if (signal?.aborted || isUnpaired(err)) return;
      setLoadError(errorMessage(err));
    } finally { if (!signal?.aborted) setLoading(false); }
  }, [update]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    // Keeps "last seen" fresh without asking the server.
    const tick = window.setInterval(() => setNow(Date.now()), 30000);
    return () => { controller.abort(); window.clearInterval(tick); };
  }, [load]);

  // While a code is on screen: count down, and notice when another browser redeems it.
  useEffect(() => {
    if (!code) return;
    setNow(Date.now());
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    const controller = new AbortController();
    const poll = window.setInterval(() => {
      if (document.hidden || Date.parse(code.expiresAt) <= Date.now()) return;
      api.sessions(controller.signal).then(({ sessions: list }) => {
        if (controller.signal.aborted) return;
        setSessions(list);
        const added = list.find(session => !knownIds.current.has(session.id));
        if (added) { setCode(null); notify(`${added.name} is paired and can open Project Shelf.`); }
      }).catch(() => {});
    }, 4000);
    return () => { window.clearInterval(tick); window.clearInterval(poll); controller.abort(); };
  }, [code, notify]);

  async function run(kind: Exclude<Busy, null>, work: () => Promise<void>) {
    setBusy(kind); setError('');
    try { await work(); return true; }
    catch (err) { if (!isUnpaired(err)) setError(errorMessage(err)); return false; }
    finally { setBusy(null); }
  }
  async function reloadSessions() { setSessions((await api.sessions()).sessions); }

  const enable = () => run('enable', async () => {
    const result = await api.enablePairing(name.trim() || undefined);
    setStatus(result.status); update(result.status);
    await reloadSessions();
    notify('Pairing is on. This browser is the first paired device.');
  });
  const createCode = () => run('code', async () => {
    const next = await api.createPairingCode();
    knownIds.current = new Set(sessions.map(session => session.id));
    setCode(next);
  });
  const disable = () => run('disable', async () => {
    const result = await api.disablePairing();
    setStatus(result.status); update(result.status);
    setSessions([]); setCode(null); setConfirming(null);
    notify('Pairing is off. Any browser that can reach this address can open Project Shelf.');
  });
  const revoke = (session: DeviceSession) => run(`revoke:${session.id}`, async () => {
    await api.revokeSession(session.id);
    if (session.current) { pairing.signedOut(); return; }
    setConfirming(null);
    await reloadSessions();
    notify(`${session.name} was signed out. It needs a new code to open Project Shelf again.`);
  });
  const rename = (session: DeviceSession, value: string) => run(`rename:${session.id}`, async () => {
    const result = await api.renameSession(session.id, value);
    setSessions(list => list.map(item => item.id === session.id ? { ...result.session, current: item.current } : item));
  });

  if (loading) return <div className="settings-loading"><Spinner size={24} /><p>Checking paired browsers…</p></div>;
  if (loadError && !status) return <section className="settings-section"><ErrorNotice message={`Paired browsers could not load: ${loadError}`} /><button className="button" onClick={() => { setLoading(true); void load(); }}><ArrowClockwise size={16} />Try again</button></section>;

  const locked = !available || busy !== null;
  if (!status?.required) return <section className="settings-section">
    <div className="section-heading"><h3>Only your browsers</h3><span>Pairing is off</span></div>
    <p className="section-description">Right now anyone who can reach this address can open Project Shelf. Require pairing so only browsers you have paired get in.</p>
    {error && <ErrorNotice message={error} onDismiss={() => setError('')} />}
    <ul className="devices-facts">
      <li><LockSimple size={17} aria-hidden="true" /><span>Unpaired browsers see a pairing screen instead of your shelf. You add one with a short code from a paired browser.</span></li>
      <li><GlobeHemisphereWest size={17} aria-hidden="true" /><span>Each panel address is paired separately, because browsers keep cookies per hostname. Pair once for each address you use, such as its IP or Tailscale name.</span></li>
      <li><PuzzlePiece size={17} aria-hidden="true" /><span>The browser extension and the dev-server bubble use their browser’s pairing.</span></li>
      <li><Terminal size={17} aria-hidden="true" /><span>Locked out? Run <code>bun run pair</code> on the server for a fresh code.</span></li>
    </ul>
    {extension ? <div className="form-note"><ArrowSquareOut size={16} aria-hidden="true" /><span>Turn pairing on from Project Shelf itself, so that browser tab becomes the first paired device: open <a className="devices-link" href={panelBaseUrl()} target="_blank" rel="noreferrer">{panelHost}</a>, then Settings → Devices.</span></div> : <div className="devices-enable">
      <Field label="Name this browser" hint="It becomes the first paired device. You can rename it later.">
        <input value={name} maxLength={80} onChange={event => setName(event.target.value)} disabled={locked} />
      </Field>
      <button className="button button-primary" onClick={() => void enable()} disabled={locked}>{busy === 'enable' ? <Spinner /> : <LockSimple size={16} />}{busy === 'enable' ? 'Turning on…' : 'Require pairing'}</button>
    </div>}
    {!available && <p className="field-hint">Reconnect to the server to change pairing.</p>}
  </section>;

  const only = sessions.length <= 1;
  const remaining = code ? Date.parse(code.expiresAt) - now : 0;
  const expired = Boolean(code) && remaining <= 0;
  return <section className="settings-section">
    <div className="section-heading"><h3>Paired browsers</h3><span>{sessions.length} paired</span></div>
    <p className="section-description">Only these browsers can open Project Shelf. Each address is paired separately; the extension and dev-server bubble use their browser’s pairing.</p>
    {error && <ErrorNotice message={error} onDismiss={() => setError('')} />}
    {loadError && <ErrorNotice message={`The list may be out of date: ${loadError}`} onDismiss={() => setLoadError('')} />}
    {sessions.length ? <ul className="device-list">{sessions.map(session => <DeviceRow key={session.id} session={session} now={now} only={only} locked={locked} busy={busy}
      confirming={confirming === session.id} onConfirm={value => setConfirming(value ? session.id : null)} onRevoke={() => revoke(session)} onRename={value => rename(session, value)} />)}</ul>
      : <p className="devices-empty">No paired browsers are listed. Reload this tab; if it persists, run <code>bun run pair</code> on the server.</p>}
    {only && sessions.length > 0 && <p className="field-hint devices-only-hint">The only paired browser can’t be signed out. Pair another device first, or turn pairing off.</p>}

    <div className="form-section">
      <div className="section-heading"><h3>Pair another device</h3></div>
      {!code ? <>
        <p className="section-description">Create a one-time code, then enter it on the other browser at {panelHost}, or open the pairing link there. A code works once, for {codeLifetime}.</p>
        <button id="devices-create-code" className="button" onClick={() => void createCode()} disabled={locked}>{busy === 'code' ? <Spinner /> : <Plus size={16} />}Create pairing code</button>
      </> : <PairingCodeCard code={code} remaining={remaining} expired={expired} host={panelHost} busy={busy === 'code'} disabled={locked}
        onRenew={() => void createCode()} onDone={() => { setCode(null); window.requestAnimationFrame(() => document.getElementById('devices-create-code')?.focus()); }} onCopyFailed={() => setError('Copying was blocked. Select the code or link and copy it yourself.')} />}
    </div>

    <div className="form-section">
      <div className="section-heading"><h3>Turn off pairing</h3></div>
      <p className="section-description">Signs out every paired browser and deletes pending codes. Afterwards anyone who can reach this address can open Project Shelf.</p>
      {confirming === 'disable' ? <InlineConfirm label="Turn off pairing" busy={busy === 'disable'} disabled={locked} onCancel={() => setConfirming(null)} returnFocus="devices-disable"
        message={<><strong>Turn off pairing?</strong> All {sessions.length} paired {sessions.length === 1 ? 'browser is' : 'browsers are'} forgotten. You can turn it on again at any time.</>}
        confirmLabel="Turn off pairing" cancelLabel="Keep pairing on" icon={<Power size={14} aria-hidden="true" />} onConfirm={() => void disable()} />
        : <button id="devices-disable" className="button button-stop" onClick={() => setConfirming('disable')} disabled={locked}><Power size={16} />Turn off pairing</button>}
    </div>
    {!available && <p className="field-hint">Reconnect to the server to manage paired browsers.</p>}
  </section>;
}

function DeviceRow({ session, now, only, locked, busy, confirming, onConfirm, onRevoke, onRename }: {
  session: DeviceSession; now: number; only: boolean; locked: boolean; busy: Busy; confirming: boolean;
  onConfirm: (open: boolean) => void; onRevoke: () => void; onRename: (name: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(session.name);
  const [invalid, setInvalid] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);
  const errorId = useId();
  const Icon = deviceIcons[deviceKind(session.userAgent)];
  const browser = describeUserAgent(session.userAgent);
  const renaming = busy === `rename:${session.id}`;
  const revoking = busy === `revoke:${session.id}`;
  const revokeId = `device-revoke-${session.id}`;

  useEffect(() => { if (editing) { field.current?.focus(); field.current?.select(); } }, [editing]);
  useEffect(() => { if (!editing && restoreFocus.current) { restoreFocus.current = false; renameButton.current?.focus(); } }, [editing]);

  function stopEditing() { restoreFocus.current = true; setEditing(false); setInvalid(false); }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (renaming) return;
    const value = draft.trim();
    if (!value) { setInvalid(true); field.current?.focus(); return; }
    if (value === session.name) { stopEditing(); return; }
    if (await onRename(value)) stopEditing();
  }
  function escape(event: KeyboardEvent) {
    if (event.key === 'Escape' && !renaming) { event.stopPropagation(); event.preventDefault(); stopEditing(); }
  }

  return <li className={`device-row${session.current ? ' is-current' : ''}`}>
    <span className="device-icon"><Icon size={19} aria-hidden="true" /></span>
    <div className="device-main">
      {editing ? <form className="device-rename" onSubmit={event => void save(event)} onKeyDown={escape}>
        <input ref={field} value={draft} maxLength={80} aria-label={`New name for ${session.name}`} readOnly={renaming}
          aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined} onChange={event => { setDraft(event.target.value); setInvalid(false); }} />
        <IconButton type="submit" label="Save name" disabled={locked && !renaming} aria-busy={renaming || undefined}>{renaming ? <Spinner size={14} /> : <Check size={16} weight="bold" />}</IconButton>
        <IconButton label="Cancel renaming" disabled={renaming} onClick={stopEditing}><X size={16} /></IconButton>
        {invalid && <span className="field-error" id={errorId}>Enter a name.</span>}
      </form> : <p className="device-name"><strong title={session.name}>{session.name}</strong>{session.current && <span className="subtle-tag">THIS BROWSER</span>}</p>}
      <p className="device-meta">{[session.host, session.address].filter(Boolean).join(' · ') || 'Unknown address'}</p>
      {browser !== session.name && <p className="device-meta" title={session.userAgent || undefined}>{browser || 'Unrecognized browser'}</p>}
      <p className="device-meta">Paired <time dateTime={session.createdAt}>{formatDate(session.createdAt)}</time> · Last seen <time dateTime={session.lastSeenAt} title={new Date(session.lastSeenAt).toLocaleString()}>{relativeTime(session.lastSeenAt, now)}</time></p>
    </div>
    {!editing && <div className="device-actions">
      <IconButton ref={renameButton} label={`Rename ${session.name}`} disabled={locked} onClick={() => { setDraft(session.name); setEditing(true); }}><PencilSimple size={16} /></IconButton>
      <button id={revokeId} type="button" className="button device-revoke" disabled={locked || only || confirming} aria-expanded={confirming}
        title={only ? 'The only paired browser can’t be signed out. Turn off pairing instead.' : session.current ? 'Sign out this browser' : `Sign out ${session.name}`}
        onClick={() => onConfirm(true)}>{session.current ? <SignOut size={15} aria-hidden="true" /> : <Trash size={15} aria-hidden="true" />}{session.current ? 'Sign out' : 'Revoke'}</button>
    </div>}
    {confirming && <InlineConfirm label={session.current ? 'Sign out this browser' : `Revoke ${session.name}`} busy={revoking} disabled={locked} returnFocus={revokeId}
      message={session.current
        ? <><strong>Sign out this browser?</strong> It returns to the pairing screen and needs a new code to open Project Shelf again.</>
        : <><strong>Revoke {session.name}?</strong> It can no longer open Project Shelf until it is paired again.</>}
      confirmLabel={session.current ? 'Sign out this browser' : 'Revoke'} cancelLabel={session.current ? 'Stay signed in' : 'Keep it'}
      icon={session.current ? <SignOut size={14} aria-hidden="true" /> : <Trash size={14} aria-hidden="true" />} onCancel={() => onConfirm(false)} onConfirm={onRevoke} />}
  </li>;
}

/** The same inline confirmation as removing an agent preview: the safe choice takes focus, Escape cancels. */
function InlineConfirm({ label, message, confirmLabel, cancelLabel, icon, busy, disabled, returnFocus, onConfirm, onCancel }: {
  label: string; message: React.ReactNode; confirmLabel: string; cancelLabel: string; icon: React.ReactNode; busy: boolean; disabled: boolean;
  /** Id of the control that opened the confirmation; it gets focus back on cancel. */
  returnFocus: string; onConfirm: () => void; onCancel: () => void;
}) {
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => { keep.current?.focus(); }, []);
  function cancel() {
    onCancel();
    window.requestAnimationFrame(() => document.getElementById(returnFocus)?.focus());
  }
  return <div className="device-confirm" role="group" aria-label={label} onKeyDown={event => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); event.preventDefault(); cancel(); } }}>
    <p>{message}</p>
    <div>
      <button type="button" className="button button-danger" disabled={disabled} aria-busy={busy || undefined} onClick={onConfirm}>{busy ? <Spinner size={14} /> : icon}{confirmLabel}</button>
      <button ref={keep} type="button" className="button" disabled={busy} onClick={cancel}>{cancelLabel}</button>
    </div>
  </div>;
}

function PairingCodeCard({ code, remaining, expired, host, busy, disabled, onRenew, onDone, onCopyFailed }: {
  code: PairingCode; remaining: number; expired: boolean; host: string; busy: boolean; disabled: boolean;
  onRenew: () => void; onDone: () => void; onCopyFailed: () => void;
}) {
  const [copied, setCopied] = useState<'code' | 'link' | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const display = displayCode(code.code);
  const link = pairingLink(code.code);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => { setCopied(null); }, [code]);

  async function copy(kind: 'code' | 'link') {
    if (await copyText(kind === 'code' ? display : link)) {
      setCopied(kind);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(null), 2000);
    } else onCopyFailed();
  }

  return <div className={`pairing-code-card${expired ? ' is-expired' : ''}`}>
    <p className="pairing-code-label">Pairing code</p>
    <p className="pairing-code-value" aria-label={`Pairing code ${[...display.replace('-', '')].join(' ')}`}>{display}</p>
    <p className="pairing-code-expiry">{expired ? 'This code has expired. Create a new one.' : <>Expires in <time dateTime={code.expiresAt}>{formatCountdown(remaining)}</time></>}</p>
    <div className="pairing-code-actions">
      {expired
        ? <button type="button" className="button button-primary" onClick={onRenew} disabled={disabled}>{busy ? <Spinner /> : <ArrowClockwise size={16} />}Create a new code</button>
        : <>
          <button type="button" className="button" onClick={() => void copy('code')}>{copied === 'code' ? <Check size={16} weight="bold" /> : <Copy size={16} />}{copied === 'code' ? 'Copied' : 'Copy code'}</button>
          <button type="button" className="button" onClick={() => void copy('link')}>{copied === 'link' ? <Check size={16} weight="bold" /> : <LinkSimple size={16} />}{copied === 'link' ? 'Copied' : 'Copy link'}</button>
          <button type="button" className="button" onClick={onRenew} disabled={disabled}>{busy ? <Spinner /> : <ArrowClockwise size={16} />}New code</button>
        </>}
      <button type="button" className="text-button" onClick={onDone}>Done</button>
    </div>
    <span className="sr-only" role="status">{copied ? `${copied === 'code' ? 'Code' : 'Link'} copied.` : expired ? 'The pairing code has expired.' : ''}</span>
    <p className="field-hint">On the other device, open <span className="mono pairing-code-link">{link}</span>, or go to {host} and type the code. This dialog notices when the code is used.</p>
  </div>;
}
