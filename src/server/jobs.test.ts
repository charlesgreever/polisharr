import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { JobService } from "./jobs.ts";
import { Store } from "./store.ts";
import type { ExecutablePlan, InspectionReport } from "./types.ts";

describe("job promotion follow-up", () => {
  it("keeps a direct transcode when profile assignment fails and exposes the warning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-direct-profile-"));
    const store = new Store(join(dir, "polisharr.db"));
    const instanceId = store.upsertInstance({
      kind: "radarr",
      name: "Radarr",
      url: "http://radarr",
      secret: "encrypted",
      enabled: true,
    });
    const itemId = `${instanceId}:movie:10`;
    const sourcePath = join(dir, "movie.mkv");
    const sidecarPath = join(dir, "sidecar.mkv");
    writeFileSync(sourcePath, "ORIGINAL");
    store.saveSettings({ ...store.getSettings(), reviewPath: dir, profileAutoAssign: true });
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
      sizeBytes: 8,
      quality: "Bluray-1080p",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    const report: InspectionReport = {
      sourceSig: `${sourcePath}|8`,
      sourceMethod: "ffprobe",
      listingState: "complete",
      durationSec: 3600,
      sizeBytes: 8,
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
    store.saveInspection(itemId, report);
    const plan: ExecutablePlan = {
      origin: "custom",
      video: { kind: "size", codec: "hevc", targetBytes: 3, downscale1080p: false, bitDepth: 8 },
      audio: [],
      subtitles: [],
      container: "mkv",
      writeMode: "direct",
      warning: null,
      reasons: ["Transcode video."],
      estimatedOutputBytes: 3,
      category: "movie1080p",
    };
    const jobs = new JobService({
      store,
      optimizer: async () => {
        writeFileSync(sidecarPath, "NEW");
        return { sidecarPath, videoEncoded: true, output: {
          ...report, videoCodec: "hevc", sizeBytes: 3, durationSec: 3599, bitDepth: 10,
          subtitles: [{ language: "eng", codec: "subrip", index: 1, title: "", untagged: false, forced: false, sdh: true }],
        } };
      },
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "key",
      fetch: (async (url) => String(url).endsWith("/qualityprofile")
        ? new Response("nope", { status: 500 })
        : new Response("{}", { status: 201 })) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true }),
    });
    jobs.start();
    try {
      const queued = jobs.enqueueCustom(itemId, plan);
      expect("id" in queued).toBe(true);
      if (!("id" in queued)) return;
      await vi.waitFor(() => expect(readFileSync(sourcePath, "utf8")).toBe("NEW"));
      expect(store.getJob(queued.id)?.status).toBe("succeeded");
      expect(store.getJob(queued.id)?.promoteError).toMatch(/Could not list quality profiles/);
      store.clearFinishedJobs();
      store.saveInspection(itemId, { ...report, sizeBytes: 42, videoCodec: "av1" });
      expect(store.historyPage(0, 1).items).toMatchObject([{
        outcome: "kept", bytesSaved: 5, displayTitle: "Film",
        comparison: {
          intentOrigin: "direct",
          before: { codec: "h264", sizeBytes: 8, durationSec: 3600, bitDepth: 8, subtitles: [] },
          after: { codec: "hevc", sizeBytes: 3, durationSec: 3599, bitDepth: 10, subtitles: ["eng subrip SDH"], videoEncoded: true },
        },
      }]);
    } finally {
      jobs.stop();
      store.close();
    }
  });

  it("reinspects a direct-write destination before the job succeeds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-direct-reinspect-"));
    const store = new Store(join(dir, "polisharr.db"));
    const instanceId = store.upsertInstance({
      kind: "radarr",
      name: "Radarr",
      url: "http://radarr",
      secret: null,
      enabled: true,
    });
    const itemId = `${instanceId}:movie:10`;
    const sourcePath = join(dir, "movie.mp4");
    const sidecarPath = join(dir, "sidecar.mkv");
    store.saveSettings({ ...store.getSettings(), reviewPath: dir });
    writeFileSync(sourcePath, "ORIGINAL");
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
      sizeBytes: 8,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    const report: InspectionReport = {
      sourceSig: `${sourcePath}|8`,
      sourceMethod: "ffprobe",
      listingState: "complete",
      durationSec: 3600,
      isoPlaylist: null,
      sizeBytes: 8,
      sizePerHourGb: 8 / 1024 ** 3,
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
    store.saveInspection(itemId, report);
    const plan: ExecutablePlan = {
      origin: "custom",
      video: { kind: "copy" },
      audio: [],
      subtitles: [],
      container: "mkv",
      writeMode: "direct",
      warning: null,
      reasons: ["Write Matroska."],
      estimatedOutputBytes: 3,
      category: "movie1080p",
    };
    const reinspected: Array<{ path: string; sizeBytes: number }> = [];
    const jobs = new JobService({
      store,
      optimizer: async () => {
        writeFileSync(sidecarPath, "NEW");
        return { sidecarPath, output: { ...report, sourceSig: `${sidecarPath}|3`, sizeBytes: 3 } };
      },
      hardware: async () => ({ backend: "none", cuda: false, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async (id) => {
        const item = store.getItem(id);
        if (item) reinspected.push({ path: item.path, sizeBytes: item.sizeBytes });
        return { ok: true };
      },
    });
    jobs.start();
    try {
      const queued = jobs.enqueueCustom(itemId, plan);
      expect("id" in queued).toBe(true);
      if (!("id" in queued)) return;
      await vi.waitFor(() => expect(store.getItem(itemId)?.keptSizeBytes).toBe(3));
      expect(store.getJob(queued.id)?.status).toBe("succeeded");
      expect(reinspected).toEqual([{ path: join(dir, "movie.mkv"), sizeBytes: 3 }]);
    } finally {
      jobs.stop();
      store.close();
    }
  });

  it("requeues a flagged sidecar as a smaller size-mode job", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-requeue-"));
    const store = new Store(join(dir, "polisharr.db"));
    const instanceId = store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: null, enabled: true });
    const itemId = `${instanceId}:movie:1`;
    const sourcePath = join(dir, "movie.mkv");
    const sidecarPath = join(dir, "sidecar.mkv");
    store.saveSettings({ ...store.getSettings(), reviewPath: dir });
    writeFileSync(sourcePath, "ORIGINAL!!");
    writeFileSync(sidecarPath, "SIDECAR!");
    store.upsertItem({
      id: itemId,
      instanceId,
      arrId: 1,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Film",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: sourcePath,
      sizeBytes: 10,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    const plan: ExecutablePlan = {
      origin: "custom",
      video: { kind: "size", codec: "hevc", targetBytes: 5_000, downscale1080p: false, bitDepth: 8 },
      audio: [],
      subtitles: [],
      container: "mkv",
      writeMode: "sidecar",
      warning: null,
      reasons: ["Target size"],
      estimatedOutputBytes: 5_000,
      category: "movie1080p",
    };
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
      writeMode: "sidecar",
      plan,
    });
    store.insertReview({
      id: "rev-1",
      jobId: "job-1",
      itemId,
      displayTitle: "Film",
      status: "pending",
      flagged: true,
      flagReason: "The finished copy missed the size target or is larger than the original.",
      sourcePath,
      sidecarPath,
      source: { codec: "h264", quality: "HD", sizeBytes: 10, sizePerHourGb: 1, durationSec: 60, tracks: "" },
      sidecar: { codec: "hevc", quality: "HD", sizeBytes: 8, sizePerHourGb: 0.8, durationSec: 60, tracks: "" },
      error: null,
    });
    const jobs = new JobService({
      store,
      optimizer: async () => {
        throw new Error("should not run");
      },
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true }),
    });
    store.saveInspection(itemId, {
      sourceSig: `${sourcePath}|10`, sourceMethod: "ffprobe", listingState: "complete",
      durationSec: 60, sizeBytes: 10, sizePerHourGb: 1, videoCodec: "h264", width: 1920, height: 1080,
      bitDepth: 8, hdr: "none", audio: [], subtitles: [], hasChapters: false, hasAttachments: false,
    });
    const result = await jobs.requeueFlagged("rev-1");
    expect(result).toMatchObject({ id: expect.any(String) });
    expect(store.getReview("rev-1")).toBeUndefined();
    if (!("id" in result)) return;
    expect(store.getJob(result.id)?.plan).toMatchObject({
      video: { kind: "size", targetBytes: 4_000 },
      reasons: ["Smaller encode after a missed size target."],
    });
    store.close();
  });

  it("dismisses the automatic suggestion when a custom plan is queued", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-custom-dismiss-"));
    const store = new Store(join(dir, "polisharr.db"));
    const instanceId = store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: null, enabled: true });
    const itemId = `${instanceId}:movie:10`;
    const sourcePath = join(dir, "movie.mkv");
    writeFileSync(sourcePath, "ORIGINAL");
    store.upsertItem({
      id: itemId, instanceId, arrId: 10, arrSeriesId: null, arrEpisodeFileId: null, type: "movie",
      title: "Film", showTitle: null, season: null, episode: null, episodeTitle: null, path: sourcePath,
      sizeBytes: 8, quality: "HD", resolution: "1080", profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
    });
    const report: InspectionReport = {
      sourceSig: `${sourcePath}|8`, sourceMethod: "ffprobe", listingState: "complete", durationSec: 60,
      sizeBytes: 8, sizePerHourGb: 1, videoCodec: "h264", width: 1920, height: 1080, bitDepth: 8, hdr: "none",
      audio: [], subtitles: [], hasChapters: false, hasAttachments: false,
    };
    store.saveInspection(itemId, report);
    store.saveSuggestion(itemId, {
      id: "sug-1",
      itemId,
      actions: ["transcode"],
      reasons: ["Bulk transcode."],
      warning: null,
      category: "movie1080p",
      estimatedSavingsBytes: 1,
      now: { codec: "h264", quality: "HD", sizeBytes: 8, sizePerHourGb: 1 },
      after: { codec: "hevc", quality: "HD", sizeBytes: 3, sizePerHourGb: 0.4 },
      dismissed: false,
      keepAudio: [],
      stripAudio: [],
      keepSubs: [],
      stripSubs: [],
    });
    const plan: ExecutablePlan = {
      origin: "custom", video: { kind: "copy" }, audio: [], subtitles: [], container: "mkv", writeMode: "sidecar",
      warning: null, reasons: ["Write Matroska."], estimatedOutputBytes: 3, category: "movie1080p",
    };
    let endOptimize: (error: Error) => void = () => undefined;
    const jobs = new JobService({
      store,
      optimizer: () => new Promise((_, reject) => { endOptimize = reject; }),
      hardware: async () => ({ backend: "none", cuda: false, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true }),
    });
    try {
      const queued = jobs.enqueueCustom(itemId, plan);
      expect("id" in queued).toBe(true);
      expect(store.openSuggestionForItem(itemId)).toBeUndefined();
      const { createLibraryReadModel } = await import("./library-read-model.ts");
      expect(createLibraryReadModel(store).item(itemId)?.reasons).toEqual(["Write Matroska."]);
      endOptimize(new Error("stop"));
      if ("id" in queued) await vi.waitFor(() => expect(["failed", "cancelled"]).toContain(store.getJob(queued.id)?.status));
    } finally {
      jobs.stop();
      store.close();
    }
  });

  it("cancels a direct write before replace and leaves the original", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-direct-cancel-"));
    const store = new Store(join(dir, "polisharr.db"));
    const instanceId = store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: null, enabled: true });
    const itemId = `${instanceId}:movie:10`;
    const sourcePath = join(dir, "movie.mkv");
    const sidecarPath = join(dir, "sidecar.mkv");
    store.saveSettings({ ...store.getSettings(), reviewPath: dir });
    writeFileSync(sourcePath, "ORIGINAL");
    store.upsertItem({
      id: itemId, instanceId, arrId: 10, arrSeriesId: null, arrEpisodeFileId: null, type: "movie",
      title: "Film", showTitle: null, season: null, episode: null, episodeTitle: null, path: sourcePath,
      sizeBytes: 8, quality: "HD", resolution: "1080", profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
    });
    const report: InspectionReport = {
      sourceSig: `${sourcePath}|8`, sourceMethod: "ffprobe", listingState: "complete", durationSec: 60,
      sizeBytes: 8, sizePerHourGb: 1, videoCodec: "h264", width: 1920, height: 1080, bitDepth: 8, hdr: "none",
      audio: [], subtitles: [], hasChapters: false, hasAttachments: false,
    };
    store.saveInspection(itemId, report);
    const plan: ExecutablePlan = {
      origin: "custom", video: { kind: "copy" }, audio: [], subtitles: [], container: "mkv", writeMode: "direct",
      warning: null, reasons: ["Direct"], estimatedOutputBytes: 3, category: "movie1080p",
    };
    let promoteCalled = false;
    const jobs = new JobService({
      store,
      optimizer: async () => {
        writeFileSync(sidecarPath, "NEW");
        const queued = store.listJobs()[0];
        if (queued) jobs.cancel(queued.id);
        return { sidecarPath, output: { ...report, sizeBytes: 3 } };
      },
      hardware: async () => ({ backend: "none", cuda: false, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true }),
      promote: async () => {
        promoteCalled = true;
        return { replaced: true, destPath: sourcePath, savedBytes: 5, warning: null, error: null };
      },
    });
    jobs.start();
    try {
      const queued = jobs.enqueueCustom(itemId, plan);
      expect("id" in queued).toBe(true);
      if (!("id" in queued)) return;
      await vi.waitFor(() => expect(store.getJob(queued.id)?.status).toBe("cancelled"));
      expect(readFileSync(sourcePath, "utf8")).toBe("ORIGINAL");
      expect(existsSync(sidecarPath)).toBe(false);
      expect(promoteCalled).toBe(false);
      jobs.stop();
      await vi.waitFor(() => expect(store.getJob(queued.id)?.status).toBe("cancelled"));
    } finally {
      store.close();
    }
  });

  it("keeps a direct write that already replaced the library file if Cancel arrives late", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-direct-late-cancel-"));
    const store = new Store(join(dir, "polisharr.db"));
    const instanceId = store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: null, enabled: true });
    const itemId = `${instanceId}:movie:10`;
    const sourcePath = join(dir, "movie.mkv");
    const sidecarPath = join(dir, "sidecar.mkv");
    store.saveSettings({ ...store.getSettings(), reviewPath: dir });
    writeFileSync(sourcePath, "ORIGINAL");
    store.upsertItem({
      id: itemId, instanceId, arrId: 10, arrSeriesId: null, arrEpisodeFileId: null, type: "movie",
      title: "Film", showTitle: null, season: null, episode: null, episodeTitle: null, path: sourcePath,
      sizeBytes: 8, quality: "HD", resolution: "1080", profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
    });
    const report: InspectionReport = {
      sourceSig: `${sourcePath}|8`, sourceMethod: "ffprobe", listingState: "complete", durationSec: 60,
      sizeBytes: 8, sizePerHourGb: 1, videoCodec: "h264", width: 1920, height: 1080, bitDepth: 8, hdr: "none",
      audio: [], subtitles: [], hasChapters: false, hasAttachments: false,
    };
    store.saveInspection(itemId, report);
    const plan: ExecutablePlan = {
      origin: "custom", video: { kind: "copy" }, audio: [], subtitles: [], container: "mkv", writeMode: "direct",
      warning: null, reasons: ["Direct"], estimatedOutputBytes: 3, category: "movie1080p",
    };
    const jobs = new JobService({
      store,
      optimizer: async () => {
        writeFileSync(sidecarPath, "NEW");
        return { sidecarPath, output: { ...report, sizeBytes: 3 } };
      },
      hardware: async () => ({ backend: "none", cuda: false, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true }),
      promote: async (input) => {
        writeFileSync(input.item.path, "NEW");
        const queued = store.listJobs()[0];
        if (queued) jobs.cancel(queued.id);
        return { replaced: true, destPath: input.item.path, savedBytes: 5, warning: null, error: null };
      },
    });
    jobs.start();
    try {
      const queued = jobs.enqueueCustom(itemId, plan);
      expect("id" in queued).toBe(true);
      if (!("id" in queued)) return;
      await vi.waitFor(() => expect(readFileSync(sourcePath, "utf8")).toBe("NEW"));
      expect(store.getJob(queued.id)?.status).toBe("succeeded");
    } finally {
      jobs.stop();
      store.close();
    }
  });

  it("keeps the sidecar in Review when a direct write replace fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-direct-fail-"));
    const store = new Store(join(dir, "polisharr.db"));
    const instanceId = store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: null, enabled: true });
    const itemId = `${instanceId}:movie:10`;
    const sourcePath = join(dir, "movie.mkv");
    const sidecarPath = join(dir, "sidecar.mkv");
    store.saveSettings({ ...store.getSettings(), reviewPath: dir });
    writeFileSync(sourcePath, "ORIGINAL");
    store.upsertItem({
      id: itemId, instanceId, arrId: 10, arrSeriesId: null, arrEpisodeFileId: null, type: "movie",
      title: "Film", showTitle: null, season: null, episode: null, episodeTitle: null, path: sourcePath,
      sizeBytes: 8, quality: "HD", resolution: "1080", profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
    });
    const report: InspectionReport = {
      sourceSig: `${sourcePath}|8`, sourceMethod: "ffprobe", listingState: "complete", durationSec: 60,
      sizeBytes: 8, sizePerHourGb: 1, videoCodec: "h264", width: 1920, height: 1080, bitDepth: 8, hdr: "none",
      audio: [], subtitles: [], hasChapters: false, hasAttachments: false,
    };
    store.saveInspection(itemId, report);
    const plan: ExecutablePlan = {
      origin: "custom", video: { kind: "copy" }, audio: [], subtitles: [], container: "mkv", writeMode: "direct",
      warning: null, reasons: ["Direct"], estimatedOutputBytes: 3, category: "movie1080p",
    };
    const jobs = new JobService({
      store,
      optimizer: async () => {
        writeFileSync(sidecarPath, "NEW");
        return { sidecarPath, output: { ...report, sizeBytes: 3 } };
      },
      hardware: async () => ({ backend: "none", cuda: false, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true }),
      promote: async () => ({ replaced: false, destPath: sourcePath, savedBytes: 0, warning: null, error: "disk full" }),
    });
    jobs.start();
    try {
      const queued = jobs.enqueueCustom(itemId, plan);
      expect("id" in queued).toBe(true);
      if (!("id" in queued)) return;
      await vi.waitFor(() => expect(store.listReviews()[0]?.error).toBe("disk full"));
      expect(store.getJob(queued.id)?.status).toBe("succeeded");
      expect(readFileSync(sourcePath, "utf8")).toBe("ORIGINAL");
      expect(existsSync(sidecarPath)).toBe(true);
      expect(store.listReviews()[0]?.status).toBe("pending");
    } finally {
      jobs.stop();
      store.close();
    }
  });

  it("uses Direct write from Settings when a waiting bulk job starts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-house-write-"));
    const store = new Store(join(dir, "polisharr.db"));
    const instanceId = store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: null, enabled: true });
    const itemId = `${instanceId}:movie:10`;
    const sourcePath = join(dir, "movie.mkv");
    const sidecarPath = join(dir, "sidecar.mkv");
    writeFileSync(sourcePath, "ORIGINAL");
    store.saveSettings({
      ...store.getSettings(),
      reviewPath: dir,
      writeMode: "sidecar",
      offPeakEnabled: true,
      offPeakStart: "00:00",
      offPeakEnd: "00:00",
    });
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
      sizeBytes: 8,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    const report: InspectionReport = {
      sourceSig: `${sourcePath}|8`,
      sourceMethod: "ffprobe",
      listingState: "complete",
      durationSec: 60,
      sizeBytes: 8,
      sizePerHourGb: 1,
      videoCodec: "hevc",
      width: 1920,
      height: 1080,
      bitDepth: 8,
      hdr: "none",
      audio: [],
      subtitles: [],
      hasChapters: false,
      hasAttachments: false,
    };
    store.saveInspection(itemId, report);
    const jobs = new JobService({
      store,
      optimizer: async () => {
        writeFileSync(sidecarPath, "NEW");
        return { sidecarPath, output: { ...report, sizeBytes: 3 } };
      },
      hardware: async () => ({ backend: "none", cuda: false, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true }),
    });
    const queued = jobs.enqueue(itemId, {
      id: "s1",
      itemId,
      actions: ["tracks"],
      reasons: ["Drop extra languages."],
      warning: null,
      category: "movie1080p",
      estimatedSavingsBytes: null,
      now: { codec: "hevc", quality: "HD", sizeBytes: 8, sizePerHourGb: 1 },
      after: { codec: "hevc", quality: null, sizeBytes: null, sizePerHourGb: null },
      dismissed: false,
      keepAudio: [],
      stripAudio: [],
      keepSubs: [],
      stripSubs: [],
    });
    expect("id" in queued).toBe(true);
    if (!("id" in queued)) return;
    expect(store.getJob(queued.id)?.status).toBe("held");
    store.saveSettings({ ...store.getSettings(), writeMode: "direct", offPeakEnabled: false });
    jobs.start();
    try {
      if (!("id" in queued)) return;
      await vi.waitFor(() => expect(readFileSync(sourcePath, "utf8")).toBe("NEW"));
      expect(store.getJob(queued.id)?.status).toBe("succeeded");
      expect(store.listReviews()).toHaveLength(0);
    } finally {
      jobs.stop();
      store.close();
    }
  });
});

describe("remote worker complete", () => {
  it("replaces the library file on the master after a worker sidecar, without a worker .opt-old", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-remote-direct-"));
    const store = new Store(join(dir, "polisharr.db"));
    const instanceId = store.upsertInstance({
      kind: "radarr",
      name: "Radarr",
      url: "http://radarr",
      secret: "encrypted",
      enabled: true,
    });
    const itemId = `${instanceId}:movie:10`;
    const sourcePath = join(dir, "movie.mkv");
    writeFileSync(sourcePath, "ORIGINAL");
    store.saveSettings({ ...store.getSettings(), reviewPath: dir, writeMode: "direct", defaultEncodeNodeId: "worker-1" });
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
      sizeBytes: 8,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    const report: InspectionReport = {
      sourceSig: `${sourcePath}|8`,
      sourceMethod: "ffprobe",
      listingState: "complete",
      durationSec: 3600,
      sizeBytes: 8,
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
    store.saveInspection(itemId, report);
    const plan: ExecutablePlan = {
      origin: "custom",
      video: { kind: "copy" },
      audio: [],
      subtitles: [],
      container: "mkv",
      writeMode: "direct",
      warning: null,
      reasons: ["Direct"],
      estimatedOutputBytes: 3,
      category: "movie1080p",
    };
    const arrCalls: string[] = [];
    const jobs = new JobService({
      store,
      optimizer: async () => {
        throw new Error("The master must not encode a job assigned to a worker.");
      },
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "key",
      fetch: (async (url) => {
        arrCalls.push(String(url));
        return new Response("{}", { status: 201 });
      }) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true }),
    });
    const queued = jobs.enqueueCustom(itemId, plan, { assignedNodeId: "worker-1" });
    expect("id" in queued).toBe(true);
    if (!("id" in queued)) return;
    expect(store.getJob(queued.id)).toMatchObject({ status: "queued", assignedNodeId: "worker-1", writeMode: "direct" });
    const claimed = jobs.claimForNode("worker-1", 1);
    expect(claimed).toHaveLength(1);
    expect(readFileSync(sourcePath, "utf8")).toBe("ORIGINAL");
    const sidecarPath = claimed[0]!.outputPath;
    writeFileSync(sidecarPath, "NEW");
    const done = await jobs.completeRemote(queued.id, claimed[0]!.leaseToken, sidecarPath, {
      ...report,
      videoCodec: "hevc",
      videoEncoded: true,
      sizeBytes: 3,
    });
    expect(done).toEqual({ ok: true });
    expect(store.getJob(queued.id)?.status).toBe("succeeded");
    await vi.waitFor(() => expect(readFileSync(sourcePath, "utf8")).toBe("NEW"));
    expect(existsSync(`${sourcePath}.opt-old`)).toBe(false);
    expect(store.listReviews()).toHaveLength(0);
    expect(store.historyPage(0, 1).items[0]?.comparison?.after).toMatchObject({ codec: "hevc", videoEncoded: true });
    expect(arrCalls.some((url) => url.includes("/command") || url.includes("/refresh") || url.includes("/movie"))).toBe(true);
    store.close();
  });

  it("queues a sidecar on the house encode node even when Settings write mode is Direct write", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-auto-sidecar-"));
    const store = new Store(join(dir, "polisharr.db"));
    const instanceId = store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: null, enabled: true });
    const itemId = `${instanceId}:movie:10`;
    store.saveSettings({
      ...store.getSettings(),
      reviewPath: dir,
      writeMode: "direct",
      languageConfirmed: true,
      defaultEncodeNodeId: "worker-1",
    });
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
    store.upsertItem({
      id: itemId, instanceId, arrId: 10, arrSeriesId: null, arrEpisodeFileId: null, type: "movie",
      title: "Film", showTitle: null, season: null, episode: null, episodeTitle: null, path: join(dir, "movie.mkv"),
      sizeBytes: 8, quality: "HD", resolution: "1080", profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
    });
    const jobs = new JobService({
      store,
      optimizer: async () => {
        throw new Error("Auto-queue must not start encode in this test.");
      },
      hardware: async () => ({ backend: "none", cuda: false, vaapi: false, av1: false, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true }),
    });
    const queued = jobs.enqueue(itemId, {
      id: "s1",
      itemId,
      actions: ["tracks"],
      reasons: ["Drop extra languages."],
      warning: null,
      category: "movie1080p",
      estimatedSavingsBytes: null,
      now: { codec: "hevc", quality: "HD", sizeBytes: 8, sizePerHourGb: 1 },
      after: { codec: "hevc", quality: null, sizeBytes: null, sizePerHourGb: null },
      dismissed: false,
      keepAudio: [],
      stripAudio: [],
      keepSubs: [],
      stripSubs: [],
    }, { writeMode: "sidecar" });
    expect("id" in queued).toBe(true);
    if (!("id" in queued)) return;
    expect(store.getJob(queued.id)).toMatchObject({
      writeMode: "sidecar",
      assignedNodeId: "worker-1",
      status: "queued",
    });
    store.close();
  });

  it("leaves Any open node jobs unassigned and Move to an open node pins the idle GPU", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-open-node-"));
    const store = new Store(join(dir, "polisharr.db"));
    const now = 50_000;
    store.upsertNode({
      id: "5090", name: "5090", role: "worker", lastSeen: now,
      hardware: { backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null },
      concurrency: 2, enabled: true, version: "1", currentJobId: null,
    });
    store.upsertNode({
      id: "mac", name: "MacBook Pro", role: "worker", lastSeen: now,
      hardware: { backend: "videotoolbox", cuda: false, vaapi: false, videotoolbox: true, av1: false, reason: null },
      concurrency: 4, enabled: true, version: "1", currentJobId: null,
    });
    store.saveSettings({ ...store.getSettings(), reviewPath: dir, defaultEncodeNodeId: "any" });
    const instanceId = store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: null, enabled: true });
    const itemId = `${instanceId}:movie:1`;
    store.upsertItem({
      id: itemId, instanceId, arrId: 1, arrSeriesId: null, arrEpisodeFileId: null, type: "movie",
      title: "Film", showTitle: null, season: null, episode: null, episodeTitle: null, path: join(dir, "movie.mkv"),
      sizeBytes: 8, quality: "HD", resolution: "1080", profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
    });
    const jobs = new JobService({
      store,
      optimizer: async () => {
        throw new Error("must not encode");
      },
      clock: () => now,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null }),
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true }),
    });
    const plan = {
      origin: "custom" as const,
      video: { kind: "size" as const, codec: "hevc" as const, targetBytes: 1, downscale1080p: false, bitDepth: 8 },
      audio: [],
      subtitles: [],
      container: "mkv" as const,
      writeMode: "sidecar" as const,
      warning: null,
      reasons: ["Smaller encode."],
      estimatedOutputBytes: 1,
      category: "movie1080p" as const,
    };
    expect(jobs.assignedNodeId("any")).toBeNull();
    store.insertJob({
      id: "waiting", itemId, suggestionId: null, status: "queued", phase: "queued", progress: 0,
      error: null, warning: null, runNow: false, createdAt: 2, writeMode: "sidecar", assignedNodeId: null, plan,
    });
    store.insertJob({
      id: "busy", itemId: "other", suggestionId: null, status: "running", phase: "transcoding", progress: 0.4,
      error: null, warning: null, runNow: false, createdAt: 1, writeMode: "sidecar", assignedNodeId: "5090",
      plan: { origin: "bulk", video: { kind: "copy" }, audio: [], subtitles: [], container: "mkv", writeMode: "sidecar", warning: null, reasons: [], estimatedOutputBytes: null, category: "movie1080p" },
    });
    store.updateJob("busy", { nodeId: "5090" });
    const moved = jobs.moveToOpenNode("waiting");
    expect(moved).toMatchObject({ ok: true, nodeId: "mac", nodeName: "MacBook Pro" });
    expect(store.getJob("waiting")?.assignedNodeId).toBe("mac");
    store.close();
  });

  it("pins Any open node jobs to the least-loaded capable GPU at enqueue", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-least-loaded-"));
    const store = new Store(join(dir, "polisharr.db"));
    const now = 80_000;
    const hardware = { backend: "cuda" as const, cuda: true, vaapi: false, av1: false, reason: null };
    store.upsertNode({
      id: "5090", name: "5090", role: "worker", lastSeen: now, hardware, concurrency: 10, enabled: true, version: "1", currentJobId: null,
    });
    store.upsertNode({
      id: "4070", name: "4070", role: "worker", lastSeen: now, hardware, concurrency: 6, enabled: true, version: "1", currentJobId: null,
    });
    store.upsertNode({
      id: store.localNodeId(), name: "master", role: "master", lastSeen: now,
      hardware: { backend: "none", cuda: false, vaapi: false, av1: false, reason: null },
      concurrency: 1, enabled: false, version: "1", currentJobId: null,
    });
    store.saveSettings({ ...store.getSettings(), reviewPath: dir, defaultEncodeNodeId: "any" });
    const instanceId = store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: null, enabled: true });
    const item = (arrId: number) => {
      const id = `${instanceId}:movie:${arrId}`;
      store.upsertItem({
        id, instanceId, arrId, arrSeriesId: null, arrEpisodeFileId: null, type: "movie",
        title: `Film ${arrId}`, showTitle: null, season: null, episode: null, episodeTitle: null, path: join(dir, `movie-${arrId}.mkv`),
        sizeBytes: 8, quality: "HD", resolution: "1080", profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
      });
      return id;
    };
    const jobs = new JobService({
      store,
      optimizer: async () => {
        throw new Error("must not encode");
      },
      clock: () => now,
      hardware: async () => hardware,
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true }),
    });
    const plan = {
      origin: "custom" as const,
      video: { kind: "copy" as const },
      audio: [],
      subtitles: [],
      container: "mkv" as const,
      writeMode: "sidecar" as const,
      warning: null,
      reasons: ["Drop extra languages."],
      estimatedOutputBytes: 1,
      category: "movie1080p" as const,
    };
    const first = jobs.enqueueCustom(item(1), plan, { assignedNodeId: "any" });
    const second = jobs.enqueueCustom(item(2), plan, { assignedNodeId: "any" });
    const pinned = jobs.enqueueCustom(item(3), plan, { assignedNodeId: "4070" });
    expect("id" in first && "id" in second && "id" in pinned).toBe(true);
    if (!("id" in first) || !("id" in second) || !("id" in pinned)) return;
    expect(store.getJob(first.id)?.assignedNodeId).toBe("5090");
    expect(store.getJob(second.id)?.assignedNodeId).toBe("4070");
    expect(store.getJob(pinned.id)?.assignedNodeId).toBe("4070");
    store.close();
  });
});

describe("truncated source file error", () => {
  it("refuses another queue and keeps the short-copy error after the worker reports it", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-truncated-job-"));
    const store = new Store(join(dir, "polisharr.db"));
    const now = 90_000;
    const hardware = { backend: "cuda" as const, cuda: true, vaapi: false, av1: false, reason: null };
    store.upsertNode({
      id: "4070", name: "4070", role: "worker", lastSeen: now, hardware, concurrency: 1, enabled: true, version: "1", currentJobId: null,
    });
    store.saveSettings({ ...store.getSettings(), reviewPath: dir, offPeakEnabled: false, defaultEncodeNodeId: "4070" });
    const instanceId = store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: null, enabled: true });
    const itemId = `${instanceId}:movie:396`;
    const path = join(dir, "crystal-skull.mkv");
    store.upsertItem({
      id: itemId, instanceId, arrId: 396, arrSeriesId: null, arrEpisodeFileId: null, type: "movie",
      title: "Indiana Jones and the Kingdom of the Crystal Skull", showTitle: null, season: null, episode: null, episodeTitle: null,
      path, sizeBytes: 8, quality: "HD", resolution: "1080", profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
    });
    const jobs = new JobService({
      store,
      optimizer: async () => {
        throw new Error("must not encode");
      },
      clock: () => now,
      hardware: async () => hardware,
      tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", mkvmerge: "mkvmerge" },
      decrypt: () => "",
      fetch: (async () => new Response("{}")) as typeof fetch,
      reinspectChangedItem: async () => ({ ok: true }),
    });
    const suggestion = {
      id: "s1",
      itemId,
      actions: ["add_stereo" as const],
      reasons: ["Add stereo."],
      warning: null,
      category: "movie1080p" as const,
      estimatedSavingsBytes: null,
      now: { codec: "hevc", quality: "HD", sizeBytes: 8, sizePerHourGb: 1 },
      after: { codec: "hevc", quality: null, sizeBytes: null, sizePerHourGb: null },
      dismissed: false,
      keepAudio: [1],
      stripAudio: [],
      keepSubs: [],
      stripSubs: [],
    };
    const queued = jobs.enqueue(itemId, suggestion, { writeMode: "sidecar", assignedNodeId: "4070" });
    expect("id" in queued).toBe(true);
    if (!("id" in queued)) return;
    const claimed = store.claimQueuedJobs("4070", 1, now, 60_000);
    expect(claimed).toHaveLength(1);
    const message = "The source file ends at 48 minutes. Polisharr's inspection says this title is 126 minutes. Polisharr did not offer this short copy for review.";
    expect(jobs.failRemote(queued.id, claimed[0]!.leaseToken, message)).toEqual({ ok: true });
    expect(store.getJob(queued.id)?.error).toBe(message);
    expect(store.historyPage(0, 1).items[0]).toMatchObject({ outcome: "failed", bytesSaved: 0, error: message });
    expect(store.fileErrorReason(path)).toBe(message);
    expect(jobs.enqueue(itemId, suggestion, { writeMode: "sidecar" })).toEqual({ error: message, status: 409 });
    store.close();
  });
});

