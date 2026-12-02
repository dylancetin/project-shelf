export const BRIDGE_CHANNEL = 'project-shelf-extension-v1';
export const BRIDGE_SCRIPT_ID = 'project-shelf-api-bridge';
export const BUBBLE_SCRIPT_ID = 'project-shelf-bubble';

export interface BridgeRequest { channel: typeof BRIDGE_CHANNEL; type: 'request'; id: string; path: string; method: string; body?: string }
export interface BridgeReply { channel: typeof BRIDGE_CHANNEL; type: 'reply'; id: string; status?: number; data?: unknown; error?: string }

const REQUEST_ID = /^[a-f0-9-]{36}$/;
const UUID = '[a-f0-9-]{36}';
// Device pairing routes are listed so the new tab can show pairing state and Settings → Devices; the server gates them.
const API_PATH = new RegExp(`^/(?:health|settings|scan|bookmarks/import|runtime-targets\\?url=[\\w.~!*'()%-]{1,4096}`
  + `|auth/(?:status|pair|enable|codes|sessions(?:/${UUID})?)`
  + `|agent-servers(?:/[a-f0-9-]+(?:/(?:logs|restart|stop|tunnel))?)?`
  + `|projects(?:/[a-zA-Z0-9_-]+(?:/(?:launch|start|stop|restart|tunnel|logs|duplicate|logos))?)?)$`);

export function validApiRequest(value: unknown): value is BridgeRequest {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return item.channel === BRIDGE_CHANNEL && item.type === 'request'
    && typeof item.id === 'string' && REQUEST_ID.test(item.id)
    && typeof item.path === 'string' && API_PATH.test(item.path)
    && typeof item.method === 'string' && ['GET', 'POST', 'PATCH', 'DELETE'].includes(item.method)
    && (item.body === undefined || (typeof item.body === 'string' && item.body.length <= 5 * 1024 * 1024));
}

/**
 * The id of a request-shaped message the bridge will not run. It is answered with an error instead of
 * silence, so the extension page fails fast rather than waiting on a reply that never comes.
 */
export function refusedRequestId(value: unknown): string | null {
  if (!value || typeof value !== 'object' || validApiRequest(value)) return null;
  const item = value as Record<string, unknown>;
  return item.channel === BRIDGE_CHANNEL && item.type === 'request' && typeof item.id === 'string' && REQUEST_ID.test(item.id) ? item.id : null;
}

export const REFUSED_REQUEST = 'The extension cannot make this server request. Update the extension to match your Shelf server.';

/**
 * The Response an extension page sees for a bridge reply. Any HTTP status and body pass through unchanged,
 * so the app can read a refusal such as `401 { code: 'unpaired' }` exactly as a same-origin fetch would.
 */
export function replyResponse(reply: BridgeReply): Response {
  if (reply.error) throw new Error(reply.error);
  if (!Number.isInteger(reply.status) || Number(reply.status) < 200 || Number(reply.status) > 599) throw new Error('Invalid server response.');
  return Response.json(reply.data ?? null, { status: reply.status });
}

export function trustedParent(origin: string, extensionId: string, source: MessageEventSource | null, parent: Window): boolean {
  return origin === `chrome-extension://${extensionId}` && source === parent;
}
