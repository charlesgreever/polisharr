import { afterEach, describe, expect, it } from "vitest";
import { invalidateCache, prefetchOnce, readCached, writeCached } from "./cache.ts";

afterEach(() => {
  invalidateCache();
});

describe("web SWR cache", () => {
  it("stores, reads, and invalidates cached responses", () => {
    writeCached("/api/home", { filesOptimized: 12 });
    writeCached("/api/nodes", { nodes: [] });
    expect(readCached("/api/home")).toEqual({ filesOptimized: 12 });
    invalidateCache("/api/home");
    expect(readCached("/api/home")).toBeUndefined();
    expect(readCached("/api/nodes")).toEqual({ nodes: [] });
    invalidateCache();
    expect(readCached("/api/nodes")).toBeUndefined();
  });

  it("deduplicates concurrent prefetch requests and warms the cache", async () => {
    let calls = 0;
    const load = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { ok: true };
    };
    const [a, b] = await Promise.all([prefetchOnce("/api/home", load), prefetchOnce("/api/home", load)]);
    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true });
    expect(calls).toBe(1);
    expect(readCached("/api/home")).toEqual({ ok: true });
  });
});
