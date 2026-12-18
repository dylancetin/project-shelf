import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { errorMessage, isUnpaired } from '../web-sdk/api';

export interface Poll<T> {
  /** Null until the first answer for the current key. A failed refresh keeps the last answer. */
  data: T | null;
  error: string | null;
  /** Fetches now, abandoning any request still in flight so an older answer cannot land after it. */
  refresh: () => void;
  /** Replaces the current answer, e.g. with the project an action just returned. */
  patch: (update: (current: T) => T) => void;
}

interface Snapshot<T> { key: string; data: T | null; error: string | null }

/** How long to wait between checks while the panel refuses this browser as unpaired: it is waiting on the user. */
export const UNPAIRED_MS = 30_000;

/**
 * Whether the panel refused this browser because it is not paired. One refusal stands for every request
 * the frame makes, since they all carry the same cookie. Only an answer to a request that started after
 * the latest refusal clears it, so a reply that was already in flight when pairing ended cannot.
 */
export function createPairingTracker() {
  let unpaired = false;
  let epoch = 0;
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of listeners) listener(); };
  return {
    get unpaired() { return unpaired; },
    /** A token for a request about to start. */
    begin: () => epoch,
    refused() { epoch++; if (!unpaired) { unpaired = true; emit(); } },
    answered(token: number) { if (unpaired && token === epoch) { unpaired = false; emit(); } },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
export type PairingTracker = ReturnType<typeof createPairingTracker>;

/** The frame's one tracker: an embed document talks to one panel with one cookie jar. */
export const pairing = createPairingTracker();

export function useUnpaired(): boolean {
  return useSyncExternalStore(pairing.subscribe, () => pairing.unpaired);
}

/** Wait `ms` between fetches instead of the usual interval for as long as the latest answer is `idle`. */
export interface PollBackoff<T> { idle: (data: T) => boolean; ms: number }

/** The wait before the next fetch: the interval, stretched to the backoff while the latest answer is idle, and to `UNPAIRED_MS` while unpaired. */
export function nextDelay<T>(intervalMs: number, latest: T | null, backoff?: PollBackoff<T>, unpaired = false): number {
  const delay = backoff && latest !== null && backoff.idle(latest) ? Math.max(intervalMs, backoff.ms) : intervalMs;
  return unpaired ? Math.max(delay, UNPAIRED_MS) : delay;
}

/**
 * Loads once, then every `intervalMs` (null: once only). Ticks are skipped while the document is
 * hidden and a fetch runs as soon as it is visible again. `key` identifies what is being loaded;
 * a new key forgets the old answer instead of showing it for the new subject.
 */
export function usePoll<T>(
  key: string, load: (signal: AbortSignal) => Promise<T>, intervalMs: number | null, enabled = true, backoff?: PollBackoff<T>,
): Poll<T> {
  const [snapshot, setSnapshot] = useState<Snapshot<T>>({ key, data: null, error: null });
  const loadRef = useRef(load);
  loadRef.current = load;
  const backoffRef = useRef(backoff);
  backoffRef.current = backoff;
  const refreshRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let loaded = false;
    let latest: T | null = null;
    let inFlight: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => {
      if (alive && intervalMs !== null) timer = setTimeout(tick, nextDelay(intervalMs, latest, backoffRef.current, pairing.unpaired));
    };
    async function fetchNow() {
      clearTimeout(timer);
      inFlight?.abort();
      const controller = new AbortController();
      inFlight = controller;
      const token = pairing.begin();
      try {
        const data = await loadRef.current(controller.signal);
        if (controller.signal.aborted) return;
        loaded = true;
        latest = data;
        setSnapshot({ key, data, error: null });
        pairing.answered(token);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isUnpaired(error)) {
          // Nothing fetched before the refusal may stay on screen: an unpaired browser sees no runtime data.
          latest = null;
          setSnapshot({ key, data: null, error: errorMessage(error) });
          pairing.refused();
        } else setSnapshot(current => ({ key, data: current.key === key ? current.data : null, error: errorMessage(error) }));
      }
      if (inFlight === controller) { inFlight = null; schedule(); }
    }
    function tick() {
      if (document.hidden) schedule(); else void fetchNow();
    }
    const visibility = () => { if (!document.hidden && (!loaded || intervalMs !== null)) void fetchNow(); };

    refreshRef.current = () => void fetchNow();
    document.addEventListener('visibilitychange', visibility);
    if (document.hidden) schedule(); else void fetchNow();
    return () => {
      alive = false;
      inFlight?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
      refreshRef.current = () => {};
    };
  }, [key, intervalMs, enabled]);

  const refresh = useCallback(() => refreshRef.current(), []);
  const patch = useCallback((update: (current: T) => T) => {
    setSnapshot(current => current.data === null || current.key !== key ? current : { ...current, data: update(current.data) });
  }, [key]);
  const fresh = snapshot.key === key;
  return { data: fresh ? snapshot.data : null, error: fresh ? snapshot.error : null, refresh, patch };
}

/** Re-renders every second while `active`, for uptime. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}
