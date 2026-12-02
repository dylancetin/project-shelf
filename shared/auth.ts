/**
 * Device pairing contract. Pairing is off until the first device is paired; from then on every
 * request except the public ones (health, auth status/pair, the MCP endpoint with its own bearer,
 * the inert extension bridge document and the static frontend shell) needs a paired session cookie.
 */

/** One paired browser. A browser is paired per panel address, because cookies are per hostname. */
export interface DeviceSession {
  id: string;
  /** User-editable label, defaulted from the user agent when pairing. */
  name: string;
  createdAt: string;
  lastSeenAt: string;
  /** User agent at the most recent request, truncated. */
  userAgent: string;
  /** Remote address of the most recent request; empty when unknown. */
  address: string;
  /** Panel host (hostname[:port]) this browser paired through. */
  host: string;
  /** True for the session that made this request. */
  current: boolean;
}

/** A single-use code that pairs one more browser. Shown once; only its hash is stored. */
export interface PairingCode { code: string; expiresAt: string }

export interface AuthStatus {
  /** Pairing is on: unpaired requests are refused. */
  required: boolean;
  /** This request carries a valid session (always false while pairing is off). */
  paired: boolean;
  session: DeviceSession | null;
}

/** `code` on the 401 JSON error every gated route returns to an unpaired browser. */
export const UNPAIRED_CODE = 'unpaired';
export const SESSION_COOKIE = 'shelf_session';
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
/** Fragment a pairing link carries: `<panel origin>/#pair=XXXX-XXXX`. */
export const PAIR_HASH_PREFIX = '#pair=';

/** Codes are 8 characters from an alphabet without look-alikes, displayed as XXXX-XXXX. */
export const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';

/** Uppercases and strips separators/whitespace; returns '' when the input cannot be a code. */
export function normalizePairingCode(input: string): string {
  const code = input.toUpperCase().replace(/[\s-]/g, '');
  return code.length === 8 && [...code].every(char => PAIRING_ALPHABET.includes(char)) ? code : '';
}

export function formatPairingCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/*
 * Routes (all JSON, under /api/auth):
 *   GET    /status              public   -> AuthStatus
 *   POST   /pair {code, name?}  public   -> { status: AuthStatus } and sets the session cookie.
 *                                           401 for an unknown/expired/used code, 429 when rate limited.
 *                                           Redeeming a code while pairing is off turns it on.
 *   POST   /enable {name?}      only while pairing is off (409 otherwise): pairs the calling browser
 *                                           as the first device -> { status: AuthStatus }, sets the cookie.
 *   POST   /codes {}            paired   -> PairingCode (409 while pairing is off)
 *   GET    /sessions            paired   -> { sessions: DeviceSession[] } (empty while pairing is off)
 *   PATCH  /sessions/:id {name} paired   -> { session: DeviceSession }
 *   DELETE /sessions/:id        paired   -> { ok: true }; revoking the current one signs this browser
 *                                           out (clears the cookie). The last remaining session cannot
 *                                           be revoked (409): turn pairing off instead.
 *   DELETE /sessions            paired   -> { status: AuthStatus }; turns pairing off: removes every
 *                                           session and pending code and clears the cookie.
 * Recovery when no paired browser is left: `bun run pair` on the server prints a new code.
 */
