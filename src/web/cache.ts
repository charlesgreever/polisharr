type CacheEntry = { value: unknown; at: number };

const MAX_ENTRIES = 200;
const SOFT_TTL_MS = 5 * 60 * 1_000;
const PREFETCH_DEDUPE_MS = 2_000;

const store = new Map<string, CacheEntry>();
const inflight = new Map<string, { promise: Promise<unknown>; at: number }>();

export function readCached<T>(key: string, maxAgeMs = SOFT_TTL_MS): T | undefined {
  const hit = store.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > maxAgeMs) {
    store.delete(key);
    return undefined;
  }
  return hit.value as T;
}

export function writeCached<T>(key: string, value: T): T {
  if (store.has(key)) store.delete(key);
  else if (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(key, { value, at: Date.now() });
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
