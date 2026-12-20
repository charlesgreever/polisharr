import { describe, expect, it } from "vitest";
import { planLabel, queueFinishedWhen, queueNodeLine, queueWaitingStatus } from "./Queue";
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
  it("names the completion time when available", () => {
    const at = Date.UTC(2026, 8, 16, 17, 22, 0);
    expect(queueFinishedWhen(at)).toBe(new Date(at).toLocaleString());
    expect(queueFinishedWhen(null)).toBe("");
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
    expect(queueWaitingStatus({ status: "queued", waitingReason: "av1" })).toBe("Waiting for an AV1 encoder");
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
