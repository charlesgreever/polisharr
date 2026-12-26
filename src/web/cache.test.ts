import { afterEach, describe, expect, it, vi } from "vitest";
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

it("reuses a Settings preload and refreshes the saved choices after a write", async () => {
  const { api, prefetchPageData } = await import("./api");
  const requests: string[] = [];
  let preferredLanguage = "eng";
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    requests.push(path);
    if (init.method === "PUT") preferredLanguage = "spa";
    return Response.json({ preferredLanguage });
  });
  try {
    prefetchPageData("/settings");
    expect((await api.settings()).preferredLanguage).toBe("eng");
    expect(requests).toEqual(["/api/settings"]);
    await api.saveSettings({ preferredLanguage: "spa" });
    expect((await api.settings()).preferredLanguage).toBe("spa");
  } finally {
    vi.unstubAllGlobals();
  }
});
