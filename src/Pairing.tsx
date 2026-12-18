import { createContext, Fragment, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowClockwise, ArrowSquareOut, HardDrives, Info, LinkSimple } from '@phosphor-icons/react';
import { normalizePairingCode, PAIR_HASH_PREFIX, type AuthStatus } from '../shared/auth';
import { api, ApiRequestError, errorMessage, UNPAIRED_EVENT } from './web-sdk/api';
import { ErrorNotice, ShelfMark, Spinner, Toast } from './web-ui-kit/components';
import { clearSnapshot } from './offline';
import { shelfPlatform } from './web-sdk/platform';
import { codeLifetime, defaultDeviceName, formatCodeInput, inExtension, pairingErrorMessage, panelBaseUrl } from './devices';
import './pairing.css';

interface PairingContextValue {
  /** Last known pairing status; null until the server has answered. */
  status: AuthStatus | null;
  /** Records a fresh status; a required-but-unpaired one locks the shelf. */
  update: (status: AuthStatus) => void;
  /** This browser's session is gone: show the pairing screen. */
  signedOut: () => void;
}

const PairingContext = createContext<PairingContextValue>({ status: null, update: () => {}, signedOut: () => {} });
export const usePairing = () => useContext(PairingContext);

const UNPAIRED_STATUS: AuthStatus = { required: true, paired: false, session: null };

/** Reads a pairing link's code and removes the fragment, so the code does not linger and `#` stays Home. */
function takePairCode(): string {
  if (inExtension() || !window.location.hash.startsWith(PAIR_HASH_PREFIX)) return '';
  let raw = window.location.hash.slice(PAIR_HASH_PREFIX.length);
  try { raw = decodeURIComponent(raw); } catch { /* Keep the raw text; validation explains it. */ }
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
  return formatCodeInput(raw);
}
// Taken once per page load: StrictMode runs state initializers twice, and the first run clears the hash.
let initialLinkCode: string | undefined;
const linkCodeAtLoad = () => (initialLinkCode ??= takePairCode());

/**
 * Shows the shelf unless the server says this browser is not paired. First paint never waits for
 * the status request: with pairing off, or the server unreachable, the shelf (and its offline
 * snapshot) behaves as before. Once the server answers `unpaired`, the shelf unmounts, which stops
 * its polling, and the saved snapshot is forgotten so private data is not shown again.
 */
export function PairingGate({ children }: { children: ReactNode }) {
  const [linkCode, setLinkCode] = useState(linkCodeAtLoad);
  const [locked, setLocked] = useState(() => Boolean(linkCodeAtLoad()));
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [epoch, setEpoch] = useState(0);
  const [notice, setNotice] = useState('');
  const statusRef = useRef(status);
  statusRef.current = status;

  const lock = useCallback(() => { clearSnapshot(); setLocked(true); }, []);
  const update = useCallback((next: AuthStatus) => {
    setStatus(next);
    if (next.required && !next.paired) lock();
  }, [lock]);
  const signedOut = useCallback(() => { setStatus(UNPAIRED_STATUS); lock(); }, [lock]);
  const paired = useCallback((next: AuthStatus, already = false) => {
    setStatus(next); setLinkCode(''); setLocked(false); setEpoch(value => value + 1);
    if (already) setNotice('This browser is already paired. Open the pairing link on the device you want to add.');
  }, []);
  const dismissNotice = useCallback(() => setNotice(''), []);

  useEffect(() => {
    const controller = new AbortController();
    // A pairing link checks status itself before redeeming its code.
    if (!linkCodeAtLoad()) {
      // Deferred like the shelf's first load, so StrictMode's probe mount aborts nothing shared.
      void Promise.resolve().then(() => controller.signal.aborted ? undefined : api.authStatus(controller.signal))
        .then(next => { if (next && !controller.signal.aborted) update(next); })
        .catch(() => { /* Unreachable or an older server: keep the shelf and its offline behavior. */ });
    }
    const unpaired = () => signedOut();
    const hashchange = () => {
      if (!window.location.hash.startsWith(PAIR_HASH_PREFIX)) return;
      const code = takePairCode();
      if (!code) return;
      if (statusRef.current?.paired) { setNotice('This browser is already paired. Open the pairing link on the device you want to add.'); return; }
      setLinkCode(code); setLocked(true);
    };
    window.addEventListener(UNPAIRED_EVENT, unpaired);
    window.addEventListener('hashchange', hashchange);
    return () => { controller.abort(); window.removeEventListener(UNPAIRED_EVENT, unpaired); window.removeEventListener('hashchange', hashchange); };
  }, [update, signedOut]);

  const value = useMemo(() => ({ status, update, signedOut }), [status, update, signedOut]);
  return <PairingContext.Provider value={value}>
    {locked
      ? inExtension() ? <ExtensionPairing onPaired={paired} /> : <PairingScreen key={linkCode} initialCode={linkCode} onPaired={paired} />
      : <Fragment key={epoch}>{children}</Fragment>}
    {notice && <Toast message={notice} onDismiss={dismissNotice} />}
  </PairingContext.Provider>;
}

type OnPaired = (status: AuthStatus, already?: boolean) => void;

/** Re-checks when the tab comes back, e.g. after pairing in another tab of this browser. */
function useRecheckOnReturn(onPaired: OnPaired, paused: () => boolean) {
  useEffect(() => {
    let controller: AbortController | null = null;
    const check = () => {
      if (document.hidden || paused() || controller) return;
      controller = new AbortController();
      const current = controller;
      api.authStatus(current.signal)
        .then(next => { if (!current.signal.aborted && (next.paired || !next.required)) onPaired(next); })
        .catch(() => {})
        .finally(() => { if (controller === current) controller = null; });
    };
    document.addEventListener('visibilitychange', check);
    return () => { document.removeEventListener('visibilitychange', check); controller?.abort(); };
  }, [onPaired, paused]);
}

function PairingLayout({ title, lead, children }: { title: string; lead: ReactNode; children: ReactNode }) {
  return <main className="pairing-screen">
    <div className="pairing-panel">
      <p className="pairing-brand"><ShelfMark /><span>Project Shelf</span></p>
      <h1>{title}</h1>
      <p className="pairing-lead">{lead}</p>
      {children}
    </div>
  </main>;
}

function PairingScreen({ initialCode, onPaired }: { initialCode: string; onPaired: OnPaired }) {
  const autoSubmit = Boolean(initialCode);
  const [code, setCode] = useState(initialCode);
  const [name, setName] = useState(defaultDeviceName);
  const [busy, setBusy] = useState(autoSubmit);
  const [error, setError] = useState<{ message: string; code: boolean } | null>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const nameRef = useRef(name);
  nameRef.current = name;
  const errorId = useId();

  const pair = useCallback(async (value: string) => {
    if (submitting.current) return;
    const normalized = normalizePairingCode(value);
    if (!normalized) {
      setBusy(false);
      setError({ message: value.trim() ? 'That is not a pairing code. Codes have 8 letters and digits, like ABCD-2345, and never use I, L, O, U, 0 or 1.' : 'Enter the pairing code shown on your paired browser.', code: true });
      codeRef.current?.focus();
      return;
    }
    submitting.current = true; setBusy(true); setError(null);
    try {
      const result = await api.pair(normalized, nameRef.current.trim() || undefined);
      onPaired(result.status);
    } catch (err) {
      setError({ message: pairingErrorMessage(err), code: err instanceof ApiRequestError && err.status === 401 });
      setBusy(false);
      codeRef.current?.focus(); codeRef.current?.select();
    } finally { submitting.current = false; }
  }, [onPaired]);

  useEffect(() => {
    if (!autoSubmit) return;
    const controller = new AbortController();
    api.authStatus(controller.signal).then(status => {
      if (controller.signal.aborted) return;
      if (status.paired) onPaired(status, true);
      else void pair(initialCode);
    }).catch(err => {
      if (controller.signal.aborted) return;
      setBusy(false); setError({ message: pairingErrorMessage(err), code: false });
    });
    return () => controller.abort();
  }, []);

  useRecheckOnReturn(onPaired, useCallback(() => submitting.current, []));

  function submit(event: FormEvent) { event.preventDefault(); void pair(code); }

  return <PairingLayout title="Pair this browser." lead="This Project Shelf only opens in browsers you have paired. Enter a pairing code to add this one.">
    <form className="pairing-form" onSubmit={submit} noValidate aria-busy={busy || undefined}>
      <label className="field">
        <span className="field-label">Pairing code</span>
        <input ref={codeRef} className="pairing-code-input" value={code} onChange={event => { setCode(formatCodeInput(event.target.value)); if (error?.code) setError(null); }}
          placeholder="XXXX-XXXX" autoComplete="one-time-code" autoCapitalize="characters" autoCorrect="off" spellCheck={false} inputMode="text" autoFocus readOnly={busy}
          aria-invalid={error?.code || undefined} aria-describedby={error ? errorId : undefined} />
      </label>
      <label className="field">
        <span className="field-label">Device name <span className="pairing-optional">optional</span></span>
        <input value={name} maxLength={80} onChange={event => setName(event.target.value)} readOnly={busy} autoComplete="off" />
        <span className="field-hint">Shown in Settings → Devices so you can recognize this browser later.</span>
      </label>
      {error && <p className="pairing-error" id={errorId} role="alert">{error.message}</p>}
      <button type="submit" className="button button-primary pairing-submit" disabled={busy}>{busy ? <Spinner /> : <LinkSimple size={16} weight="bold" />}{busy ? 'Pairing…' : 'Pair browser'}</button>
    </form>
    <div className="form-note pairing-hint"><Info size={17} aria-hidden="true" /><span>Get a code from <strong>Settings → Devices → Pair another device</strong> on a browser that is already paired, or run <code>bun run pair</code> on the server. Each code works once, for {codeLifetime}. Every panel address is paired separately.</span></div>
  </PairingLayout>;
}

/** The extension's new tab cannot set the panel's cookie, so it sends the user to the panel to pair. */
function ExtensionPairing({ onPaired }: { onPaired: OnPaired }) {
  const base = panelBaseUrl();
  const host = new URL(base).host;
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState('');
  const checkingRef = useRef(false);
  const openSettings = shelfPlatform().openExtensionSettings;

  async function check() {
    if (checkingRef.current) return;
    checkingRef.current = true; setChecking(true); setMessage('');
    try {
      const status = await api.authStatus();
      if (status.paired || !status.required) onPaired(status);
      else setMessage(`This browser is not paired with ${host} yet.`);
    } catch (err) { setMessage(pairingErrorMessage(err)); }
    finally { checkingRef.current = false; setChecking(false); }
  }
  useRecheckOnReturn(onPaired, useCallback(() => checkingRef.current, []));

  return <PairingLayout title="Pair this browser first." lead={<>Project Shelf at <strong>{host}</strong> only opens in paired browsers. Open it in a tab and enter a pairing code there; this new tab and the dev-server bubble then use the same pairing.</>}>
    <div className="pairing-actions">
      <a className="button button-primary" href={base} target="_blank" rel="noreferrer">Open {host}<ArrowSquareOut size={15} aria-hidden="true" /></a>
      <button type="button" className="button" onClick={() => void check()} disabled={checking}>{checking ? <Spinner /> : <ArrowClockwise size={16} />}Check again</button>
    </div>
    {message && <ErrorNotice message={message} />}
    <div className="form-note pairing-hint"><Info size={17} aria-hidden="true" /><span>Codes come from <strong>Settings → Devices</strong> on a paired browser, or <code>bun run pair</code> on the server.{openSettings && <> Connected to the wrong server? <button type="button" className="text-button pairing-inline-button" onClick={() => { void openSettings().catch(err => setMessage(errorMessage(err))); }}><HardDrives size={13} aria-hidden="true" />Extension settings</button></>}</span></div>
  </PairingLayout>;
}
