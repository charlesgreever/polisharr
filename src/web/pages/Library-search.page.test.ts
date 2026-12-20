// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MoviesPage } from "./Movies";
import { SeriesPage } from "./Series";
import { HistoryPage } from "./History";
import { SuggestionsPage } from "./Suggestions";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let requests: URL[];

function Location() {
  const { search } = useLocation();
  return createElement("output", null, search);
}

async function render(page: ComponentType, path: string) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [path] },
    createElement(page), createElement(Location))));
  return host;
}

function type(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(input: HTMLInputElement, key: string) {
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
}

beforeEach(() => {
  vi.useFakeTimers();
  requests = [];
  vi.stubGlobal("fetch", async (path: string) => {
    const url = new URL(path, "http://localhost");
    requests.push(url);
    if (url.pathname === "/api/nodes") return Response.json({ nodes: [], defaultEncodeNodeId: "" });
    if (url.pathname === "/api/settings") return Response.json({});
    if (url.pathname === "/api/library/series") return Response.json({
      items: [{ id: "show", key: "tv:7", instanceId: "tv", instanceName: "TV", arrSeriesId: 7,
        showTitle: "Voyager", episodeCount: 172, healthyCount: 172, suggestionCount: 0 }],
      nextOffset: null, total: 1,
    });
    return Response.json({ items: [], total: 0, libraryTotal: 170, nextOffset: null });
  });
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("library and work list search", () => {
  it("restores movie filters, submits immediately, and clears without dropping the sort", async () => {
    const host = await render(MoviesPage, "/movies?work=1&sort=size&q=arrival");
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search movies"]')!;
    expect(input.value).toBe("arrival");
    expect(host.textContent).toContain("No movies match this search");
    const movies = () => requests.filter((url) => url.pathname === "/api/library/movies");
    type(input, "amelie ");
    await press(input, "Enter");
    expect(Object.fromEntries(movies().at(-1)!.searchParams)).toMatchObject({ q: "amelie", sort: "size", work: "1" });
    expect(host.querySelector("output")?.textContent).toContain("q=amelie");
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(movies()).toHaveLength(2);
    await press(input, "Escape");
    expect(input.value).toBe("");
    expect(host.querySelector("output")?.textContent).toBe("?work=1&sort=size");
    expect(movies().at(-1)?.searchParams.has("q")).toBe(false);
  });

  it("keeps an episode search inside its show and reuses the result after collapse", async () => {
    const host = await render(SeriesPage, "/series?sort=episodes&q=voy");
    const episodes = () => requests.filter((url) => url.pathname.endsWith("/episodes"));
    const series = requests.find((url) => url.pathname === "/api/library/series")!;
    expect(Object.fromEntries(series.searchParams)).toMatchObject({ q: "voy", sort: "episodes" });
    expect(episodes()).toHaveLength(0);
    const toggle = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Voyager"))!;
    await act(async () => toggle.click());
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search episodes of Voyager"]')!;
    type(input, "2x");
    type(input, "2x7");
    await act(async () => { await vi.advanceTimersByTimeAsync(230); });
    expect(episodes()).toHaveLength(2);
    expect(episodes()[1].pathname).toBe("/api/library/series/tv/7/episodes");
    expect(episodes()[1].searchParams.get("q")).toBe("2x7");
    expect(host.textContent).toContain("No episodes match this search");
    await act(async () => toggle.click());
    await act(async () => toggle.click());
    expect(episodes()).toHaveLength(2);
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Search episodes of Voyager"]')?.value).toBe("2x7");
  });

  it("keeps a history query with its outcome and avoids lookups for extra spaces", async () => {
    const host = await render(HistoryPage, "/history?outcome=failed&q=voyager");
    expect(Object.fromEntries(requests[0].searchParams)).toMatchObject({ q: "voyager", outcome: "failed" });
    const input = host.querySelector<HTMLInputElement>("input")!;
    type(input, "voyager  ");
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(requests).toHaveLength(1);
    type(input, "voyager 3x1");
    await press(input, "Enter");
    expect(host.querySelector("output")?.textContent).toBe("?outcome=failed&q=voyager+3x1");
  });

  it("restores suggestion filters and clears them together, keeping the sort", async () => {
    const host = await render(SuggestionsPage, "/suggestions?q=ted&codec=hevc&overCap=true&sort=savings");
    const searches = () => requests.filter((url) => url.pathname === "/api/suggestions");
    expect(Object.fromEntries(searches()[0].searchParams)).toMatchObject({
      q: "ted", codec: "hevc", overCap: "true", sort: "savings",
    });
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="Codec"]')?.value).toBe("hevc");
    const clear = [...host.querySelectorAll("button")].find((button) => button.textContent === "Clear search and filters")!;
    await act(async () => clear.click());
    expect(host.querySelector("output")?.textContent).toBe("?sort=savings");
    expect(searches()).toHaveLength(2);
    expect(searches()[1].searchParams.has("codec")).toBe(false);
  });
});
