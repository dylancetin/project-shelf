import { LockSimple } from '@phosphor-icons/react';

/** Pairing happens on the panel itself, in a normal tab; the extension then shares that browser's session. */
export function panelHome(location: Pick<Location, 'href'>): string {
  return new URL('./', location.href).href;
}

/** The popup's answer when the panel refuses this browser because it is not paired. */
export function Unpaired({ home = panelHome(window.location) }: { home?: string }) {
  return <div className="embed-card">
    <div className="embed-scroll embed-unpaired">
      <div className="embed-empty">
        <span className="empty-icon"><LockSimple size={22} aria-hidden="true" /></span>
        <h3>This browser is not paired.</h3>
        <p>Your Project Shelf only answers paired browsers. Open it in a normal tab and pair this browser there; the extension then uses the same pairing.</p>
        <a className="button" href={home} target="_blank" rel="noreferrer">Open Shelf to pair</a>
      </div>
    </div>
  </div>;
}
