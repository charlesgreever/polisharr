import { parseRemoteJobDocument } from "./cluster.ts";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobService, type JobPlaybackGate } from "./jobs.ts";
import { PLAYBACK_ALLOWED, type PlaybackDecision } from "./playback-policy.ts";
import {
  ENCODE_AGAIN_JOB_GONE,
  KEEP_ALREADY_WAITING,
  LIBRARY_SOURCE_GONE,
  MISSING_REVISION,
  REPLACEMENT_STARTED,
  PREVIOUS_SOURCE_CHANGED,
  SOURCE_CHANGED,
  WAITING_TO_REPLACE,
} from "./review-recovery.ts";
import { readFileRevision } from "./file-revision.ts";
import { buildSuggestion } from "./suggest.ts";
import { Store } from "./store.ts";
import type { ExecutablePlan, InspectionReport, ReviewItem } from "./types.ts";

const stores: Store[] = [];
const services: JobService[] = [];

afterEach(() => {
  for (const jobs of services) jobs.stop();
  services.length = 0;
  for (const store of stores) store.close();
  stores.length = 0;
});

const blockedPlay: PlaybackDecision = {
  allowed: false,
  reason: "playing",
  connectionIds: ["jf"],
  connectionNames: ["Living Room"],
  observedAt: 1_000,
};

function compare(sourceBytes: number, sidecarBytes: number): Pick<ReviewItem, "source" | "sidecar"> {
  return {
    source: { codec: "hevc", quality: "HD", sizeBytes: sourceBytes, sizePerHourGb: 1, durationSec: 60, tracks: "1 audio / 0 subtitles" },
    sidecar: { codec: "hevc", quality: "HD", sizeBytes: sidecarBytes, sizePerHourGb: 0.5, durationSec: 60, tracks: "1 audio / 0 subtitles" },
  };
}

function reportFor(path: string, sizeBytes: number): InspectionReport {
  return {
    sourceSig: `${path}|${sizeBytes}`,
    sourceMethod: "ffprobe",
    listingState: "complete",
    durationSec: 60,
    sizeBytes,
    sizePerHourGb: 1,
    videoCodec: "h264",
    width: 1920,
    height: 1080,
    bitDepth: 8,
    hdr: "none",
    audio: [],
    subtitles: [],
    hasChapters: false,
    hasAttachments: false,
  };
}

function copyPlan(writeMode: "sidecar" | "direct" = "sidecar"): ExecutablePlan {
  return {
    origin: "custom",
    video: { kind: "copy" },
    audio: [],
    subtitles: [],
    container: "mkv",
    writeMode,
    warning: null,
    reasons: ["Copy tracks."],
    estimatedOutputBytes: 3,
    category: "movie1080p",
  };
}

function harness(opts: {
  playback?: JobPlaybackGate;
  clock?: () => number;
  fetch?: typeof fetch;
  promote?: ConstructorParameters<typeof JobService>[0]["promote"];
  localNodeId?: string;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "opt-repl-"));
  const store = new Store(join(dir, "polisharr.db"));
  stores.push(store);
  store.saveSettings({ ...store.getSettings(), reviewPath: dir, concurrency: 1 });
  store.upsertNode({
    id: "worker-1",
    name: "5090",
    role: "worker",
    lastSeen: Date.now(),
    hardware: { backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null },
    concurrency: 1,
    enabled: true,
    version: "1",
    currentJobId: null,
  });
  const instanceId = store.upsertInstance({
    kind: "radarr",
    name: "Radarr",
    url: "http://radarr",
    secret: "enc",
    enabled: true,
  });
  const itemId = `${instanceId}:movie:10`;
  const sourcePath = join(dir, "movie.mkv");
  const sidecarPath = join(dir, "sidecar.mkv");
  writeFileSync(sourcePath, "ORIGINAL!");
  store.upsertItem({
    id: itemId,
    instanceId,
    arrId: 10,
    arrSeriesId: null,
    arrEpisodeFileId: null,
    type: "movie",
    title: "Film",
    showTitle: null,
    season: null,
    episode: null,
    episodeTitle: null,
    path: sourcePath,
    sizeBytes: 9,
    quality: "HD",
    resolution: "1080",
    profile: "HD",
    tags: [],
    posterRemoteUrl: null,
    sizeExempt: false,
  });
  store.saveInspection(itemId, reportFor(sourcePath, 9));
  store.insertJob({
    id: "job-1",
    itemId,
    suggestionId: null,
    status: "succeeded",
    phase: "idle",
    progress: 1,
    error: null,
    warning: null,
    runNow: false,
    createdAt: 1,
    plan: copyPlan(),
  });
  const jobs = new JobService({
    store,
    optimizer: async (request) => {
      writeFileSync(sidecarPath, "SIDECAR!!!");
      return { sidecarPath, videoEncoded: request.plan?.video.kind !== "copy", output: { ...reportFor(sidecarPath, 10), videoCodec: "hevc", sizeBytes: 10 } };
    },
    hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
    tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
    decrypt: () => "key",
    fetch: opts.fetch ?? (async () => new Response("{}", { status: 201 })),
    reinspectChangedItem: async () => ({ ok: true as const }),
    clock: opts.clock,
    playback: opts.playback,
    promote: opts.promote,
    localNodeId: opts.localNodeId ? () => opts.localNodeId! : undefined,
  });
  services.push(jobs);
  return { dir, store, jobs, itemId, sourcePath, sidecarPath, instanceId };
}

function insertPending(ctx: ReturnType<typeof harness>, id = "rev-1"): void {
  writeFileSync(ctx.sidecarPath, "SIDECAR!!!");
  ctx.store.insertReview({
    id,
    jobId: "job-1",
    itemId: ctx.itemId,
    displayTitle: "Film",
    status: "pending",
    flagged: false,
    flagReason: null,
    sourcePath: ctx.sourcePath,
    sidecarPath: ctx.sidecarPath,
    sidecarRevision: readFileRevision(ctx.sidecarPath),
    ...compare(9, 10),
    error: null,
  });
}

describe("deferred replacement", () => {
  it("refuses a finished file changed between validation and Keep", async () => {
    const ctx = harness();
    const queued = ctx.jobs.enqueueCustom(ctx.itemId, copyPlan(), { assignedNodeId: "worker-1" });
    if (!("id" in queued)) throw new Error(queued.error);
    const [claim] = ctx.jobs.claimForNode("worker-1", 1);
    writeFileSync(claim.outputPath, "SIDECAR!!!");
    const done = await ctx.jobs.completeRemote(queued.id, claim.leaseToken, claim.outputPath, {
      ...reportFor(claim.outputPath, 10),
      stageMs: { encode: 110, mux: -1, replace: 900 },
    });
    expect(done).toEqual({ ok: true });
    const review = ctx.store.listReviews()[0]!;
    expect(review.stageMs).toEqual({ encode: 110 });
    writeFileSync(claim.outputPath, "cut");
    expect(await ctx.jobs.keep(review.id)).toMatchObject({ status: 409 });
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
  });

  it("records Keep during playback, preserves both files, and cancels wait without a move", async () => {
    const ctx = harness({
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: () => blockedPlay,
      },
    });
    insertPending(ctx);
    const keep = await ctx.jobs.keep("rev-1");
    expect(keep).toEqual({ accepted: true, disposition: "waiting" });
    expect(ctx.store.getReview("rev-1")).toMatchObject({
      status: "waiting",
      intentOrigin: "keep",
      cancellable: true,
      waitReason: "Waiting for Jellyfin playback to finish",
    });
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
    expect(readFileSync(ctx.sidecarPath, "utf8")).toBe("SIDECAR!!!");
    expect(ctx.store.historyPage(0, 10).items.filter((row) => row.outcome === "kept")).toHaveLength(0);
    expect(await ctx.jobs.keep("rev-1")).toMatchObject({ error: KEEP_ALREADY_WAITING, status: 409 });
    expect(await ctx.jobs.cancelKeep("rev-1")).toEqual({ accepted: true });
    expect(ctx.store.getReview("rev-1")).toMatchObject({ status: "pending", intentOrigin: null });
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
    expect(existsSync(ctx.sidecarPath)).toBe(true);
  });

  it("returns 409 when Cancel wait runs after mutation starts", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ctx = harness({
      promote: async (input) => {
        await held;
        writeFileSync(input.item.path, "SIDECAR!!!");
        return { replaced: true, destPath: input.item.path, savedBytes: 1, warning: null, error: null };
      },
    });
    insertPending(ctx);
    const keep = await ctx.jobs.keep("rev-1");
    expect(keep).toMatchObject({ accepted: true, disposition: "started" });
    await vi.waitFor(() => expect(ctx.store.getReview("rev-1")?.mutationStarted).toBe(true));
    expect(await ctx.jobs.cancelKeep("rev-1")).toMatchObject({ error: REPLACEMENT_STARTED, status: 409 });
    release();
    await vi.waitFor(() => expect(ctx.store.getReview("rev-1")).toBeUndefined());
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("SIDECAR!!!");
  });

  it("turns a blocked local or remote direct write into a waiting Review without savings", async () => {
    const refreshed: number[] = [];
    const ctx = harness({
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: () => blockedPlay,
        refreshReplacementPreflight: () => {
          refreshed.push(1);
        },
      },
    });
    const queued = ctx.jobs.enqueueCustom(ctx.itemId, copyPlan("direct"), { assignedNodeId: "worker-1" });
    expect("id" in queued).toBe(true);
    if (!("id" in queued)) return;
    const claimed = ctx.jobs.claimForNode("worker-1", 1);
    ctx.sidecarPath = claimed[0]!.outputPath;
    writeFileSync(ctx.sidecarPath, "SIDECAR!!!");
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.plan).toMatchObject({ writeMode: "direct" });
    ctx.store.saveSettings({ ...ctx.store.getSettings(), writeMode: "sidecar" });
    const playerCalls: string[] = [];
    const jobs = new JobService({
      store: ctx.store,
      optimizer: async () => {
        throw new Error("master must not encode");
      },
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "key",
      fetch: (async (url) => {
        playerCalls.push(String(url));
        return new Response("{}", { status: 201 });
      }) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true as const }),
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: () => blockedPlay,
      },
    });
    services.push(jobs);
    const done = await jobs.completeRemote(queued.id, claimed[0]!.leaseToken, ctx.sidecarPath, {
      ...reportFor(ctx.sidecarPath, 10),
      videoCodec: "hevc",
      sizeBytes: 10,
    });
    expect(done).toEqual({ ok: true });
    expect(ctx.store.getJob(queued.id)?.status).toBe("succeeded");
    expect(ctx.store.jobLease(queued.id)?.token).toBeNull();
    const review = ctx.store.listReviews()[0];
    expect(review).toMatchObject({ status: "waiting", intentOrigin: "direct" });
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
    expect(existsSync(ctx.sidecarPath)).toBe(true);
    expect(ctx.store.historyPage(0, 10).items.filter((row) => row.outcome === "kept")).toHaveLength(0);
    expect(playerCalls).toEqual([]);
    const again = await jobs.completeRemote(queued.id, claimed[0]!.leaseToken, ctx.sidecarPath, {
      ...reportFor(ctx.sidecarPath, 10),
      sizeBytes: 10,
    });
    expect(again).toEqual({ ok: true });
    expect(ctx.store.listReviews()).toHaveLength(1);
  });

  it("does not create an automatic intent when the pre-encode revision is missing", async () => {
    const ctx = harness({
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: () => blockedPlay,
      },
    });
    const queued = ctx.jobs.enqueueCustom(ctx.itemId, copyPlan("direct"), { assignedNodeId: "worker-1" });
    expect("id" in queued).toBe(true);
    if (!("id" in queued)) return;
    const claimed = ctx.jobs.claimForNode("worker-1", 1);
    ctx.sidecarPath = claimed[0]!.outputPath;
    writeFileSync(ctx.sidecarPath, "SIDECAR!!!");
    ctx.store.updateJob(queued.id, { sourceRevision: null });
    await ctx.jobs.completeRemote(queued.id, claimed[0]!.leaseToken, ctx.sidecarPath, {
      ...reportFor(ctx.sidecarPath, 10),
      sizeBytes: 10,
    });
    expect(ctx.store.listReviews()[0]).toMatchObject({ status: "pending", error: MISSING_REVISION, intentOrigin: null });
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
  });

  it("cancels a waiting intent when the original changes and leaves both copies", async () => {
    const ctx = harness({
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: () => blockedPlay,
      },
    });
    insertPending(ctx);
    await ctx.jobs.keep("rev-1");
    expect(ctx.store.getReview("rev-1")?.status).toBe("waiting");
    writeFileSync(ctx.sourcePath, "ARR-UPGRADE-BYTES");
    const allowed: JobPlaybackGate = {
      nodeAdmission: () => PLAYBACK_ALLOWED,
      blockedNodeIds: () => [],
      fileReplacement: () => PLAYBACK_ALLOWED,
    };
    const resumed = new JobService({
      store: ctx.store,
      optimizer: async () => {
        throw new Error("optimizer should not run");
      },
      hardware: async () => ({ backend: "none", cuda: false, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true as const }),
      playback: allowed,
    });
    services.push(resumed);
    resumed.start();
    await vi.waitFor(() => expect(ctx.store.getReview("rev-1")?.status).toBe("pending"));
    expect(ctx.store.getReview("rev-1")?.error).toBe(SOURCE_CHANGED);
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ARR-UPGRADE-BYTES");
    expect(readFileSync(ctx.sidecarPath, "utf8")).toBe("SIDECAR!!!");
    expect(ctx.store.historyPage(0, 10).items.filter((row) => row.outcome === "kept")).toHaveLength(0);
  });

  it("reports started, waiting, and skipped on mixed bulk Keep and skips waiting cards", async () => {
    const ctx = harness({
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: (file) => (file.itemId === ctx.itemId ? blockedPlay : PLAYBACK_ALLOWED),
      },
    });
    insertPending(ctx, "rev-wait");
    const second = `${ctx.instanceId}:movie:11`;
    const secondPath = join(ctx.dir, "movie-2.mkv");
    const secondSidecar = join(ctx.dir, "sidecar-2.mkv");
    writeFileSync(secondPath, "ORIGINAL2");
    writeFileSync(secondSidecar, "SIDE2");
    ctx.store.upsertItem({
      id: second,
      instanceId: ctx.instanceId,
      arrId: 11,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Film 2",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: secondPath,
      sizeBytes: 9,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    ctx.store.insertJob({
      id: "job-2",
      itemId: second,
      suggestionId: null,
      status: "succeeded",
      phase: "idle",
      progress: 1,
      error: null,
      warning: null,
      runNow: false,
      createdAt: 2,
      plan: copyPlan(),
    });
    ctx.store.insertReview({
      id: "rev-start",
      jobId: "job-2",
      itemId: second,
      displayTitle: "Film 2",
      status: "pending",
      flagged: false,
      flagReason: null,
      sourcePath: secondPath,
      sidecarPath: secondSidecar,
      sidecarRevision: readFileRevision(secondSidecar),
      ...compare(9, 5),
      error: null,
    });
    ctx.store.insertReview({
      id: "rev-already",
      jobId: "job-1",
      itemId: ctx.itemId,
      displayTitle: "Film",
      status: "waiting",
      flagged: false,
      flagReason: null,
      sourcePath: ctx.sourcePath,
      sidecarPath: join(ctx.dir, "other-sidecar.mkv"),
      ...compare(9, 6),
      error: null,
      intentOrigin: "keep",
    });
    const result = await ctx.jobs.keepPending();
    expect(result).toEqual({ accepted: 2, skipped: 0, started: 1, waiting: 1 });
    expect(ctx.store.getReview("rev-wait")?.status).toBe("waiting");
    await vi.waitFor(() => expect(ctx.store.getReview("rev-start")).toBeUndefined());
    expect(ctx.store.getReview("rev-already")?.status).toBe("waiting");
    expect(ctx.store.pendingReviewIds()).not.toContain("rev-wait");
    expect(ctx.store.reviewPage(0, 50)).toMatchObject({ pendingCount: 0, waitingCount: 2 });
  });

  it("returns waiting on a stale preflight and pending on a file-operation failure", async () => {
    let now = 20_000;
    const refreshed: string[] = [];
    const staleAllowed: PlaybackDecision = {
      allowed: true,
      reason: null,
      connectionIds: [],
      connectionNames: [],
      observedAt: 1_000,
    };
    const ctx = harness({
      clock: () => now,
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: () => staleAllowed,
        refreshReplacementPreflight: () => {
          refreshed.push("refresh");
        },
      },
    });
    insertPending(ctx);
    const keep = await ctx.jobs.keep("rev-1");
    expect(keep).toEqual({ accepted: true, disposition: "waiting" });
    expect(refreshed).toEqual(["refresh"]);
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");

    const failing = harness({
      promote: async () => ({ replaced: false, destPath: "", savedBytes: 0, warning: null, error: "disk full" }),
    });
    insertPending(failing);
    const started = await failing.jobs.keep("rev-1");
    expect(started).toMatchObject({ accepted: true, disposition: "started" });
    await vi.waitFor(() => expect(failing.store.getReview("rev-1")?.status).toBe("pending"));
    expect(failing.store.getReview("rev-1")).toMatchObject({ error: "disk full", intentOrigin: null });
    expect(readFileSync(failing.sourcePath, "utf8")).toBe("ORIGINAL!");
    expect(existsSync(failing.sidecarPath)).toBe(true);
    failing.jobs.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(failing.store.getReview("rev-1")?.status).toBe("pending");
  });

  it("restores a waiting intent after restart and replaces only after playback allows it", async () => {
    const ctx = harness({
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: () => blockedPlay,
      },
    });
    insertPending(ctx);
    await ctx.jobs.keep("rev-1");
    ctx.jobs.stop();
    const held = new JobService({
      store: ctx.store,
      optimizer: async () => {
        throw new Error("optimizer should not run");
      },
      hardware: async () => ({ backend: "none", cuda: false, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true as const }),
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: () => ({
          allowed: false,
          reason: "unknown",
          connectionIds: ["jf"],
          connectionNames: ["Living Room"],
          observedAt: null,
        }),
      },
    });
    services.push(held);
    await held.recoverInterruptedKeeps();
    expect(ctx.store.getReview("rev-1")?.status).toBe("waiting");
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
    held.stop();
    const open = new JobService({
      store: ctx.store,
      optimizer: async () => {
        throw new Error("optimizer should not run");
      },
      hardware: async () => ({ backend: "none", cuda: false, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true as const }),
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: () => PLAYBACK_ALLOWED,
      },
    });
    services.push(open);
    open.start();
    await vi.waitFor(() => expect(ctx.store.getReview("rev-1")).toBeUndefined());
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("SIDECAR!!!");
    expect(ctx.store.historyPage(0, 10).items.filter((row) => row.outcome === "kept")).toHaveLength(1);
  });

  it("records one kept event when Keep is requested twice after a successful replace", async () => {
    const ctx = harness();
    insertPending(ctx);
    const first = await ctx.jobs.keep("rev-1");
    expect(first).toMatchObject({ accepted: true, disposition: "started" });
    await vi.waitFor(() => expect(ctx.store.getReview("rev-1")).toBeUndefined());
    const second = await ctx.jobs.keep("rev-1");
    expect(second).toMatchObject({ status: 404 });
    expect(ctx.store.historyPage(0, 10).items.filter((row) => row.outcome === "kept")).toHaveLength(1);
  });

  it("discards a waiting card only after cancelling the intent and keeps the original", async () => {
    const ctx = harness({
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: () => blockedPlay,
      },
    });
    insertPending(ctx);
    await ctx.jobs.keep("rev-1");
    expect(await ctx.jobs.discard("rev-1")).toEqual({ accepted: true });
    expect(ctx.store.getReview("rev-1")).toBeUndefined();
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
    expect(existsSync(ctx.sidecarPath)).toBe(false);
  });

  it("resumes a waiting Keep while encode admission is drained, full, and blocked on another title", async () => {
    const file = { current: blockedPlay };
    const ctx = harness({
      localNodeId: "local",
      playback: {
        nodeAdmission: () => blockedPlay,
        blockedNodeIds: () => ["local", "worker-1"],
        fileReplacement: () => file.current,
      },
    });
    ctx.store.upsertNode({
      id: "local",
      name: "This machine",
      role: "standalone",
      lastSeen: Date.now(),
      hardware: { backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null },
      concurrency: 1,
      enabled: false,
      version: "1",
      currentJobId: "busy-encode",
    });
    ctx.store.insertJob({
      id: "busy-encode",
      itemId: ctx.itemId,
      suggestionId: null,
      status: "running",
      phase: "transcoding",
      progress: 0.4,
      error: null,
      warning: null,
      runNow: false,
      createdAt: 0,
      plan: copyPlan(),
      assignedNodeId: "local",
    });
    ctx.store.updateJob("busy-encode", { nodeId: "local" });
    insertPending(ctx);
    ctx.jobs.start();
    expect(await ctx.jobs.keep("rev-1")).toEqual({ accepted: true, disposition: "waiting" });
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
    file.current = PLAYBACK_ALLOWED;
    await vi.waitFor(() => {
      expect(readFileSync(ctx.sourcePath, "utf8")).toBe("SIDECAR!!!");
      expect(ctx.store.getReview("rev-1")).toBeUndefined();
    }, { timeout: 8_000 });
    expect(ctx.store.getNode("local")?.enabled).toBe(false);
  });

  it("leaves the original in place when Cancel wait wins the race before mutation", async () => {
    let releaseBusy: () => void = () => undefined;
    const busyHeld = new Promise<void>((resolve) => {
      releaseBusy = resolve;
    });
    const file = { current: blockedPlay };
    const ctx = harness({
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: (target) => (target.itemId === ctx.itemId ? file.current : PLAYBACK_ALLOWED),
      },
      promote: async (input) => {
        if (input.item.id !== ctx.itemId) {
          await busyHeld;
          return { replaced: true, destPath: input.item.path, savedBytes: 1, warning: null, error: null };
        }
        writeFileSync(input.item.path, "SIDECAR!!!");
        return { replaced: true, destPath: input.item.path, savedBytes: 1, warning: null, error: null };
      },
    });
    const busyId = `${ctx.instanceId}:movie:11`;
    const busyPath = join(ctx.dir, "busy.mkv");
    const busySidecar = join(ctx.dir, "busy-sidecar.mkv");
    writeFileSync(busyPath, "BUSY-ORIGINAL");
    writeFileSync(busySidecar, "BUSY-SIDE");
    ctx.store.upsertItem({
      id: busyId,
      instanceId: ctx.instanceId,
      arrId: 11,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Busy",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: busyPath,
      sizeBytes: 9,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    ctx.store.insertJob({
      id: "job-busy",
      itemId: busyId,
      suggestionId: null,
      status: "succeeded",
      phase: "idle",
      progress: 1,
      error: null,
      warning: null,
      runNow: false,
      createdAt: 2,
      plan: copyPlan(),
    });
    ctx.store.insertReview({
      id: "rev-busy",
      jobId: "job-busy",
      itemId: busyId,
      displayTitle: "Busy",
      status: "pending",
      flagged: false,
      flagReason: null,
      sourcePath: busyPath,
      sidecarPath: busySidecar,
      sidecarRevision: readFileRevision(busySidecar),
      ...compare(9, 9),
      error: null,
    });
    insertPending(ctx);
    expect(await ctx.jobs.keep("rev-busy")).toMatchObject({ accepted: true, disposition: "started" });
    await vi.waitFor(() => expect(ctx.store.getReview("rev-busy")?.mutationStarted).toBe(true));
    expect(await ctx.jobs.keep("rev-1")).toEqual({ accepted: true, disposition: "waiting" });
    ctx.jobs.start();
    file.current = PLAYBACK_ALLOWED;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await ctx.jobs.cancelKeep("rev-1")).toEqual({ accepted: true });
    expect(ctx.store.getReview("rev-1")).toMatchObject({ status: "pending", intentOrigin: null });
    releaseBusy();
    await vi.waitFor(() => expect(ctx.store.getReview("rev-busy")).toBeUndefined());
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
    expect(existsSync(ctx.sidecarPath)).toBe(true);
    expect(ctx.store.getReview("rev-1")?.status).toBe("pending");
  });

  it.each([true, false])("resumes a duplicate completion only with a saved Direct write request (saved %s)", async (saved) => {
    const ctx = harness({
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: () => blockedPlay,
      },
    });
    const queued = ctx.jobs.enqueueCustom(ctx.itemId, copyPlan("direct"), { assignedNodeId: "worker-1" });
    expect("id" in queued).toBe(true);
    if (!("id" in queued)) return;
    const claimed = ctx.jobs.claimForNode("worker-1", 1);
    ctx.sidecarPath = claimed[0]!.outputPath;
    writeFileSync(ctx.sidecarPath, "SIDECAR!!!");
    const done = await ctx.jobs.completeRemote(queued.id, claimed[0]!.leaseToken, ctx.sidecarPath, {
      ...reportFor(ctx.sidecarPath, 10),
      sizeBytes: 10,
    });
    expect(done).toEqual({ ok: true });
    const review = ctx.store.listReviews()[0]!;
    ctx.store.updateReview(review.id, {
      status: "pending",
      intentOrigin: saved ? "direct" : null,
      intentRequestedAt: saved ? 1_000 : null,
      waitReason: null,
      mutationStarted: false,
    });
    expect(ctx.store.getJob(queued.id)?.status).toBe("succeeded");
    const retry = await ctx.jobs.completeRemote(queued.id, claimed[0]!.leaseToken, ctx.sidecarPath, {
      ...reportFor(ctx.sidecarPath, 10),
      sizeBytes: 10,
    });
    expect(retry).toEqual({ ok: true });
    expect(ctx.store.getReview(review.id)).toMatchObject(saved
      ? { status: "waiting", intentOrigin: "direct" }
      : { status: "pending", intentOrigin: null });
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
    expect(ctx.store.listReviews()).toHaveLength(1);
  });

  it("parks a local direct write as waiting without replacing the original", async () => {
    const ctx = harness({
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: () => blockedPlay,
      },
    });
    writeFileSync(ctx.sidecarPath, "SIDECAR!!!");
    ctx.jobs.start();
    const queued = ctx.jobs.enqueueCustom(ctx.itemId, copyPlan("direct"));
    expect("id" in queued).toBe(true);
    if (!("id" in queued)) return;
    await vi.waitFor(() => expect(ctx.store.getJob(queued.id)?.status).toBe("succeeded"));
    expect(ctx.store.listReviews()[0]).toMatchObject({ status: "waiting", intentOrigin: "direct" });
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
    expect(existsSync(ctx.sidecarPath)).toBe(true);
    expect(ctx.store.historyPage(0, 10).items.filter((row) => row.outcome === "kept")).toHaveLength(0);
  });
});

describe("encode again", () => {
  it("queues the same plan after an in-place replacement and leaves the new library file", async () => {
    const ctx = harness();
    ctx.jobs.stop();
    insertPending(ctx);
    writeFileSync(ctx.sourcePath, "ARR-UPGRADE-BYTES");
    ctx.store.updateItemFile(ctx.itemId, ctx.sourcePath, 17);
    ctx.store.saveInspection(ctx.itemId, reportFor(ctx.sourcePath, 17));
    ctx.store.updateReview("rev-1", { error: SOURCE_CHANGED });

    const result = await ctx.jobs.encodeAgain("rev-1");

    expect(result).toMatchObject({ id: expect.any(String) });
    if (!("id" in result)) return;
    expect(existsSync(ctx.sidecarPath)).toBe(false);
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ARR-UPGRADE-BYTES");
    expect(ctx.store.getReview("rev-1")).toBeUndefined();
    expect(ctx.store.listReviews()).toHaveLength(0);
    const queued = ctx.store.getJob(result.id);
    expect(queued).toMatchObject({
      status: "queued",
      itemId: ctx.itemId,
      sourceRevision: null,
      plan: copyPlan(),
    });
  });

  it("queues the current library file when the encoded path is gone", async () => {
    const ctx = harness();
    ctx.jobs.stop();
    insertPending(ctx);
    const nextPath = join(ctx.dir, "movie-new.mkv");
    writeFileSync(nextPath, "NEW-RELEASE");
    unlinkSync(ctx.sourcePath);
    ctx.store.updateItemFile(ctx.itemId, nextPath, 11);
    ctx.store.saveInspection(ctx.itemId, reportFor(nextPath, 11));
    ctx.store.updateReview("rev-1", { error: SOURCE_CHANGED });

    const result = await ctx.jobs.encodeAgain("rev-1");

    expect(result).toMatchObject({ id: expect.any(String) });
    if (!("id" in result)) return;
    expect(existsSync(ctx.sidecarPath)).toBe(false);
    expect(existsSync(ctx.sourcePath)).toBe(false);
    expect(readFileSync(nextPath, "utf8")).toBe("NEW-RELEASE");
    expect(ctx.store.getItem(ctx.itemId)?.path).toBe(nextPath);
    expect(ctx.store.getReview("rev-1")).toBeUndefined();
    expect(ctx.store.getJob(result.id)).toMatchObject({ status: "queued", itemId: ctx.itemId, plan: copyPlan() });
  });

  it("leaves the sidecar when the current library file is missing", async () => {
    const ctx = harness();
    insertPending(ctx);
    unlinkSync(ctx.sourcePath);
    ctx.store.updateReview("rev-1", { error: SOURCE_CHANGED });

    const result = await ctx.jobs.encodeAgain("rev-1");

    expect(result).toMatchObject({ error: LIBRARY_SOURCE_GONE, status: 409 });
    expect(readFileSync(ctx.sidecarPath, "utf8")).toBe("SIDECAR!!!");
    expect(ctx.store.getReview("rev-1")).toMatchObject({ status: "pending", error: SOURCE_CHANGED });
    expect(ctx.store.listJobs().filter((job) => job.status === "queued")).toHaveLength(0);
  });

  it("leaves the sidecar when the card is not this error or the finished job is gone", async () => {
    const ctx = harness();
    insertPending(ctx);

    const otherError = await ctx.jobs.encodeAgain("rev-1");
    expect(otherError).toMatchObject({ status: 409 });
    expect(existsSync(ctx.sidecarPath)).toBe(true);
    expect(ctx.store.getReview("rev-1")?.status).toBe("pending");

    ctx.store.updateReview("rev-1", { error: SOURCE_CHANGED });
    const smaller = await ctx.jobs.requeueFlagged("rev-1");
    expect(smaller).toMatchObject({ error: "Only a flagged sidecar can be encoded smaller.", status: 409 });
    expect(existsSync(ctx.sidecarPath)).toBe(true);

    ctx.store.insertReview({
      id: "rev-gone",
      jobId: "gone",
      itemId: ctx.itemId,
      displayTitle: "Film",
      status: "pending",
      flagged: false,
      flagReason: null,
      sourcePath: ctx.sourcePath,
      sidecarPath: ctx.sidecarPath,
      ...compare(9, 10),
      error: SOURCE_CHANGED,
    });
    const missingJob = await ctx.jobs.encodeAgain("rev-gone");
    expect(missingJob).toEqual({ error: ENCODE_AGAIN_JOB_GONE, status: 409 });
    expect(readFileSync(ctx.sidecarPath, "utf8")).toBe("SIDECAR!!!");
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
    expect(ctx.store.getReview("rev-gone")?.status).toBe("pending");
    expect(ctx.store.getReview("rev-1")?.status).toBe("pending");
  });

  it("refuses Keep after the original changes and leaves both copies", async () => {
    const ctx = harness();
    insertPending(ctx);
    ctx.store.updateJob("job-1", { sourceRevision: readFileRevision(ctx.sourcePath) });
    writeFileSync(ctx.sourcePath, "ARR-UPGRADE-BYTES");
    ctx.store.updateReview("rev-1", { error: SOURCE_CHANGED });

    const keep = await ctx.jobs.keep("rev-1");

    expect(keep).toMatchObject({ error: SOURCE_CHANGED, status: 409 });
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ARR-UPGRADE-BYTES");
    expect(readFileSync(ctx.sidecarPath, "utf8")).toBe("SIDECAR!!!");
    expect(ctx.store.getReview("rev-1")?.status).toBe("pending");
    expect(ctx.store.historyPage(0, 10).items.filter((row) => row.outcome === "kept")).toHaveLength(0);
  });

  it("completes direct write when mtime or inode changes during encode without altering file bytes", async () => {
    const ctx = harness();
    const queued = ctx.jobs.enqueueCustom(ctx.itemId, copyPlan("direct"), { assignedNodeId: "worker-1" });
    if (!("id" in queued)) throw new Error(queued.error);
    const [claim] = ctx.jobs.claimForNode("worker-1", 1);
    // Simulate NAS mtime update and overnight mover inode change while bytes stay identical.
    const moved = `${ctx.sourcePath}.mover`;
    copyFileSync(ctx.sourcePath, moved);
    renameSync(moved, ctx.sourcePath);
    utimesSync(ctx.sourcePath, new Date(1_700_000_000_000), new Date(1_700_000_000_000));

    writeFileSync(claim.outputPath, "SIDECAR!!!");
    const done = await ctx.jobs.completeRemote(queued.id, claim.leaseToken, claim.outputPath, {
      ...reportFor(claim.outputPath, 10),
    });
    expect(done).toEqual({ ok: true });
    await vi.waitFor(() => expect(ctx.store.listReviews()).toHaveLength(0));
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("SIDECAR!!!");
  });

  it("refuses direct write when bytes change during encode even at the exact same file size", async () => {
    const ctx = harness();
    const queued = ctx.jobs.enqueueCustom(ctx.itemId, copyPlan("direct"), { assignedNodeId: "worker-1" });
    if (!("id" in queued)) throw new Error(queued.error);
    const [claim] = ctx.jobs.claimForNode("worker-1", 1);
    // Exact same 9-byte length as "ORIGINAL!", different content.
    writeFileSync(ctx.sourcePath, "UPGRADED!");
    utimesSync(ctx.sourcePath, new Date(1_700_000_000_000), new Date(1_700_000_000_000));

    writeFileSync(claim.outputPath, "SIDECAR!!!");
    const done = await ctx.jobs.completeRemote(queued.id, claim.leaseToken, claim.outputPath, {
      ...reportFor(claim.outputPath, 10),
    });
    expect(done).toEqual({ ok: true });
    const review = ctx.store.getReviewForJob(queued.id);
    expect(review).toMatchObject({ status: "pending", error: SOURCE_CHANGED });
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("UPGRADED!");
  });

  it("queues the same plan when the card still has the previous sentence", async () => {
    const ctx = harness();
    ctx.jobs.stop();
    insertPending(ctx);
    writeFileSync(ctx.sourcePath, "ARR-UPGRADE-BYTES");
    ctx.store.updateItemFile(ctx.itemId, ctx.sourcePath, 17);
    ctx.store.saveInspection(ctx.itemId, reportFor(ctx.sourcePath, 17));
    ctx.store.updateReview("rev-1", { error: PREVIOUS_SOURCE_CHANGED });

    const result = await ctx.jobs.encodeAgain("rev-1");

    expect(result).toMatchObject({ id: expect.any(String) });
    expect(existsSync(ctx.sidecarPath)).toBe(false);
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ARR-UPGRADE-BYTES");
    expect(ctx.store.getReview("rev-1")).toBeUndefined();
  });

  it("skips Keep all for a card whose original file changed", async () => {
    const ctx = harness();
    insertPending(ctx);
    ctx.store.updateReview("rev-1", { error: SOURCE_CHANGED });

    const bulk = await ctx.jobs.keepPending();

    expect(bulk).toEqual({ accepted: 0, skipped: 1, started: 0, waiting: 0 });
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
    expect(readFileSync(ctx.sidecarPath, "utf8")).toBe("SIDECAR!!!");
    expect(ctx.store.getReview("rev-1")).toMatchObject({ status: "pending", error: SOURCE_CHANGED });
  });
});

describe("review decisions", () => {
  it("preserves the original when the finished copy shrinks while awaiting Keep", async () => {
    const ctx = harness();
    const queued = ctx.jobs.enqueueCustom(ctx.itemId, copyPlan());
    if ("error" in queued) throw new Error(queued.error);
    await vi.waitFor(() => expect(ctx.store.getReviewForJob(queued.id)?.status).toBe("pending"));
    const review = ctx.store.getReviewForJob(queued.id)!;
    expect(review.sidecar.sizeBytes).toBe(10);
    writeFileSync(ctx.sidecarPath, "X");
    const result = await ctx.jobs.keep(review.id);
    if ("accepted" in result) {
      await vi.waitFor(() => expect(ctx.store.getReview(review.id)?.status).not.toBe("keeping"));
    }
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
    expect(ctx.store.savings().filesOptimized).toBe(0);
  });

  it("checks the media before keeping a legacy result without a saved revision", async () => {
    const ctx = harness();
    insertPending(ctx);
    ctx.store.updateReview("rev-1", { sidecarRevision: null });
    writeFileSync(ctx.sidecarPath, "CORRUPTED!");
    await ctx.jobs.keep("rev-1");
    await vi.waitFor(() => expect(ctx.store.getReview("rev-1")?.status).not.toBe("keeping"));
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
    expect(ctx.store.getReview("rev-1")).toMatchObject({ status: "pending", error: expect.any(String) });
    expect(ctx.store.savings().filesOptimized).toBe(0);
  });

  it("honors Cancel wait when a worker repeats its completion message", async () => {
    const ctx = harness({
      playback: {
        nodeAdmission: () => PLAYBACK_ALLOWED,
        blockedNodeIds: () => [],
        fileReplacement: () => blockedPlay,
      },
    });
    const queued = ctx.jobs.enqueueCustom(ctx.itemId, copyPlan("direct"), { assignedNodeId: "worker-1" });
    if ("error" in queued) throw new Error(queued.error);
    const [claim] = ctx.jobs.claimForNode("worker-1", 1);
    ctx.sidecarPath = claim.outputPath;
    writeFileSync(ctx.sidecarPath, "SIDECAR!!!");
    const complete = () => ctx.jobs.completeRemote(queued.id, claim.leaseToken, ctx.sidecarPath, {
      ...reportFor(ctx.sidecarPath, 10),
    });
    expect(await complete()).toEqual({ ok: true });
    const review = ctx.store.getReviewForJob(queued.id)!;
    expect(review.status).toBe("waiting");
    expect(await ctx.jobs.cancelKeep(review.id)).toEqual({ accepted: true });
    expect(ctx.store.getReview(review.id)?.status).toBe("pending");
    await complete();
    expect(ctx.store.getReview(review.id)).toMatchObject({ status: "pending", intentOrigin: null });
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
  });

  it("counts the space used by a larger file when the owner keeps it", async () => {
    const ctx = harness();
    insertPending(ctx);
    expect(await ctx.jobs.keep("rev-1")).toMatchObject({ accepted: true });
    await vi.waitFor(() => expect(ctx.store.getReview("rev-1")).toBeUndefined());
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("SIDECAR!!!");
    expect(ctx.store.savings()).toEqual({ filesOptimized: 1, spaceSavedBytes: -1 });
  });
});

function movieWithTwoTracks(path: string, sizeBytes: number, languages: [string, string]): InspectionReport {
  return {
    ...reportFor(path, sizeBytes),
    videoCodec: "hevc",
    audio: languages.map((language, i) => ({
      index: i + 1, language, channels: 2, codec: "aac", title: "", commentary: false, untagged: false,
    })),
  };
}

function suggestedMovie(ctx = harness(), sizePerHourGb = 1) {
  const item = ctx.store.getItem(ctx.itemId)!;
  const settings = { ...ctx.store.getSettings(), preferredLanguage: "eng" };
  const report = { ...movieWithTwoTracks(item.path, item.sizeBytes, ["eng", "spa"]), sizePerHourGb };
  ctx.store.saveInspection(item.id, report);
  const suggestion = buildSuggestion({
    item, report, settings, sizeExempt: false, excluded: false, videoTarget: "hevc", av1Available: false,
  });
  expect(suggestion).toMatchObject({ keepAudio: [1], stripAudio: [2] });
  const saved = ctx.store.saveSuggestion(item.id, suggestion)!;
  return { ...ctx, item, saved, report };
}

it("does not send old track selections to a worker after an upgrade changes track order", () => {
  const { store, jobs, item, saved, dir } = suggestedMovie();
  const queued = jobs.enqueue(item.id, saved, { assignedNodeId: "worker-1", writeMode: "direct" });
  if ("error" in queued) throw new Error(queued.error);
  const path = join(dir, "upgrade.mkv");
  writeFileSync(path, "NEW EDITION");
  store.upsertItem({ ...item, path, sizeBytes: 11 });
  store.saveInspection(item.id, movieWithTwoTracks(path, 11, ["spa", "eng"]));
  const [claim] = jobs.claimForNode("worker-1", 1);
  if (claim) {
    expect(claim.plan).toMatchObject({
      audio: expect.arrayContaining([expect.objectContaining({ op: "keep", index: 2 })]),
    });
  } else {
    expect(store.getJob(queued.id)?.status).not.toBe("running");
  }
});

it("keeps the automatic suggestion if the selected node cannot encode the custom plan", () => {
  const { store, jobs, item, saved } = suggestedMovie();
  const result = jobs.enqueueCustom(item.id, {
    ...copyPlan(),
    video: { kind: "size", codec: "av1", targetBytes: 1_000_000, bitDepth: 8, downscale1080p: false },
  }, { assignedNodeId: "worker-1" });
  expect(result).toMatchObject({ status: 400 });
  expect(store.activeJobForItem(item.id)).toBeUndefined();
  expect(store.openSuggestionForItem(item.id)?.id).toBe(saved.id);
});

it("keeps player refresh warnings in History after the finished job leaves Queue", async () => {
  const ctx = harness({
    fetch: async (url) => String(url).startsWith("http://plex/")
      ? new Response(null, { status: 503 })
      : Response.json({}),
  });
  ctx.store.upsertInstance({ kind: "plex", name: "Plex", url: "http://plex", secret: "enc", enabled: true });
  insertPending(ctx);
  expect(ctx.jobs.clearFinished()).toEqual({ removed: 1 });
  expect(await ctx.jobs.keep("rev-1")).toMatchObject({ accepted: true });
  await vi.waitFor(() => expect(ctx.store.getReview("rev-1")).toBeUndefined());
  expect(readFileSync(ctx.sourcePath, "utf8")).toBe("SIDECAR!!!");
  expect(ctx.store.jobPage(0, 10).total).toBe(0);
  expect(ctx.store.historyPage(0, 10).items).toMatchObject([{
    outcome: "kept", comparison: { warning: expect.stringMatching(/Plex.*HTTP 503/), stageMs: expect.any(Object) },
  }]);
});

it("finishes recording a direct write when the profile connection drops after replacement", async () => {
  const ctx = harness({
    fetch: async (url) => {
      if (String(url).endsWith("/qualityprofile")) throw new Error("Radarr connection lost");
      return Response.json({});
    },
  });
  const result = ctx.jobs.enqueueCustom(ctx.itemId, {
    ...copyPlan("direct"),
    video: { kind: "size", codec: "hevc", targetBytes: 10, bitDepth: 8, downscale1080p: false },
  });
  if ("error" in result) throw new Error(result.error);
  await vi.waitFor(() => expect(ctx.store.getJob(result.id)?.promoteError).toBeTruthy());
  expect(readFileSync(ctx.sourcePath, "utf8")).toBe("SIDECAR!!!");
  expect(ctx.store.savings().filesOptimized).toBe(1);
  expect(ctx.store.getReviewForJob(result.id)).toBeUndefined();
});

it("leaves the quality profile alone if the worker copied the video after track cleanup", async () => {
  const calls: string[] = [];
  const ctx = harness({
    fetch: async (url, init) => {
      if (String(url).endsWith("/qualityprofile")) {
        return Response.json([{ id: 12, name: "Polisharr Movie 1080p", upgradeAllowed: false, items: [] }]);
      }
      if (init?.method === "PUT") calls.push(String(url));
      return Response.json({});
    },
  });
  const { saved, report } = suggestedMovie(ctx, 5);
  expect(saved.mustEncode).toBe(false);
  const queued = ctx.jobs.enqueue(ctx.itemId, saved, { assignedNodeId: "worker-1" });
  if ("error" in queued) throw new Error(queued.error);
  const [claim] = ctx.jobs.claimForNode("worker-1", 1);
  ctx.sidecarPath = claim.outputPath;
  writeFileSync(ctx.sidecarPath, "SMALL");
  const output = {
    ...reportFor(ctx.sidecarPath, 5), videoCodec: "hevc", videoEncoded: false, audio: report.audio.slice(0, 1),
  };
  expect(await ctx.jobs.completeRemote(queued.id, claim.leaseToken, ctx.sidecarPath, output)).toEqual({ ok: true });
  const review = ctx.store.getReviewForJob(queued.id)!;
  expect(review.sidecar.videoEncoded).toBe(false);
  expect(await ctx.jobs.keep(review.id)).toMatchObject({ accepted: true });
  await vi.waitFor(() => expect(ctx.store.getReview(review.id)).toBeUndefined());
  expect(calls).toEqual([]);
});

it.each([
  { videoCodec: "h264", mustEncode: false, error: null },
  { videoCodec: "av1", mustEncode: false, error: "codec changed" },
  { videoCodec: "h264", mustEncode: true, error: "required video encode" },
])("checks copied $videoCodec video when the plan requires an encode ($mustEncode)", async ({ videoCodec, mustEncode, error }) => {
  const ctx = harness();
  const queued = ctx.jobs.enqueueCustom(ctx.itemId, {
    ...copyPlan(),
    video: { kind: "size", codec: "hevc", targetBytes: 8, bitDepth: 8, downscale1080p: false, mustEncode },
  }, { assignedNodeId: "worker-1" });
  if ("error" in queued) throw new Error(queued.error);
  const [claim] = ctx.jobs.claimForNode("worker-1", 1);
  writeFileSync(claim.outputPath, "SMALL");
  const result = await ctx.jobs.completeRemote(queued.id, claim.leaseToken, claim.outputPath, {
    ...reportFor(claim.outputPath, 5), videoCodec, videoEncoded: false, stageMs: { mux: 38, validate: 12 },
  });
  if (error === null) {
    expect(result).toEqual({ ok: true });
    const review = ctx.store.getReviewForJob(queued.id)!;
    expect(review.sidecar.videoEncoded).toBe(false);
    expect(await ctx.jobs.keep(review.id)).toMatchObject({ accepted: true });
    await vi.waitFor(() => expect(ctx.store.getReview(review.id)).toBeUndefined());
    expect(ctx.store.listHistory().find((row) => row.outcome === "kept")?.comparison?.stageMs)
      .toMatchObject({ mux: 38, validate: 12, replace: expect.any(Number), sync: expect.any(Number), notify: expect.any(Number) });
  } else {
    expect(result).toMatchObject({ status: 409, error: expect.stringContaining(error) });
    expect(ctx.store.getReviewForJob(queued.id)).toBeUndefined();
    expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
  }
});

it("preserves the original if a worker mistakenly returns its input as the finished copy", async () => {
  const ctx = harness();
  const reviewPath = join(ctx.dir, "review");
  mkdirSync(reviewPath);
  ctx.store.saveSettings({ ...ctx.store.getSettings(), reviewPath });
  const queued = ctx.jobs.enqueueCustom(ctx.itemId, copyPlan(), { assignedNodeId: "worker-1" });
  if ("error" in queued) throw new Error(queued.error);
  const [claim] = ctx.jobs.claimForNode("worker-1", 1);
  await ctx.jobs.completeRemote(queued.id, claim.leaseToken, ctx.sourcePath, { ...reportFor(ctx.sourcePath, 9) });
  const review = ctx.store.getReviewForJob(queued.id);
  if (review) await ctx.jobs.discard(review.id);
  expect(existsSync(ctx.sourcePath)).toBe(true);
  expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
  expect(review).toBeUndefined();
});

it("leaves a retryable card when Discard cannot unlink the finished copy", async () => {
  const ctx = harness();
  insertPending(ctx);
  unlinkSync(ctx.sidecarPath);
  mkdirSync(ctx.sidecarPath);
  const result = await ctx.jobs.discard("rev-1");
  expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
  expect(existsSync(ctx.sidecarPath)).toBe(true);
  expect(result).toHaveProperty("error");
  expect(ctx.store.getReview("rev-1")?.status).toBe("pending");
  expect(ctx.store.historyPage(0, 10).items.some((row) => row.outcome === "discarded")).toBe(false);
});

it("preserves a flagged result if a new file error prevents Encode smaller", async () => {
  const ctx = harness();
  const queued = ctx.jobs.enqueueCustom(ctx.itemId, copyPlan());
  if ("error" in queued) throw new Error(queued.error);
  await vi.waitFor(() => expect(ctx.store.getReviewForJob(queued.id)?.flagged).toBe(true));
  const review = ctx.store.getReviewForJob(queued.id)!;
  ctx.store.setFileError(ctx.sourcePath, ctx.itemId, "The source is unreadable.");
  const retry = await ctx.jobs.requeueFlagged(review.id);
  expect(retry).toMatchObject({ status: 409 });
  expect(ctx.store.activeJobForItem(ctx.itemId)).toBeUndefined();
  expect(existsSync(ctx.sidecarPath)).toBe(true);
  expect(readFileSync(ctx.sidecarPath, "utf8")).toBe("SIDECAR!!!");
  expect(ctx.store.getReview(review.id)?.status).toBe("pending");
});

it("keeps the only finished copy when the new source has no completed inspection", async () => {
  const ctx = harness();
  insertPending(ctx);
  ctx.store.updateReview("rev-1", { error: SOURCE_CHANGED });
  ctx.store.deleteInspection(ctx.itemId);
  expect(await ctx.jobs.encodeAgain("rev-1")).toMatchObject({ status: 409 });
  expect(ctx.store.activeJobForItem(ctx.itemId)).toBeUndefined();
  expect(readFileSync(ctx.sidecarPath, "utf8")).toBe("SIDECAR!!!");
});

it("allows Discard after an upgrade replaces the source path with another readable file", async () => {
  const ctx = harness();
  insertPending(ctx);
  const upgrade = join(ctx.dir, "upgraded.mkv");
  writeFileSync(upgrade, "UPGRADED");
  ctx.store.updateItemFile(ctx.itemId, upgrade, 8);
  unlinkSync(ctx.sourcePath);
  expect(await ctx.jobs.discard("rev-1")).toEqual({ accepted: true });
  expect(readFileSync(upgrade, "utf8")).toBe("UPGRADED");
  expect(existsSync(ctx.sidecarPath)).toBe(false);
});

it.each(["missing", "different size", "same size replacement"])("rejects track instructions for a %s file at approval", (condition) => {
  const { store, jobs, item, saved } = suggestedMovie();
  if (condition === "same size replacement") {
    const upgrade = join(item.path, "..", "new.mkv");
    writeFileSync(upgrade, "UPGRADED!");
    renameSync(upgrade, item.path);
  } else if (condition === "missing") unlinkSync(item.path);
  else writeFileSync(item.path, "UPGRADED");
  jobs.enqueue(item.id, saved, { assignedNodeId: "worker-1", writeMode: "direct" });
  if (condition === "missing") writeFileSync(item.path, "UPGRADED!");
  expect(jobs.claimForNode("worker-1", 1)).toEqual([]);
  expect(store.activeJobForItem(item.id)).toBeUndefined();
});

it("keeps an older Review card usable when Settings changes folder", async () => {
  const ctx = harness();
  insertPending(ctx);
  ctx.store.saveSettings({ ...ctx.store.getSettings(), reviewPath: join(ctx.dir, "another") });
  expect(await ctx.jobs.discard("rev-1")).toEqual({ accepted: true });
  expect(existsSync(ctx.sidecarPath)).toBe(false);
  expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
});

it.each([{ audio: [null] }, { width: 0 }, { durationSec: 0 }])("rejects an invalid worker report %j before creating a Review card", async (bad) => {
  const ctx = harness();
  const queued = ctx.jobs.enqueueCustom(ctx.itemId, copyPlan(), { assignedNodeId: "worker-1" });
  if ("error" in queued) throw new Error(queued.error);
  const [claim] = ctx.jobs.claimForNode("worker-1", 1);
  writeFileSync(claim.outputPath, "FINISHED");
  const invalid = { ...reportFor(claim.outputPath, 8), ...bad };
  expect(await ctx.jobs.completeRemote(queued.id, claim.leaseToken, claim.outputPath, invalid)).toMatchObject({ status: 409 });
  expect(ctx.store.getReviewForJob(queued.id)).toBeUndefined();
  expect(ctx.store.getJob(queued.id)?.status).toBe("failed");
  expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
});

it("finishes a worker job in its assigned Review folder after Settings changes", async () => {
  const ctx = harness();
  const queued = ctx.jobs.enqueueCustom(ctx.itemId, copyPlan(), { assignedNodeId: "worker-1" });
  if ("error" in queued) throw new Error(queued.error);
  const [claim] = ctx.jobs.claimForNode("worker-1", 1);
  expect(parseRemoteJobDocument(JSON.parse(JSON.stringify(claim)), "worker-1")).toEqual(claim);
  expect(parseRemoteJobDocument({ ...claim, plan: { ...claim.plan, audio: [null] } }, "worker-1")).toBeNull();
  ctx.store.saveSettings({ ...ctx.store.getSettings(), reviewPath: join(ctx.dir, "different") });
  writeFileSync(claim.outputPath, "FINISHED");
  expect(await ctx.jobs.completeRemote(queued.id, claim.leaseToken, claim.outputPath, {
    ...reportFor(claim.outputPath, 8),
  })).toEqual({ ok: true });
  const review = ctx.store.getReviewForJob(queued.id)!;
  expect(await ctx.jobs.discard(review.id)).toEqual({ accepted: true });
  expect(existsSync(claim.outputPath)).toBe(false);
  expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
});

it("preserves the finished copy if a replacement has not been inspected yet", async () => {
  const ctx = harness();
  insertPending(ctx);
  writeFileSync(ctx.sourcePath, "ARR-UPGRADE-BYTES");
  ctx.store.updateReview("rev-1", { error: SOURCE_CHANGED });
  expect(await ctx.jobs.encodeAgain("rev-1")).toMatchObject({ status: 409 });
  expect(ctx.store.activeJobForItem(ctx.itemId)).toBeUndefined();
  expect(readFileSync(ctx.sidecarPath, "utf8")).toBe("SIDECAR!!!");
});

it("keeps the card and cancels the reserved retry when cleanup fails", async () => {
  const ctx = harness();
  insertPending(ctx);
  ctx.store.updateReview("rev-1", { error: SOURCE_CHANGED });
  unlinkSync(ctx.sidecarPath);
  mkdirSync(ctx.sidecarPath);
  expect(await ctx.jobs.encodeAgain("rev-1")).toMatchObject({ status: 409 });
  expect(ctx.store.activeJobForItem(ctx.itemId)).toBeUndefined();
  expect(ctx.store.getReview("rev-1")?.status).toBe("pending");
  expect(readFileSync(ctx.sourcePath, "utf8")).toBe("ORIGINAL!");
});
