// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type ExecutablePlan, type LibraryRow } from "../api";
import { TitlePage } from "./Title";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot>;
const GB = 1024 ** 3;

function suggested(): ExecutablePlan {
  return {
    origin: "bulk",
    container: "mkv",
    category: "movie1080p",
    warning: null,
    reasons: ["Audio changes"],
    writeMode: "sidecar",
    estimatedOutputBytes: 4 * GB,
    video: { kind: "size", codec: "hevc", bitDepth: 8, downscale1080p: false, targetBytes: 4 * GB, mustEncode: false },
    audio: [
      { op: "keep", index: 1 },
      { op: "add_downmix", index: 1, channels: 2 },
      { op: "remove", index: 2 },
    ],
    subtitles: [
      { op: "keep", index: 3 },
      { op: "remove", index: 4 },
    ],
  };
}

function movie(patch: Partial<LibraryRow> = {}): LibraryRow {
  return {
    id: "film",
    instanceId: "radarr",
    displayTitle: "The River",
    instanceName: "Movies",
    type: "movie",
    showTitle: null,
    path: "/media/film.mp4",
    sizeBytes: 6 * GB,
    quality: "HD",
    sizeExempt: false,
    inspected: true,
    hasPoster: false,
    error: null,
    reasons: [],
    report: {
      listingState: "complete",
      sourceMethod: "ffprobe",
      videoCodec: "h264",
      width: 1920,
      height: 1080,
      bitDepth: 8,
      hdr: "none",
      sizeBytes: 6 * GB,
      durationSec: 3600,
      audio: [
        { index: 1, language: "eng", codec: "truehd", channels: 8, title: "Atmos" },
        { index: 2, language: "spa", codec: "aac", channels: 2, title: "Spanish dub" },
      ],
      subtitles: [
        { index: 3, language: "eng", codec: "mov_text", forced: true, title: "" },
        { index: 4, language: "und", codec: "subrip", title: "" },
      ],
    },
    suggestion: { id: "s1", actions: ["transcode"], reasons: ["Size limit"] },
    suggestedPlan: suggested(),
    ...patch,
  };
}

async function render(item: LibraryRow, query = "") {
  vi.useFakeTimers();
  vi.spyOn(api, "title").mockResolvedValue({
    item,
    hardware: { backend: "cuda", av1: true, cuda: true, vaapi: false, reason: null },
    settings: { writeMode: "sidecar", movieVideoTarget: "hevc", tvVideoTarget: "av1" },
  });
  vi.spyOn(api, "nodes").mockResolvedValue({ nodes: [], thisNodeId: "local", defaultEncodeNodeId: "local" });
  vi.spyOn(api, "titleLinks").mockResolvedValue({ links: item.links ?? [] });
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const path = item.type === "movie" ? "/movies" : "/series/episodes";
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [path + "/" + item.id + query] },
        createElement(Routes, null, createElement(Route, { path: path + "/:id", element: createElement(TitlePage) })),
      ),
    );
  });
  return host;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function button(label: string) {
  const control = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(label));
  if (!control) throw new Error("Missing button " + label);
  return control;
}

async function click(label: string) {
  await act(async () => {
    button(label).click();
  });
}

async function changeAudio(option: string) {
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="Audio track 1"]')!;
  select.value = [...select.options].find((o) => o.text === option)!.value;
  await act(async () => {
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
}

describe("File plans", () => {
  it("shows the conditional encode, source tracks, conversions and destination, then queues the suggested work once", async () => {
    const queue = vi.spyOn(api, "queue").mockResolvedValue({ ok: true });
    const host = await render(movie());
    for (const text of [
      "HEVC if needed",
      "4.00 GB",
      "Atmos",
      "Spanish dub",
      "Add AAC stereo",
      "Keep original",
      "Convert to SRT",
      "1 added · 1 removed",
      "Keep in Review",
    ]) {
      expect(host.textContent).toContain(text);
    }
    await click("Queue this plan");
    expect(queue).toHaveBeenCalledWith({ suggestionId: "s1", assignedNodeId: undefined });
    expect(host.textContent).not.toContain("Queue this plan");
    expect(host.querySelector('a[href="/queue"]')).toBeTruthy();
  });

  it("blocks stale custom previews, keeps surround for AAC and reports invalid changes without queueing", async () => {
    const plan: ExecutablePlan = {
      ...suggested(),
      origin: "custom",
      video: { kind: "copy" },
      audio: [
        { op: "replace_aac", index: 1 },
        { op: "keep", index: 2 },
      ],
    };
    const preview = vi
      .spyOn(api, "previewPlan")
      .mockResolvedValueOnce({ ok: true, plan })
      .mockResolvedValueOnce({ ok: false, errors: [{ field: "audio", message: "Keep a usable audio track." }] });
    const queue = vi.spyOn(api, "queueCustom").mockResolvedValue({ ok: true, id: "j", plan });
    const host = await render(movie({ type: "episode", sharedFileLabel: "Same file as E03", suggestedPlan: null }));
    expect(host.textContent).toContain("Same file as E03");
    await changeAudio("Replace with AAC 7.1");
    await settle();
    expect(preview.mock.calls[0][1].audio?.[0]).toEqual({ index: 1, action: "replace_aac" });
    expect(button("Queue this plan").disabled).toBe(false);
    await changeAudio("Remove");
    expect(button("Queue this plan").disabled).toBe(true);
    expect(host.querySelector('table[aria-label="File comparison"]')).toBeNull();
    await settle();
    expect(host.textContent).toContain("Keep a usable audio track.");
    expect(button("Queue this plan").disabled).toBe(true);
    expect(queue).not.toHaveBeenCalled();
  });

  it("turns a conditional suggestion into an editable target and explains the fixed encode", async () => {
    const preview = vi.spyOn(api, "previewPlan").mockResolvedValue({ ok: true, plan: suggested() });
    const host = await render(movie());
    await click("Edit suggestion");
    await settle();
    const draft = preview.mock.calls[0][1];
    expect(draft.video).toMatchObject({ mode: "size", targetBytes: 4 * GB, codec: "hevc" });
    expect(draft.audio).toEqual([
      { index: 1, action: "add_downmix", channels: 2 },
      { index: 2, action: "remove" },
    ]);
    expect(draft.subtitles).toEqual([
      { index: 3, action: "keep" },
      { index: 4, action: "remove" },
    ]);
    expect(host.textContent).toContain("always re-encodes");
  });

  it("shows a pending tag beside the original track when adding stereo", async () => {
    const item = movie();
    const plan = suggested();
    plan.audio[0] = { op: "keep", index: 1, language: "eng" };
    item.report!.audio[0].languagePending = true;
    const host = await render({ ...item, suggestedPlan: plan });
    expect(host.textContent).toContain("Keep original · Tag as English");
  });

  it("blocks incompatible re-encoding while retaining the audio editor for Dolby Vision Profile 5", async () => {
    const item = movie({ suggestion: null, suggestedPlan: null });
    item.report!.doviProfile = 5;
    const host = await render(item);
    expect(host.textContent).toContain("Dolby Vision Profile 5");
    expect(host.textContent).not.toContain("Target quality");
    expect(host.querySelector('select[aria-label="Audio track 1"]')).toBeTruthy();
  });

  it("prefills a playback repair and queues the checked draft with its diagnostic", async () => {
    vi.spyOn(api, "playbackRepairDraft").mockResolvedValue({
      ok: true,
      diagnosticId: "repair",
      itemId: "film",
      href: "/movies/film",
      explanation: "Add a stereo track.",
      kind: "stereo",
      queued: false,
      draft: { audio: [{ index: 1, action: "add_downmix", channels: 2 }] },
    });
    const plan: ExecutablePlan = { ...suggested(), origin: "custom", video: { kind: "copy" } };
    const preview = vi.spyOn(api, "previewPlan").mockResolvedValue({ ok: true, plan });
    const queue = vi.spyOn(api, "queueCustom").mockResolvedValue({ ok: true, id: "job", plan });
    const host = await render(movie(), "?repair=repair");
    await settle();
    expect(host.textContent).toContain("Add a stereo track.");
    const draft = preview.mock.calls[0][1];
    expect(draft.audio?.[0]).toEqual({ index: 1, action: "add_downmix", channels: 2 });
    await click("Queue this plan");
    expect(queue).toHaveBeenCalledWith("film", draft, false, undefined, "repair");
  });

  it("keeps review work read-only and links to the pending copy", async () => {
    const host = await render(movie({ existingWork: { destination: "review", plan: suggested() } }));
    expect(host.querySelector('a[href="/review"]')).toBeTruthy();
    expect(host.textContent).not.toContain("Queue this plan");
    expect(host.textContent).not.toContain("Replace this file");
  });

  it("keeps file details available when node lookup fails and explains the fallback", async () => {
    vi.spyOn(api, "nodes").mockRejectedValueOnce(new Error("Node list unavailable."));
    const host = await render(movie());
    expect(host.textContent).toContain("The River");
    expect(host.textContent).toContain("Polisharr will use the default node selection.");
  });

  it("shows why an unreadable file cannot be queued", async () => {
    const host = await render(movie({ error: "Cannot read the source.", mediaState: "unreadable" }));
    expect(host.textContent).toContain("Cannot read the source.");
    expect(host.textContent).not.toContain("Queue this plan");
  });
});
