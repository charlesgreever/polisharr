// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api";
import { SeriesPage } from "./Series";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.restoreAllMocks());

it("previews the entire collapsed series and queues preset 06 only on confirmation", async () => {
  vi.spyOn(api, "nodes").mockResolvedValue({ nodes: [], defaultEncodeNodeId: "", thisNodeId: "local" });
  vi.spyOn(api, "settings").mockRejectedValue(new Error("No settings"));
  vi.spyOn(api, "series").mockResolvedValue({
    items: [{ id: "show", key: "tv:7", instanceId: "tv", instanceName: "TV", arrSeriesId: 7,
      showTitle: "Voyager", episodeCount: 172, healthyCount: 172, suggestionCount: 0 }],
    nextOffset: null, total: 1,
  });
  const counts = { eligible: 66, queued: 0, shared: 0, busy: 0, skipped: 106, codec: "av1" as const,
    pending: 0, progressive: 102, inconclusive: 3, failed: 1 };
  const restore = vi.spyOn(api, "restoreSeries").mockResolvedValueOnce({ ...counts, pending: 12 })
    .mockImplementation(async (_, __, ___, preview) => ({ ...counts, queued: preview ? 0 : 66 }));
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(SeriesPage))));
    const select = host.querySelector<HTMLSelectElement>('select[aria-label*="Restoration preset"]')!;
    const button = [...host.querySelectorAll("button")].find((item) => item.textContent === "Restore series")!;
    await act(async () => {
      select.value = "06";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => button.click());
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/66 interlaced files.*Voyager.*06.*AV1/));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toContain("102 progressive");
    expect(restore.mock.calls).toEqual([["tv", 7, "06", true], ["tv", 7, "06", true]]);
    await act(async () => button.click());
    expect(restore).toHaveBeenLastCalledWith("tv", 7, "06", false);
    expect(host.textContent).toContain("Queued 66 files");
  } finally {
    await act(async () => root.unmount());
  }
});
