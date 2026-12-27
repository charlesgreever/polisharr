import { useCallback, useEffect, useRef, useState } from "react";
import type { LibraryPage } from "./api";
import { cacheAge, readCached, samePayload } from "./cache";
import { loadRetainedPages, mergeByKey, refreshFirstPageByKey, retainedNextOffset } from "./library-pages";
import { pollWhileVisible } from "./poll";

type LoadMode = "reset" | "append" | "poll" | "refresh";
const FRESH_CACHE_MS = 4_000;

export function usePagedList<T>(options: {
  loadPage: (offset: number, limit: number, signal: AbortSignal) => Promise<LibraryPage<T>>;
  keyOf: (row: T) => string;
  queryKey?: string;
  cacheKey?: string;
  pageSize?: number;
  pollMs?: number;
  enabled?: boolean;
  onPage?: (page: LibraryPage<T>) => void;
}) {
  const pageSize = options.pageSize ?? 50;
  const enabled = options.enabled ?? true;
  const initialCached = enabled && options.cacheKey ? readCached<LibraryPage<T>>(options.cacheKey) : undefined;
  const [page, setPage] = useState<LibraryPage<T> | undefined>(initialCached);
  const [loading, setLoading] = useState(enabled && !initialCached);
  const [error, setError] = useState("");
  const latest = useRef(options);
  latest.current = options;
  const current = useRef<LibraryPage<T> | undefined>(initialCached);
  const active = useRef<AbortController | null>(null);
  const pending = useRef<"refresh" | "reset" | null>(null);
  const mounted = useRef(false);

  const run = useCallback(async function load(mode: LoadMode, silent = false): Promise<void> {
    if (!mounted.current) return;
    if (active.current) {
      if (mode === "reset") pending.current = mode;
      if (mode === "refresh") pending.current ??= mode;
      return;
    }
    const previous = current.current;
    const offset = mode === "append" ? previous?.nextOffset : 0;
    if (offset == null) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    const { loadPage, keyOf } = latest.current;
    const read = (start: number) => loadPage(start, pageSize, signal);
    if (!silent) setLoading(true);
    setError("");
    try {
      const first = await read(offset);
      if (signal.aborted) return;
      const rows = previous?.items ?? [];
      const shifted = mode === "poll" && rows.length > pageSize && (
        first.total !== previous?.total || first.items.some((row, i) => keyOf(row) !== keyOf(rows[i]))
      );
      let next = first;
      if (mode === "refresh" || shifted) {
        // Reuse the poll result and keep rows displaced by up to one page of new arrivals.
        const added = rows.length > pageSize ? Math.max(0, first.total - (previous?.total ?? 0)) : 0;
        const wanted = Math.max(pageSize, rows.length + Math.min(pageSize, added));
        const retained = await loadRetainedPages(async (start) => {
          const result = start === 0 ? first : await read(start);
          signal.throwIfAborted();
          return result;
        }, wanted, keyOf);
        next = { ...first, ...retained };
      } else if (mode === "append") {
        next = { ...first, items: mergeByKey(rows, first.items, keyOf) };
      } else if (mode === "poll") {
        const items = refreshFirstPageByKey(rows, first.items, pageSize, first.total, keyOf);
        next = { ...first, items, nextOffset: retainedNextOffset(items.length, first.total) };
      }
      if (signal.aborted) return;
      if (!silent || !samePayload(previous, next)) {
        latest.current.onPage?.(first);
        current.current = next;
        setPage(next);
      }
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : "This list could not be loaded.");
    } finally {
      if (active.current === controller) {
        active.current = null;
        const queued = pending.current;
        pending.current = null;
        if (queued) void load(queued);
        else if (!silent) setLoading(false);
      }
    }
  }, [pageSize]);

  useEffect(() => {
    mounted.current = enabled;
    const cached = enabled && options.cacheKey ? readCached<LibraryPage<T>>(options.cacheKey) : undefined;
    if (cached) {
      current.current = cached;
      setPage((previous) => (samePayload(previous, cached) ? previous : cached));
      latest.current.onPage?.(cached);
    } else if (!enabled) {
      current.current = undefined;
      setPage(undefined);
    }
    setError("");
    setLoading(enabled && !cached);
    if (enabled) {
      const age = options.cacheKey ? cacheAge(options.cacheKey) : undefined;
      if (!cached) {
        void run("reset", false);
      } else if (age === undefined || age >= FRESH_CACHE_MS) {
        void run("reset", true);
      }
    }
    return () => {
      mounted.current = false;
      active.current?.abort();
      active.current = null;
      pending.current = null;
    };
  }, [enabled, options.queryKey, options.cacheKey, run]);

  useEffect(() => {
    if (enabled && options.pollMs) return pollWhileVisible(options.pollMs, () => run("poll", true), false);
  }, [enabled, options.pollMs, run]);

  return {
    items: page?.items ?? [],
    nextOffset: page?.nextOffset ?? null,
    total: page?.total ?? 0,
    pendingCount: page?.pendingCount ?? 0,
    finishedCount: page?.finishedCount ?? 0,
    loading,
    loaded: !!page,
    error,
    loadMore: useCallback(() => run("append"), [run]),
    reload: useCallback(() => run("reset"), [run]),
    refresh: useCallback(() => run("refresh"), [run]),
  };
}
