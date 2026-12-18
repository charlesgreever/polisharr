import { describe, expect, it } from "vitest";
import {
  FINISHED_HEADING,
  partitionQueueJobs,
  planLabel,
  queueFinishedWhen,
  queueNodeLine,
  queueToolbar,
  queueWaitingStatus,
  queueVisibleHeadings,
  WAITING_HEADING,
  WORKING_NOW_HEADING,
} from "./Queue";
import type { JobRow } from "../api";

function job(id: string, status: JobRow["status"]): JobRow {
  return {
    id,
    displayTitle: id,
    status,
    phase: status === "running" ? "transcoding" : status === "queued" || status === "held" ? "queued" : "idle",
    progress: status === "running" ? 0.4 : 0,
    error: null,
    warning: null,
    promoteError: null,
  };
}

describe("Queue sections", () => {
  it("puts running jobs in Working now, held in waiting, and succeeded in finished", () => {
    const groups = partitionQueueJobs([
      job("done", "succeeded"),
      job("run", "running"),
      job("hold", "held"),
      job("pause", "paused"),
      job("fail", "failed"),
    ]);
    expect(groups.working.map((row) => row.id)).toEqual(["run"]);
    expect(groups.waiting.map((row) => row.id)).toEqual(["hold", "pause"]);
    expect(groups.finished.map((row) => row.id)).toEqual(["done", "fail"]);
  });

  it("still offers Clear finished when finished jobs are not on the loaded page", () => {
    expect(queueToolbar({ activeCount: 2, finishedCount: 55 })).toEqual({ cancelAll: true, clearFinished: true });
    expect(queueToolbar({ activeCount: 0, finishedCount: 0 })).toEqual({ cancelAll: false, clearFinished: false });
  });

  it("keeps finished jobs in the order the page sent them and names the completion time", () => {
    const groups = partitionQueueJobs([
      job("run", "running"),
      { ...job("new", "succeeded"), finishedAt: 2 },
      { ...job("old", "succeeded"), finishedAt: 1 },
    ]);
    expect(groups.finished.map((row) => row.id)).toEqual(["new", "old"]);
    const at = Date.UTC(2026, 8, 16, 17, 22, 0);
    expect(queueFinishedWhen(at)).toBe(new Date(at).toLocaleString());
    expect(queueFinishedWhen(null)).toBe("");
  });

  it("names Working now when a running job is present and does not call the queue idle", () => {
    expect(queueVisibleHeadings([job("run", "running"), job("done", "succeeded")])).toEqual([
      WORKING_NOW_HEADING,
      FINISHED_HEADING,
    ]);
    expect(queueVisibleHeadings([job("wait", "queued")])).toEqual([WAITING_HEADING]);
    expect(queueVisibleHeadings([])).toEqual([]);
  });

  it("names the encode node without calling it Encode target", () => {
    expect(queueNodeLine({ status: "running", assignedNodeName: "5090" })).toBe("On 5090");
    expect(queueNodeLine({ status: "queued", assignedNodeName: "5090", waitingForNode: true })).toBe("Waiting for 5090");
    expect(queueNodeLine({
      status: "queued",
      assignedNodeName: "5090",
      waitingForNode: true,
      waitingReason: "busy",
    })).toBe("Waiting for 5090 (busy)");
    expect(queueNodeLine({ status: "queued" })).toBe("Any open node");
    expect(queueNodeLine({ status: "queued", assignedNodeId: "5090" })).toBeNull();
    expect(queueWaitingStatus({ status: "queued", assignedNodeId: "5090" })).toBe("queued");
    expect(queueWaitingStatus({
      status: "queued",
      assignedNodeName: "5090",
      waitingForNode: true,
      waitingReason: "busy",
    })).toBe("Waiting for 5090 (busy)");
    expect(queueWaitingStatus({
      status: "queued",
      assignedNodeId: "5090",
      assignedNodeName: "5090",
      playbackHold: { sentence: "Waiting for Jellyfin playback to finish", detail: "Living Room" },
    })).toBe("Waiting for Jellyfin playback to finish");
    expect(queueWaitingStatus({
      status: "queued",
      assignedNodeId: "5090",
      playbackHold: { sentence: "Waiting for Jellyfin playback status." },
    })).toBe("Waiting for Jellyfin playback status.");
    expect(queueNodeLine({
      status: "queued",
      assignedNodeName: "5090",
      playbackHold: { sentence: "Waiting for Jellyfin playback to finish", detail: "Living Room" },
    })).toBe("Living Room");
  });
});

describe("Queue details", () => {
  it("shows a paused job or schedule hold before a temporary node delay", () => {
    const busy = { waitingForNode: true, waitingReason: "busy" as const, assignedNodeName: "Media server" };
    expect(queueWaitingStatus({ ...busy, status: "paused" })).toBe("Paused");
    expect(queueWaitingStatus({ ...busy, status: "held" })).toBe("Waiting for off-peak hours");
    expect(queueWaitingStatus({ ...busy, status: "queued", waitingReason: "offline" })).toBe("Media server is offline");
  });

  it("names the target and uses the write mode in effect when processing started", () => {
    expect(planLabel({
      ...job("job", "running"), writeMode: "sidecar", dispatchedWriteMode: "direct",
      plan: { video: { kind: "size", targetBytes: 2 * 1024 ** 3, codec: "av1" } },
    })).toBe("AV1 · 2.00 GB target · Direct write");
    expect(planLabel({ ...job("follow", "held"), writeMode: "sidecar", pendingWriteMode: "direct" }))
      .toBe("Direct write");
    expect(planLabel({ ...job("copy", "queued"), writeMode: "sidecar", plan: { video: { kind: "copy" } } }))
      .toBe("Copy video · Review copy");
  });
});
