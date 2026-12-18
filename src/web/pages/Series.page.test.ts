// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../api";
import { SeriesPage } from "./Series";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const counts = { eligible: 66, queued: 0, shared: 0, busy: 0, skipped: 106, codec: "av1" as const,
  pending: 0, progressive: 102, inconclusive: 3, failed: 1 };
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

function changeSelect(label: string, value: string) {
  const select = [...host.querySelectorAll("label")].find((item) => item.textContent?.startsWith(label))!.querySelector("select")!;
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function clickButton(label: string) {
  [...host.querySelectorAll("button")].find((item) => item.textContent === label)!.click();
}

it("previews the entire collapsed series with quick scans and queues preset 06 only on confirmation", async () => {
  const restore = vi.spyOn(api, "restoreSeries").mockResolvedValueOnce({ ...counts, pending: 12 })
    .mockImplementation(async (_, __, { preview }) => ({ ...counts, queued: preview ? 0 : 66 }));
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  await act(async () => changeSelect("Restoration preset", "06"));
  await act(async () => clickButton("Restore series"));
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/66 interlaced files.*Voyager.*06.*AV1/));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(confirm.mock.calls[0][0]).toContain("102 progressive");
  expect(restore.mock.calls.map(([, , options]) => options)).toEqual([
    { preset: "06", preview: true, mode: "auto", depth: "quick", retryFailures: true },
    { preset: "06", preview: true, mode: "auto", depth: "quick" },
  ]);
  await act(async () => clickButton("Restore series"));
  expect(restore).toHaveBeenLastCalledWith("tv", 7, { preset: "06", preview: false, mode: "auto", depth: "quick" }, undefined);
  expect(host.textContent).toContain("Queued 66 files");
});

it("can cancel a deep scan before confirmation", async () => {
  let finishPreview!: (result: typeof counts) => void;
  const restore = vi.spyOn(api, "restoreSeries").mockReturnValue(new Promise((resolve) => { finishPreview = resolve; }));
  const confirm = vi.spyOn(window, "confirm");
  await act(async () => changeSelect("Scan depth", "deep"));
  await act(async () => clickButton("Restore series"));
  expect(restore.mock.calls[0][2]).toMatchObject({ mode: "auto", depth: "deep", preview: true });
  await act(async () => clickButton("Cancel scan"));
  expect(restore.mock.calls[0][3]?.aborted).toBe(true);
  await act(async () => finishPreview({ ...counts, pending: 12 }));
  expect(restore).toHaveBeenCalledTimes(1);
  expect(confirm).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Canceled the interlace scan.");
});

it.each([
  ["force", /Restore 66 files/, "Deinterlacing can soften video"],
  ["upscale", /Upscale 66 files/, "without deinterlacing"],
] as const)("previews %s with no scan and confirms the eligible files and codec", async (mode, prompt, hint) => {
  const restore = vi.spyOn(api, "restoreSeries").mockResolvedValue({ ...counts, progressive: 0, inconclusive: 0, failed: 0 });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await act(async () => changeSelect("Restoration mode", mode));
  await act(async () => changeSelect("Restoration preset", "06"));
  expect(host.textContent).toContain(hint);
  if (mode === "upscale") expect(host.textContent).not.toContain("BWDIF");
  expect(host.textContent).not.toContain("Deep scan");
  await act(async () => clickButton("Restore series"));
  expect(restore).toHaveBeenCalledTimes(1);
  expect(restore.mock.calls[0][2]).toEqual({ preset: "06", mode, depth: "quick", preview: true });
  expect(confirm.mock.calls[0][0]).toMatch(prompt);
  expect(confirm.mock.calls[0][0]).toContain("AV1");
  expect(confirm.mock.calls[0][0]).toContain("Review");
  if (mode === "force") expect(confirm.mock.calls[0][0]).toContain(hint);
});
