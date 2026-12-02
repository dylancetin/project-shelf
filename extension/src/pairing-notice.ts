import { appBaseUrl, UNPAIRED_MESSAGE } from './core';

/** Replaces a status line's text with the pairing explanation and a link that opens the panel in a new tab. */
export function showUnpaired(target: HTMLElement, panelUrl: string) {
  const link = document.createElement('a');
  link.className = 'text-link pairing-link';
  link.href = appBaseUrl(panelUrl);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = 'Open Shelf to pair ↗';
  target.replaceChildren(document.createTextNode(`${UNPAIRED_MESSAGE} `), link);
  target.classList.add('unpaired');
}
