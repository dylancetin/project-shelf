import { formatPairingCode, normalizePairingCode, PAIR_HASH_PREFIX, PAIRING_CODE_TTL_MS } from '../shared/auth';
import { ApiRequestError, errorMessage } from './web-sdk/api';
import { apiAsset, shelfPlatform } from './web-sdk/platform';

/** The extension mounts this frontend on a chrome-extension page; requests go through its bridge. */
export const inExtension = () => Boolean(shelfPlatform().request);

/** The panel's own base URL, also from the extension (where `location` is the extension page). */
export function panelBaseUrl(): string {
  return new URL('..', new URL(apiAsset('/health'), window.location.href)).href;
}

/** XXXX-XXXX, whether the server sends the code bare or already formatted. */
export function displayCode(code: string): string {
  const normalized = normalizePairingCode(code);
  return normalized ? formatPairingCode(normalized) : code;
}

export function pairingLink(code: string): string {
  return `${panelBaseUrl()}${PAIR_HASH_PREFIX}${displayCode(code)}`;
}

export const codeLifetime = `${Math.round(PAIRING_CODE_TTL_MS / 60000)} minutes`;

/**
 * Tidies typing and pasting into XXXX-XXXX: uppercases, drops spaces and other separators,
 * and accepts a whole pairing link. Look-alike letters stay, so validation can explain them.
 */
export function formatCodeInput(value: string): string {
  const link = value.indexOf(PAIR_HASH_PREFIX);
  const raw = link >= 0 ? value.slice(link + PAIR_HASH_PREFIX.length) : value;
  const chars = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  return chars.length > 4 ? `${chars.slice(0, 4)}-${chars.slice(4)}` : chars;
}

/** "Firefox on macOS" from a user agent string; empty when nothing is recognizable. */
export function describeUserAgent(ua: string, brave = false): string {
  const browser = brave ? 'Brave' : /Edg(e|A|iOS)?\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox'
    : /Chrome\/|CriOS\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /CrOS/.test(ua) ? 'ChromeOS'
    : /Macintosh|Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return browser && os ? `${browser} on ${os}` : browser || os;
}

export function deviceKind(ua: string): 'phone' | 'tablet' | 'desktop' {
  if (/iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua))) return 'tablet';
  return /iPhone|Mobile|Android/.test(ua) ? 'phone' : 'desktop';
}

/** A sensible default name for this browser; the server falls back to the user agent anyway. */
export function defaultDeviceName(): string {
  return describeUserAgent(navigator.userAgent, 'brave' in navigator) || 'This browser';
}

export function relativeTime(iso: string, now: number): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return 'unknown';
  const seconds = Math.round((time - now) / 1000);
  if (Math.abs(seconds) < 45) return 'just now';
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  const units: [Intl.RelativeTimeFormatUnit, number][] = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [unit, size] of units) if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
  return format.format(Math.round(seconds / 60), 'minute');
}

export function formatDate(iso: string): string {
  const time = Date.parse(iso);
  return Number.isFinite(time) ? new Date(time).toLocaleDateString(undefined, { dateStyle: 'medium' }) : 'an unknown date';
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** Network failures and timeouts reject without a server answer. */
export function unreachable(error: unknown): boolean {
  return !(error instanceof ApiRequestError) && (error instanceof TypeError || (error instanceof DOMException && ['TimeoutError', 'AbortError', 'NetworkError'].includes(error.name)));
}

export function pairingErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 429) return 'Too many attempts from this device. Wait a minute, then try again.';
    if (error.status === 401) return `That code is not valid or has expired. Each code works once, for ${codeLifetime}; create a new one on a paired browser.`;
    return error.message;
  }
  if (unreachable(error)) return 'Project Shelf is not reachable. Check that the server is running and this device is on its network, then try again.';
  return errorMessage(error);
}
