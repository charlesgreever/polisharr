type CacheEntry = { value: unknown; at: number; stale?: boolean };

const MAX_ENTRIES = 200;
const SOFT_TTL_MS = 5 * 60 * 1_000;
const PREFETCH_DEDUPE_MS = 2_000;

const store = new Map<string, CacheEntry>();
const inflight = new Map<string, { promise: Promise<unknown>; at: number }>();

export function readCached<T>(key: string, maxAgeMs?: number): T | undefined {
  const hit = store.get(key);
  if (!hit) return undefined;
  const age = Date.now() - hit.at;
  if (age > SOFT_TTL_MS) {
    store.delete(key);
    return undefined;
  }
  if (maxAgeMs !== undefined && (hit.stale || age > maxAgeMs)) {
    return undefined;
  }
  return hit.value as T;
}

export function cacheAge(key: string): number | undefined {
  const hit = store.get(key);
  if (!hit) return undefined;
  const age = Date.now() - hit.at;
  if (age > SOFT_TTL_MS) {
    store.delete(key);
    return undefined;
  }
  return hit.stale ? Number.POSITIVE_INFINITY : age;
}

export function writeCached<T>(key: string, value: T): T {
  if (store.has(key)) store.delete(key);
  else if (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(key, { value, at: Date.now(), stale: false });
  return value;
}

export function invalidateCache(prefix?: string): void {
  if (!prefix) {
    store.clear();
    inflight.clear();
    return;
  }
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) store.delete(key);
  }
  for (const key of inflight.keys()) {
    if (key.startsWith(prefix)) inflight.delete(key);
  }
}

export function markCacheStale(prefixes?: readonly string[]): void {
  for (const [key, entry] of store.entries()) {
    if (!prefixes || prefixes.some((prefix) => key.startsWith(prefix))) {
      entry.stale = true;
    }
  }
  for (const key of inflight.keys()) {
    if (!prefixes || prefixes.some((prefix) => key.startsWith(prefix))) {
      inflight.delete(key);
    }
  }
}

export function samePayload(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a == null || b == null || typeof a !== typeof b) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function prefetchOnce<T>(key: string, load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const cached = readCached<T>(key, PREFETCH_DEDUPE_MS);
  if (cached !== undefined) return Promise.resolve(cached);
  const existing = inflight.get(key);
  if (existing && now - existing.at < PREFETCH_DEDUPE_MS) return existing.promise as Promise<T>;
  const promise = load()
    .then((value) => writeCached(key, value))
    .finally(() => {
      if (inflight.get(key)?.promise === promise) inflight.delete(key);
    });
  inflight.set(key, { promise, at: now });
  return promise;
}
