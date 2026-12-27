// @vitest-environment happy-dom
import { createElement, StrictMode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { invalidateCache, markCacheStale, writeCached } from "./cache.ts";
import { usePagedList } from "./use-paged-list.ts";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe("usePagedList", () => {
  it("keeps loaded rows when a poll finds an insertion and removes only deleted rows", async () => {
    vi.useFakeTimers();
    const container = document.createElement("div");
    const root = createRoot(container);
    let rows = ["b", "c", "d", "e"];
    const offsets: number[] = [];
    function List() {
      const list = usePagedList({
        loadPage: async (offset, limit) => {
          offsets.push(offset);
          return {
            items: rows.slice(offset, offset + limit),
            total: rows.length,
            nextOffset: offset + limit < rows.length ? offset + limit : null,
          };
        },
        keyOf: (row) => row,
        pageSize: 2,
        pollMs: 100,
      });
      return createElement("button", { onClick: list.loadMore }, list.items.join(","));
    }
    try {
      await act(async () => root.render(createElement(List)));
      await act(async () => container.querySelector("button")?.click());
      expect(container.textContent).toBe("b,c,d,e");
      offsets.length = 0;
      rows.unshift("a");
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(container.textContent).toBe("a,b,c,d,e");
      expect(offsets).toEqual([0, 2, 4]);
      rows = ["a", "c", "d", "e"];
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(container.textContent).toBe("a,c,d,e");
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it("loads the latest filter when it changes during a refresh", async () => {
    let finishRefresh!: () => void;
    const refreshing = new Promise<void>((resolve) => { finishRefresh = resolve; });
    let requests = 0;
    const signals: AbortSignal[] = [];
    function List({ filter }: { filter: string }) {
      const list = usePagedList({
        queryKey: filter,
        loadPage: async (_offset, _limit, signal) => {
          signals.push(signal);
          if (++requests === 2) await refreshing;
          return { items: [filter], nextOffset: null, total: 1 };
        },
        keyOf: (row) => row,
      });
      return createElement("button", { onClick: list.refresh }, list.items.join(","));
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(createElement(List, { filter: "all" })));
    expect(container.textContent).toBe("all");
    await act(async () => container.querySelector("button")?.click());
    await act(async () => root.render(createElement(List, { filter: "kept" })));
    expect(signals[1].aborted).toBe(true);
    expect(container.textContent).toBe("kept");
    await act(async () => finishRefresh());
    expect(container.textContent).toBe("kept");
    act(() => root.unmount());
  });

  it("loads its first page after the Strict Mode effect replay", async () => {
    function List() {
      const list = usePagedList({
        loadPage: async () => ({ items: [{ id: "one" }], nextOffset: null, total: 1 }),
        keyOf: (row) => row.id,
      });
      return createElement("p", null, list.loading ? "Loading" : list.items.map((row) => row.id).join(","));
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(List)));
    });

    expect(container.textContent).toBe("one");
    act(() => root.unmount());
  });

  it("reloads already opened pages after a row action without dropping later pages", async () => {
    const pages: Record<number, Array<{ id: string }>> = {
      0: [{ id: "a" }, { id: "b" }],
      2: [{ id: "c" }],
    };
    let loaded = 0;
    function List() {
      const list = usePagedList({
        loadPage: async (offset, limit) => {
          loaded += 1;
          const items = pages[offset] ?? [];
          return { items, nextOffset: offset + limit < 3 ? offset + limit : null, total: 3 };
        },
        keyOf: (row) => row.id,
        pageSize: 2,
      });
      return createElement("div", null,
        createElement("p", null, list.items.map((row) => row.id).join(",")),
        createElement("button", { type: "button", onClick: () => void list.loadMore() }, "more"),
        createElement("button", { type: "button", onClick: () => void list.refresh() }, "refresh"),
      );
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(List)));
    });
    await act(async () => {
      container.querySelector("button")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector("p")?.textContent).toBe("a,b,c");
    pages[0] = [{ id: "b" }, { id: "d" }];
    pages[2] = [{ id: "c" }];
    const before = loaded;
    await act(async () => {
      container.querySelectorAll("button")[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(loaded).toBeGreaterThan(before);
    expect(container.querySelector("p")?.textContent).toBe("b,d,c");
    act(() => root.unmount());
  });

  it("renders fresh cached rows without a redundant fetch and revalidates stale cache silently", async () => {
    const cacheKey = "/api/test-list?offset=0&limit=50";
    writeCached(cacheKey, { items: [{ id: "cached" }], nextOffset: null, total: 1 });
    let fetches = 0;
    const seenLoading: boolean[] = [];

    function List() {
      const list = usePagedList({
        cacheKey,
        loadPage: async () => {
          fetches += 1;
          return { items: [{ id: "fresh" }], nextOffset: null, total: 1 };
        },
        keyOf: (row: { id: string }) => row.id,
      });
      seenLoading.push(list.loading);
      return createElement("p", null, list.items.map((row) => row.id).join(","));
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(List)));
      expect(container.textContent).toBe("cached");
      expect(fetches).toBe(0);
      expect(seenLoading.every((flag) => !flag)).toBe(true);
      act(() => root.unmount());

      markCacheStale([cacheKey]);
      const root2 = createRoot(container);
      seenLoading.length = 0;
      await act(async () => root2.render(createElement(List)));
      expect(fetches).toBe(1);
      expect(container.textContent).toBe("fresh");
      expect(seenLoading.every((flag) => !flag)).toBe(true);
      act(() => root2.unmount());
    } finally {
      invalidateCache();
    }
  });
});
