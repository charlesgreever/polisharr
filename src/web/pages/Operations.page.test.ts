// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type JobRow } from "../api";
import { ErrorsPage, fileGuidance } from "./Errors";
import { PlaybackPage } from "./Playback";
import { QueuePage } from "./Queue";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot>;

afterEach(async () => {
  await act(async () => root?.unmount());
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

async function renderPage(component: ComponentType, path: string) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(MemoryRouter, { initialEntries: [path] }, createElement(component)));
  });
  return host;
}

async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((item) =>
    item.getAttribute("aria-label") === label || item.textContent?.trim().startsWith(label),
  );
  if (!button) throw new Error(`Missing button ${label}`);
  await act(async () => { button.click(); });
}

function job(id: string, status: JobRow["status"]): JobRow {
  return {
    id, displayTitle: id, status, phase: "idle", progress: 0,
    error: null, warning: null, promoteError: null,
  };
}

describe("Queue views", () => {
  it("lets a paused job move off a missing worker even with only one computer left", async () => {
    const counts = { active: 0, queued: 1, paused: 1, held: 0, finished: 0, failed: 0 };
    const local = {
      id: "local", name: "Media server", role: "master" as const, roleLabel: "Master", thisNode: true,
      online: true, enabled: true, lastSeen: 1, concurrency: 1, currentJobId: null, version: "1",
      hardware: { backend: "cuda" as const, cuda: true, vaapi: false, av1: false, reason: null }, hardwareLabel: "CUDA",
    };
    vi.spyOn(api, "nodes").mockResolvedValue({ nodes: [local], defaultEncodeNodeId: local.id, thisNodeId: local.id });
    let moved = false;
    vi.spyOn(api, "jobs").mockImplementation(async () => ({
      items: [{
        ...job("Film", "paused"),
        assignedNodeId: moved ? local.id : "removed",
        assignedNodeName: moved ? local.name : null,
        waitingReason: moved ? null : "missing",
      }],
      nextOffset: null, total: 1, queue: { view: "queued", counts },
    }));
    vi.spyOn(api, "moveJobToOpenNode").mockImplementation(async (id) => {
      moved = id === "Film";
      return { ok: true, nodeId: local.id, nodeName: local.name };
    });
    const host = await renderPage(QueuePage, "/queue");
    expect(host.textContent).toContain("The assigned node is missing");
    await click("Move to an open node");
    expect(host.textContent).not.toContain("The assigned node is missing");
    expect(host.textContent).toContain("Resume");
  });

  it("shows one group, reorders only waiting jobs and keeps failed results separate from clearing all results", async () => {
    const counts = { active: 1, queued: 2, paused: 1, held: 1, finished: 82, failed: 1 };
    const groups = {
      active: [job("Now encoding", "running")],
      queued: [job("Night job", "held"), job("Paused movie", "paused")],
      finished: [job("Completed movie", "succeeded")],
      failed: [job("Failed movie", "failed")],
    };
    vi.spyOn(api, "nodes").mockResolvedValue({ nodes: [], defaultEncodeNodeId: "", thisNodeId: "local" });
    vi.spyOn(api, "jobs").mockImplementation(async (_offset, _limit, requested) => {
      const view = !requested || requested === "auto" ? "active" : requested;
      return { items: groups[view], nextOffset: null, total: counts[view], queue: { view, counts } };
    });
    const reorder = vi.spyOn(api, "reorderJobs").mockResolvedValue({});
    const host = await renderPage(QueuePage, "/queue");
    expect(host.textContent).toContain("Now encoding");
    expect(host.textContent).not.toContain("Paused movie");
    expect(host.textContent).toContain("82");
    expect(host.textContent).not.toContain("Clear finished");
    await click("Queued");
    expect(host.textContent).not.toContain("Now encoding");
    expect(host.textContent).toContain("Resume");
    expect(host.textContent).toContain("Run now");
    await click("Move Paused movie up");
    expect(reorder).toHaveBeenCalledWith(["Paused movie", "Night job"]);
    await click("Finished");
    expect(host.textContent).toContain("Completed movie");
    expect(host.textContent).toContain("Clear finished");
    expect(host.textContent).not.toContain("Cancel all");
    await click("Failed (1)");
    expect(host.textContent).toContain("Failed movie");
    expect(host.textContent).not.toContain("Completed movie");
    expect(host.textContent).not.toContain("Clear finished");
  });

  it("keeps the operator on the chosen queue as a waiting job starts", async () => {
    vi.useFakeTimers();
    vi.spyOn(api, "nodes").mockResolvedValue({ nodes: [], defaultEncodeNodeId: "", thisNodeId: "local" });
    let running = false;
    vi.spyOn(api, "jobs").mockImplementation(async (_offset, _limit, requested) => {
      const counts = { active: Number(running), queued: Number(!running), paused: 0, held: 0, finished: 2, failed: 0 };
      const view = running && requested !== "queued" ? "active" : "queued";
      const items = running ? view === "active" ? [job("Movie", "running")] : [] : [job("Movie", "queued")];
      return { items, nextOffset: null, total: items.length, queue: { view, counts } };
    });
    const host = await renderPage(QueuePage, "/queue");
    expect(host.textContent).toContain("Waiting to Start");
    running = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(host.textContent).toContain("No jobs are waiting");
    expect(host.querySelector('[aria-pressed="true"]')?.textContent).toContain("Queued");
    await click("Active");
    expect(host.textContent).toContain("Working Now");
  });
});

describe("File checks", () => {
  it("shows the path and the new reason on failure, then removes a file that passes", async () => {
    let reason = "Permission denied";
    const row = { itemId: "one", fileName: "film.mkv", path: "/library/film.mkv", displayTitle: "Film", href: "/movies/one" };
    vi.spyOn(api, "errors").mockImplementation(async () => ({
      items: reason ? [{ ...row, reason }] : [], total: reason ? 1 : 0, nextOffset: null,
    }));
    vi.spyOn(api, "recheckFile").mockImplementationOnce(async () => {
      reason = "Invalid data found";
      throw new Error(reason);
    }).mockImplementationOnce(async () => {
      reason = "";
      return { ok: true };
    });
    const host = await renderPage(ErrorsPage, "/errors");
    expect(host.textContent).toContain("/library/film.mkv");
    expect(host.querySelector("h2 a")?.getAttribute("href")).toBe("/movies/one");
    expect(host.textContent).toContain("parent folder");
    await click("Recheck file");
    expect(host.textContent).toContain("Invalid data found");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("still fails");
    await click("Recheck file");
    expect(host.textContent).toContain("film.mkv passed inspection");
    expect(host.textContent).toContain("No file errors");
  });

  it("distinguishes a missing file from a short copy or an unexplained probe failure", () => {
    expect(fileGuidance("No such file or directory").step).toContain("refresh the library");
    expect(fileGuidance("The source file ends at 39 minutes.").step).toContain("last few minutes");
    expect(fileGuidance("spawn ffprobe ENOENT").issue).toBe("Inspection tool missing");
    expect(fileGuidance("ffprobe reported “Invalid data found when processing input”").issue).toBe("Format problem");
    expect(fileGuidance("ffprobe failed.").issue).toBe("Inspection failed");
  });
});

describe("Playback activity", () => {
  it("shows a playback access failure even when only playback protection is on", async () => {
    vi.spyOn(api, "playbackSettings").mockResolvedValue({
      historyDays: 30, historyMaxOccurrences: 100, connections: [{
        connectionId: "jf", name: "Home", url: "", observePlayback: false, retainHistory: false,
        protectNodes: true, protectedNodeIds: ["node"], protectReplacement: false, coveredArrInstanceIds: [],
        health: { status: "unavailable", stale: true, lastSuccessAt: null, lastError: "Jellyfin rejected this token." },
      }],
    });
    vi.spyOn(api, "playbackDiagnostics").mockResolvedValue({
      items: [], total: 0, nextOffset: null, connections: [], windowDays: 7, windowStartAt: 0,
    });
    const host = await renderPage(PlaybackPage, "/playback");
    expect(host.textContent).toContain("Jellyfin rejected this token.");
    expect(host.textContent).toContain("Test playback access");
    expect(host.textContent).not.toContain("Jellyfin is idle");
    expect(host.querySelector('a[href="/settings#playback"]')).toBeTruthy();
  });

  it("reports a stale player without claiming live playback and reveals Jellyfin evidence", async () => {
    vi.spyOn(api, "playbackSettings").mockResolvedValue({
      historyDays: 30, historyMaxOccurrences: 100, connections: [{
        connectionId: "jf", name: "Home", url: "", observePlayback: true, retainHistory: true,
        protectNodes: false, protectedNodeIds: [], protectReplacement: false, coveredArrInstanceIds: [],
        health: { status: "playing", stale: true, lastSuccessAt: 1, lastError: null },
      }],
    });
    vi.spyOn(api, "playbackObservations").mockResolvedValue({
      items: [{
        id: "one", itemName: "Film", deviceLabel: "TV", deviceId: "1", connectionId: "jf",
        summary: "Jellyfin converted the audio.", playMethod: "Transcode", reasonFamily: "audio",
        rawReasons: ["AudioCodecNotSupported"], selectedTracks: { audioStreamIndex: 0, subtitleStreamIndex: -1 },
        match: "unmatched", libraryItemIds: [], href: null, lastSeenAt: 0, endedAt: null, isPaused: false, stale: true,
      }],
      total: 1, nextOffset: null, connections: [], windowDays: 7, windowStartAt: 0,
    });
    const host = await renderPage(PlaybackPage, "/playback?view=observations");
    expect(host.textContent).toContain("Last check is stale");
    expect(host.textContent).not.toContain("Playing");
    expect(host.textContent).toContain("No library match");
    await click("Show details");
    expect(host.textContent).toContain("Stream 0");
    expect(host.textContent).toContain("AudioCodecNotSupported");
    expect(host.textContent).not.toContain("Open repair plan");
  });
});
