// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type SuggestionRow } from "../api";
import { SuggestionsPage } from "./Suggestions.tsx";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function suggestionRow(id: string, title: string): SuggestionRow {
  return {
    id,
    itemId: id,
    fileItemId: id,
    actions: ["transcode"],
    href: `/movies/${id}`,
    hasPoster: false,
    destination: null,
    writeMode: "sidecar",
    stripAudio: [],
    stripSubs: [],
    displayTitle: title,
    reasons: ["Over the size cap."],
    warning: null,
    estimatedSavingsBytes: 1_000,
    now: { tracksAvailable: true, codec: "h264", quality: "HD", sizeBytes: 1_000, sizePerHourGb: 2, tracks: [] },
    after: { codec: "hevc", quality: "HD", sizeBytes: 500, sizePerHourGb: 1, tracks: [] },
  };
}

const queueFiltered = vi.fn(async () => ({ queued: 10, skipped: 0 }));
const queueSelected = vi.fn(async () => ({ queued: 1, skipped: 0 }));

let root: ReturnType<typeof createRoot>;
afterEach(async () => {
  await act(async () => root?.unmount());
  vi.restoreAllMocks();
  document.body.replaceChildren();
  queueFiltered.mockClear();
  queueSelected.mockClear();
});

async function renderPage(rows?: SuggestionRow[]): Promise<HTMLElement> {
  api.nodes = async () => ({ nodes: [], defaultEncodeNodeId: "", thisNodeId: "local" });
  api.suggestions = async () => ({
    items: rows ?? [suggestionRow("a", "Alpha"), suggestionRow("b", "Bravo"), suggestionRow("c", "Charlie")],
    nextOffset: null,
    total: rows?.length ?? 12,
  });
  api.queueFiltered = queueFiltered;
  api.queueSelected = queueSelected;
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(MemoryRouter, null, createElement(SuggestionsPage)));
  });
  return host;
}

function button(host: HTMLElement, label: string): HTMLButtonElement {
  const match = [...host.querySelectorAll("button")].find((item) => item.textContent === label);
  if (!match) throw new Error(`Missing button ${label}`);
  return match as HTMLButtonElement;
}

describe("Suggestions batch queue", () => {
  it("keeps the current rows locked while typing and queues only the settled query", async () => {
    const host = await renderPage();
    const search = vi.spyOn(api, "suggestions");
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search suggestions"]')!;
    for (const text of ["b", "br", "bravo"]) {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(input.value).toBe(text);
      expect(button(host, "Queue next 10").disabled).toBe(true);
    }
    expect(search).not.toHaveBeenCalled();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 260)); });
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0][0]).toBe("bravo");
    await act(async () => button(host, "Queue next 10").click());
    expect(queueFiltered).toHaveBeenCalledWith("bravo", {}, undefined, { sort: "title", limit: 10 });
  });

  it("queues the next 10 in the current sort", async () => {
    const host = await renderPage();
    await act(async () => {
      button(host, "Queue next 10").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(queueFiltered).toHaveBeenCalledTimes(1);
    expect(queueFiltered).toHaveBeenCalledWith("", {}, undefined, { sort: "title", limit: 10 });
    expect(queueSelected).not.toHaveBeenCalled();
  });

  it("asks before queueing every suggestion in the current list", async () => {
    const host = await renderPage();
    await act(async () => {
      button(host, "Queue all (12)").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(host.textContent).toContain("Queue all 12 suggestions?");
    expect(queueFiltered).not.toHaveBeenCalled();
    await act(async () => {
      button(host, "Queue all").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(queueFiltered).toHaveBeenCalledTimes(1);
    expect(queueFiltered).toHaveBeenCalledWith("", {}, undefined, { sort: "title" });
  });

  it("shift-click checks a range and queues those rows in one request", async () => {
    const host = await renderPage();
    const boxes = [...host.querySelectorAll("tbody input[type=checkbox]")] as HTMLInputElement[];
    expect(boxes).toHaveLength(3);
    await act(async () => {
      boxes[0]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      boxes[2]?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    });
    await act(async () => {
      button(host, "Queue selected (3)").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(queueSelected).toHaveBeenCalledTimes(1);
    expect(queueSelected).toHaveBeenCalledWith(["a", "b", "c"], undefined);
    expect(queueFiltered).not.toHaveBeenCalled();
  });
});

describe("Suggestion plans", () => {
  it("compares planned tracks and marks a conditional encode as an estimate", async () => {
    const row = suggestionRow("a", "Alpha");
    const gb = 1024 ** 3;
    const host = await renderPage([{
      ...row, actions: ["transcode", "remux", "add_stereo", "tracks"], mustEncode: false,
      stripSubs: [2], stripAudio: [1], stereoSource: 1, warning: "HDR metadata may change.",
      now: { ...row.now, sizeBytes: 8 * gb, container: "MP4", tracks: ["Audio: eng ac3 5.1", "Subtitle: fra pgs", "Subtitle: fra pgs"] },
      after: { ...row.after, sizeBytes: 5 * gb, tracks: ["Audio: AAC 2.0 (replaced)", "Subtitle: fra pgs"] },
    }]);
    expect(host.textContent).toContain("Encode H.264 → HEVC if needed");
    expect(host.textContent).toContain("Replace surround with stereo");
    expect(host.textContent).toContain("Remove 1 subtitle track");
    expect(host.textContent).toContain("3.00 GB smaller");
    expect(host.textContent).toContain("HDR metadata may change.");
    await act(async () => button(host, "Plan details").click());
    const details = host.querySelector("tbody table");
    expect(details?.textContent).toContain("Original");
    expect(details?.textContent).toContain("Planned");
    expect(details?.textContent).toContain("≈ 5.00 GB");
    expect(details?.textContent).toContain("− English · AC3 5.1");
    expect(details?.textContent?.match(/− French · PGS/g)).toHaveLength(1);
    expect(details?.textContent).toContain("+ AAC 2.0 (replaced)");
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/movies/a");
  });

  it("excludes searches and active jobs, counts shared files once and warns about direct write", async () => {
    const row = { ...suggestionRow("a", "Alpha"), writeMode: "direct" as const, estimatedSavingsBytes: 1024 ** 3 };
    const host = await renderPage([row, { ...row, id: "b", displayTitle: "Bravo" },
      { ...row, id: "c", destination: "queue" }, { ...row, id: "d", destination: "review" },
      { ...row, id: "e", actions: ["search_release"], destination: "search" },
    ]);
    expect(host.textContent).toContain("Find another release");
    expect(host.querySelector("a[href='/review']")?.textContent).toContain("In Review");
    expect(host.querySelector("a[href='/queue']")?.textContent).toContain("In queue");
    await act(async () => host.querySelector<HTMLInputElement>("[aria-label='Select loaded suggestions']")?.click());
    expect(host.textContent).toContain("Queue selected (2)");
    expect(host.textContent).toContain("1 distinct file");
    expect(host.textContent).toContain("Est. savings of 1.00 GB");
    await act(async () => button(host, "Queue all (5)").click());
    expect(host.querySelector("[role=dialog]")?.textContent).toContain("replaces originals automatically");
    await act(async () => button(host, "Cancel").click());
    expect(queueFiltered).not.toHaveBeenCalled();
  });

  it("keeps a failed suggestion actionable without claiming savings for a track edit", async () => {
    const row = suggestionRow("a", "Alpha");
    const host = await renderPage([{
      ...row, actions: ["tracks"], estimatedSavingsBytes: null,
      after: { ...row.after, codec: "h264", sizeBytes: null, sizePerHourGb: null },
    }]);
    vi.spyOn(api, "queue").mockRejectedValue(new Error("The title is busy."));
    expect(host.textContent).toContain("Copy H.264 video");
    expect(host.textContent).toContain("No size estimate");
    await act(async () => button(host, "Queue").click());
    expect(host.querySelector("tbody [role=alert]")?.textContent).toBe("The title is busy.");
    expect(button(host, "Queue").disabled).toBe(false);
  });
});
