// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../api";
import { SeriesPage } from "./Series";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.spyOn(api, "nodes").mockResolvedValue({ nodes: [], defaultEncodeNodeId: "", thisNodeId: "local" });
  vi.spyOn(api, "settings").mockRejectedValue(new Error("No settings"));
  vi.spyOn(api, "series").mockResolvedValue({
    items: [{ id: "show", key: "tv:7", instanceId: "tv", instanceName: "TV", arrSeriesId: 7,
      showTitle: "Voyager", episodeCount: 172, healthyCount: 172, suggestionCount: 0 }],
    nextOffset: null, total: 1,
  });
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(SeriesPage))));
  const options = host.querySelector<HTMLButtonElement>('button[aria-label="Options for Voyager"]')!;
  expect(options.getAttribute("aria-expanded")).toBe("false");
  await act(async () => options.click());
  expect(options.getAttribute("aria-expanded")).toBe("true");
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
});

it("keeps series options and optimization available without the former preset controls", () => {
  expect(host.textContent).toContain("Optimize all episodes");
  expect(host.textContent).toContain("Remove this series from Sonarr");
  expect(host.textContent).not.toContain("Restore series");
});

it("starts episode verification from the expanded show without queueing conversions", async () => {
  const page = { total: 172, done: 0, items: [], nextOffset: null, flagged: 0 };
  vi.spyOn(api, "seriesEpisodes").mockResolvedValue({ total: 0, items: [], nextOffset: null });
  vi.spyOn(api, "verification").mockResolvedValue({ ...page, status: "idle" });
  vi.spyOn(api, "verifyEpisodes").mockResolvedValue({ ...page, status: "running" });
  await act(async () => host.querySelector<HTMLButtonElement>(".series-toggle")!.click());
  const verify = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Verify episodes");
  await act(async () => verify!.click());
  expect(host.textContent).toContain("Checking 0 of 172 files");
  expect(host.textContent).toContain("Cancel scan");
});
