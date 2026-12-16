/**
 * Contract between the panel's inert extension bridge document and the browser extension.
 * The server serves `EXTENSION_BRIDGE_PATH` (public, framed only by extension origins) with a
 * `<meta name=EXTENSION_BRIDGE_MARKER content=EXTENSION_BRIDGE_MARKER_VALUE>` marker; the extension
 * frames that path and its isolated bridge content script only runs where the marker is present.
 * The postMessage channel between the frame and extension pages is extension-internal (`extension/src/protocol.ts`).
 */
export const EXTENSION_BRIDGE_PATH = '/api/extension/bridge';
export const EXTENSION_BRIDGE_MARKER = 'project-shelf-extension-bridge';
export const EXTENSION_BRIDGE_MARKER_VALUE = '1';
