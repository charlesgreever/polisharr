import Database from "better-sqlite3";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "./store.ts";
import type { Suggestion } from "./types.ts";

describe("store schema migration", () => {
  const stores: Store[] = [];
  afterEach(() => {
    for (const store of stores) store.close();
    stores.length = 0;
  });

  it("corrects old zero savings only for replacements with measured growth", () => {
    const path = join(mkdtempSync(join(tmpdir(), "opt-signed-savings-")), "polisharr.db");
    const previous = new Store(path);
    const frame = { codec: "hevc", durationSec: 60, sizePerHourGb: 1, quality: "HD", tracks: "" };
    previous.addHistory("larger", "kept", 0, 20, {
      comparison: { flagReason: null, before: { ...frame, sizeBytes: 90 }, after: { ...frame, sizeBytes: 100 } },
    });
    previous.addHistory("unknown", "kept", 0, 10);
    previous.close();
    const migrated = new Store(path);
    stores.push(migrated);
    expect(migrated.savings()).toEqual({ filesOptimized: 2, spaceSavedBytes: -10 });
    expect(migrated.historyPage(0, 2).items.map((row) => row.bytesSaved)).toEqual([-10, 0]);
  });

  it("recovers only unique older replacements without using the current file or changing totals", () => {
    const path = join(mkdtempSync(join(tmpdir(), "opt-old-keeps-")), "polisharr.db");
    const store = new Store(path);
    stores.push(store);
    const legacy = new Database(path);
    const job = "37a311e7-a9e4-4347-a2a2-6d9237a66cdd";
    store.insertJob({
      id: job, itemId: "movie", suggestionId: null, status: "succeeded", phase: "idle",
      progress: 1, error: null, warning: null, runNow: false, createdAt: 50, plan: {},
    });
    store.updateJob(job, { sourceRevision: { canonicalPath: "/private/file.mp4", sizeBytes: 90, mtimeMs: 15, fileId: "1" } });
    const keep = legacy.prepare("INSERT INTO kept_events (sidecar_path, review_id, item_id, bytes_saved, created_at) VALUES (?, ?, 'movie', ?, ?)");
    keep.run(`/private/first-${job}.mkv`, "one", 30, 100);
    store.addHistory("movie", "kept", 30, 113);
    store.addHistory("movie", "kept", 30, 2000);
    store.addHistory("movie", "discarded", 0, 2001);
    store.clearFinishedJobs();
    const initial = store.historyPage(2, 1).items[0];
    expect(initial?.recovered).toEqual({ beforeBytes: 90, afterBytes: 60, beforeContainer: "MP4", afterContainer: "MKV" });
    expect(JSON.stringify(initial)).not.toContain("private");
    expect(store.historyPage(0, 2).items.every((row) => !row.recovered)).toBe(true);
    expect(store.historyPage(2, 1, { summary: true }).items[0]?.recovered).toBeUndefined();
    expect(store.savings()).toEqual({ filesOptimized: 2, spaceSavedBytes: 60 });

    store.addHistory("movie", "kept", 30, 114);
    expect(store.historyPage(3, 1).items[0]?.recovered).toBeUndefined();
    keep.run(`/private/zero-${job}.mkv`, "two", 0, 3000);
    store.addHistory("movie", "kept", 0, 3000);
    expect(store.historyPage(0, 1).items[0]?.recovered?.beforeBytes).toBe(90);
    expect(store.historyPage(0, 1).items[0]?.recovered?.afterBytes).toBeUndefined();
    keep.run(`/private/another-${job}.mkv`, "three", 0, 2999);
    expect(store.historyPage(0, 1).items[0]?.recovered).toBeUndefined();
    keep.run(`/private/impossible-${job}.mkv`, "four", 101, 5000);
    store.addHistory("movie", "kept", 101, 5000);
    expect(store.historyPage(0, 1).items[0]?.recovered).toBeUndefined();
    legacy.close();
  });

  it("groups daily and weekly activity at UTC boundaries and ignores future events", () => {
    const store = new Store(":memory:");
    stores.push(store);
    const today = Date.UTC(2026, 11, 14);
    store.addHistory("one", "kept", 100, today - 1);
    store.addHistory("two", "kept", 40, today);
    store.addHistory("three", "kept", 0, today + 1);
    store.addHistory("four", "discarded", 500, today + 1);
    store.addHistory("future", "kept", 10, today + 2);
    const activity = store.activityWindow(today + 1);
    expect(activity.activityByDay).toHaveLength(30);
    expect(activity.activityByDay.at(-1)).toMatchObject({ dayStart: today, bytesSaved: 40, outcomes: { kept: 2, discarded: 1 } });
    expect(activity.activityByDay.at(-2)?.bytesSaved).toBe(100);
    expect(activity.savingsByWeek.at(-1)).toEqual({ weekStart: today, files: 2, bytesSaved: 40 });
    expect(activity.savingsByWeek.at(-2)?.files).toBe(1);
    expect(activity.outcomes.kept).toBe(3);
  });

  it("adds a missing jobs.position column on an existing database", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-schema-"));
    const path = join(dir, "polisharr.db");
    const legacy = new Database(path);
    legacy.exec(`
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        suggestion_id TEXT,
        status TEXT NOT NULL,
        phase TEXT NOT NULL,
        progress REAL NOT NULL DEFAULT 0,
        error TEXT,
        warning TEXT,
        run_now INTEGER NOT NULL DEFAULT 0,
        plan TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    legacy
      .prepare(
        "INSERT INTO jobs (id, item_id, suggestion_id, status, phase, progress, error, warning, run_now, plan, created_at) VALUES (?, ?, NULL, 'queued', 'queued', 0, NULL, NULL, 0, '{}', 1)",
      )
      .run("job-1", "item-1");
    legacy.close();

    const store = new Store(path);
    stores.push(store);
    const jobs = store.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.id).toBe("job-1");
  });

  it("searches existing titles after migration and remembers dismissals after restart", () => {
    const path = join(mkdtempSync(join(tmpdir(), "opt-search-")), "polisharr.db");
    const initial = new Store(path);
    const instanceId = initial.upsertInstance({ kind: "radarr", name: "Films", url: "http://radarr", enabled: true });
    initial.close();
    const legacy = new Database(path);
    legacy.exec("ALTER TABLE library_items DROP COLUMN search_text");
    const add = legacy.prepare(
      "INSERT INTO library_items (id, instance_id, arr_id, type, title, path, size_bytes) VALUES (?, ?, ?, 'movie', ?, ?, 42)",
    );
    legacy.transaction(() => {
      for (let i = 1; i <= 501; i++) add.run(`m${i}`, instanceId, i, `Title ${i}`, `/movies/${i}.mkv`);
    })();
    legacy.close();

    const migrated = new Store(path);
    expect(migrated.searchTitles("films title 501", 20)).toMatchObject([{ itemId: "m501" }]);
    const suggestion: Suggestion = {
      id: "s1", itemId: "m501", actions: ["tracks"], reasons: [], warning: null, category: "movie1080p",
      estimatedSavingsBytes: null, dismissed: false, keepAudio: [1], stripAudio: [2], keepSubs: [], stripSubs: [],
      now: { codec: "hevc", quality: "HD", sizeBytes: 42, sizePerHourGb: 1 },
      after: { codec: "hevc", quality: null, sizeBytes: null, sizePerHourGb: null },
    };
    migrated.saveSuggestion("m501", suggestion);
    migrated.dismissSuggestion("s1");
    migrated.close();

    const reopened = new Store(path);
    stores.push(reopened);
    reopened.saveSuggestion("m501", { ...suggestion, id: "s2" });
    expect(reopened.openSuggestionForItem("m501")).toBeUndefined();
    expect(reopened.searchTitles("501", 20)).toMatchObject([{ itemId: "m501" }]);
  });

  it("defaults an existing settings row to sidecar write mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-settings-"));
    const path = join(dir, "polisharr.db");
    const store = new Store(path);
    stores.push(store);
    store.saveSettings({
      ...store.getSettings(),
      preferredLanguage: "eng",
      languageConfirmed: true,
      reviewPath: "/review",
    });
    const reopened = new Store(path);
    stores.push(reopened);
    expect(reopened.getSettings().writeMode).toBe("sidecar");
    reopened.saveSettings({ ...reopened.getSettings(), writeMode: "direct" });
    const again = new Store(path);
    stores.push(again);
    expect(again.getSettings().writeMode).toBe("direct");
  });

  it("persists this machine as a cluster node across reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-nodes-"));
    const path = join(dir, "polisharr.db");
    const store = new Store(path);
    stores.push(store);
    const id = store.localNodeId();
    store.upsertNode({
      id,
      name: "homeserver",
      role: "standalone",
      lastSeen: 1,
      hardware: { backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null },
      concurrency: 2,
      enabled: true,
      version: "0.0.0",
      currentJobId: null,
    });
    const reopened = new Store(path);
    stores.push(reopened);
    expect(reopened.localNodeId()).toBe(id);
    expect(reopened.listNodes()).toEqual([
      {
        id,
        name: "homeserver",
        role: "standalone",
        lastSeen: 1,
        hardware: { backend: "cuda", cuda: true, vaapi: false, videotoolbox: false, av1: true, reason: null, vaapiDevice: undefined, gpuName: undefined, qsv: false },
        concurrency: 2,
        enabled: true,
        version: "0.0.0",
        ffmpegVersion: "",
        currentJobId: null,
        preview: null,
      },
    ]);
  });

  it("fills missing automatic suggestion defaults from older settings", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-suggestion-settings-"));
    const path = join(dir, "polisharr.db");
    const store = new Store(path);
    stores.push(store);
    store.db
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('app', ?)")
      .run(JSON.stringify({ suggestionDefaults: { addStereo: false } }));

    expect(store.getSettings().suggestionDefaults).toEqual({
      removeNonPreferredSubtitles: true,
      removeNonPreferredAudio: true,
      removeCommentary: false,
      addStereo: false,
      transcodeToSizeCap: true,
      transcodeBelowHevc: false,
      convertMp4ToMkv: false,
      convertIsoToMkv: false,
      searchPreferredLanguage: false,
      queueNewImports: false,
      identifyUnknownLanguages: false,
    });
  });

  it("falls back to defaults when the persisted Settings JSON is corrupt", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-corrupt-settings-")), "polisharr.db"));
    stores.push(store);
    store.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('app', ?)").run("{broken");
    expect(store.getSettings()).toMatchObject({
      writeMode: "sidecar",
      concurrency: 1,
      movieVideoTarget: "hevc",
      tvVideoTarget: "hevc",
    });
  });

  it("defaults profile auto-assign on for existing installs and persists an opt-out", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-profile-settings-"));
    const path = join(dir, "polisharr.db");
    const store = new Store(path);
    stores.push(store);
    expect(store.getSettings().profileAutoAssign).toBe(true);
    store.saveSettings({ ...store.getSettings(), profileAutoAssign: false });

    const reopened = new Store(path);
    stores.push(reopened);
    expect(reopened.getSettings().profileAutoAssign).toBe(false);
  });

  it("persists a custom executable plan, write mode, and promote error", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-job-plan-"));
    const path = join(dir, "polisharr.db");
    const store = new Store(path);
    stores.push(store);
    store.insertJob({
      id: "job-custom",
      itemId: "item-1",
      suggestionId: null,
      status: "queued",
      phase: "queued",
      progress: 0,
      error: null,
      warning: null,
      runNow: false,
      createdAt: 1,
      writeMode: "direct",
      promoteError: null,
      plan: {
        origin: "custom",
        video: { kind: "copy" },
        audio: [{ op: "keep", index: 1 }],
        subtitles: [{ op: "remove", index: 2 }],
        container: "mkv",
        writeMode: "direct",
        warning: null,
        reasons: ["Drop Spanish subtitles."],
        estimatedOutputBytes: null,
        category: "movie1080p",
      },
    });
    store.updateJob("job-custom", { promoteError: "Radarr rejected the profile assign." });
    const loaded = store.getJob("job-custom");
    expect(loaded?.suggestionId).toBeNull();
    expect(loaded?.writeMode).toBe("direct");
    expect(loaded?.promoteError).toBe("Radarr rejected the profile assign.");
    expect((loaded?.plan as { origin?: string }).origin).toBe("custom");
  });

  it("lists running and waiting jobs before finished jobs on the first Queue page", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-queue-order-")), "polisharr.db"));
    stores.push(store);
    const plan = {
      origin: "bulk" as const,
      video: { kind: "copy" as const },
      audio: [],
      subtitles: [],
      container: "mkv" as const,
      writeMode: "sidecar" as const,
      warning: null,
      reasons: [],
      estimatedOutputBytes: null,
      category: "movie1080p" as const,
    };
    const row = (id: string, status: "succeeded" | "running" | "queued", position: number) => ({
      id,
      itemId: id,
      suggestionId: null,
      status,
      phase: status === "running" ? "transcoding" as const : status === "queued" ? "queued" as const : "idle" as const,
      progress: status === "running" ? 0.4 : 0,
      error: null,
      warning: null,
      runNow: false,
      position,
      createdAt: position,
      writeMode: "sidecar" as const,
      plan,
    });
    for (let index = 1; index <= 55; index += 1) {
      store.insertJob(row(`job-done-${index}`, "succeeded", index));
    }
    store.insertJob(row("job-run", "running", 56));
    store.insertJob(row("job-wait", "queued", 57));

    const first = store.jobPage(0, 50);
    expect(first.items[0]?.id).toBe("job-run");
    expect(first.items[1]?.id).toBe("job-wait");
    expect(first.items[2]?.id).toBe("job-done-55");
    expect(first.items[2]?.finishedAt).toBe(55);
    expect(first.finishedCount).toBe(55);
    expect(first.total).toBe(57);
    expect(store.listJobs()[0]?.id).toBe("job-done-1");
  });

  it("drops finished job logs when the database opens again", () => {
    const path = join(mkdtempSync(join(tmpdir(), "opt-log-")), "polisharr.db");
    const first = new Store(path);
    first.insertJob({
      id: "done",
      itemId: "item",
      suggestionId: null,
      status: "succeeded",
      phase: "idle",
      progress: 1,
      error: null,
      warning: null,
      runNow: false,
      createdAt: 1,
      plan: {},
    });
    first.insertJob({
      id: "run",
      itemId: "item",
      suggestionId: null,
      status: "running",
      phase: "transcoding",
      progress: 0.2,
      error: null,
      warning: null,
      runNow: false,
      createdAt: 2,
      plan: {},
    });
    first.appendJobLog("done", "finished ffmpeg log");
    first.appendJobLog("run", "still encoding");
    first.close();
    const second = new Store(path);
    stores.push(second);
    expect(second.jobLog("done")).toBe("");
    expect(second.jobLog("run")).toBe("still encoding");
  });

  it("counts running jobs in queueActive so a processing file is not hidden", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-work-")), "polisharr.db"));
    stores.push(store);
    const plan = {
      origin: "bulk" as const,
      video: { kind: "copy" as const },
      audio: [],
      subtitles: [],
      container: "mkv" as const,
      writeMode: "sidecar" as const,
      warning: null,
      reasons: [],
      estimatedOutputBytes: null,
      category: "movie1080p" as const,
    };
    store.insertJob({
      id: "job-wait", itemId: "item-1", suggestionId: null, status: "queued", phase: "queued",
      progress: 0, error: null, warning: null, runNow: false, createdAt: 1, writeMode: "sidecar", plan,
    });
    store.insertJob({
      id: "job-run", itemId: "item-2", suggestionId: null, status: "running", phase: "transcoding",
      progress: 0.4, error: null, warning: null, runNow: false, createdAt: 2, writeMode: "sidecar", plan,
    });
    expect(store.workSummary()).toMatchObject({ queued: 1, queueActive: 2 });
  });

  it("splits open suggestions into movie and series counts that add up", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-work-sugs-")), "polisharr.db"));
    stores.push(store);
    const radarr = store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: null, enabled: true });
    const sonarr = store.upsertInstance({ kind: "sonarr", name: "Sonarr", url: "http://sonarr", secret: null, enabled: true });
    store.upsertItem({
      id: `${radarr}:movie:1`, instanceId: radarr, arrId: 1, arrSeriesId: null, arrEpisodeFileId: null, type: "movie",
      title: "Film", showTitle: null, season: null, episode: null, episodeTitle: null, path: "/movies/film.mkv",
      sizeBytes: 1, quality: "HD", resolution: "1080", profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
    });
    store.upsertItem({
      id: `${sonarr}:episode:1`, instanceId: sonarr, arrId: 1, arrSeriesId: 9, arrEpisodeFileId: 1, type: "episode",
      title: "Pilot", showTitle: "Show", season: 1, episode: 1, episodeTitle: "Pilot", path: "/tv/show.mkv",
      sizeBytes: 1, quality: "HD", resolution: "1080", profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
    });
    const suggestion = {
      actions: ["tracks"] as Suggestion["actions"],
      reasons: ["Drop extra languages."],
      warning: null,
      category: "movie1080p" as const,
      estimatedSavingsBytes: null,
      now: { codec: "hevc", quality: "HD", sizeBytes: 1, sizePerHourGb: 1 },
      after: { codec: "hevc", quality: null, sizeBytes: null, sizePerHourGb: null },
      dismissed: false,
      keepAudio: [1],
      stripAudio: [2],
      keepSubs: [],
      stripSubs: [],
    };
    store.saveSuggestion(`${radarr}:movie:1`, { ...suggestion, id: "s-movie", itemId: `${radarr}:movie:1` });
    store.saveSuggestion(`${sonarr}:episode:1`, { ...suggestion, id: "s-ep", itemId: `${sonarr}:episode:1`, category: "tv1080p" });
    const work = store.workSummary();
    expect(work.movieSuggestions).toBe(1);
    expect(work.seriesSuggestions).toBe(1);
    expect(work.suggestions).toBe(2);
    expect(work.movieSuggestions + work.seriesSuggestions).toBe(work.suggestions);
  });

  it("lists running titles and waiting counts per encode node", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-node-act-")), "polisharr.db"));
    stores.push(store);
    const plan = {
      origin: "bulk" as const, video: { kind: "copy" as const }, audio: [], subtitles: [], container: "mkv" as const,
      writeMode: "sidecar" as const, warning: null, reasons: [], estimatedOutputBytes: null, category: "movie1080p" as const,
    };
    const node = (id: string, name: string) => store.upsertNode({
      id, name, role: "worker", lastSeen: 1, hardware: { backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null },
      concurrency: 2, enabled: true, version: "1", currentJobId: null,
    });
    node("gpu-a", "5090");
    node("gpu-b", "MacBook Pro");
    store.insertJob({
      id: "run-a", itemId: "item-a", suggestionId: null, status: "running", phase: "transcoding", progress: 0.4,
      error: null, warning: null, runNow: false, createdAt: 1, writeMode: "sidecar", plan, assignedNodeId: "gpu-a",
    });
    store.updateJob("run-a", { nodeId: "gpu-a" });
    store.insertJob({
      id: "wait-a", itemId: "item-b", suggestionId: null, status: "queued", phase: "queued", progress: 0,
      error: null, warning: null, runNow: false, createdAt: 2, writeMode: "sidecar", plan, assignedNodeId: "gpu-a",
    });
    store.insertJob({
      id: "run-b", itemId: "item-c", suggestionId: null, status: "running", phase: "muxing", progress: 0.2,
      error: null, warning: null, runNow: false, createdAt: 3, writeMode: "sidecar", plan, assignedNodeId: "gpu-b",
    });
    store.updateJob("run-b", { nodeId: "gpu-b" });
    const activity = store.nodeActivity();
    expect(activity.find((row) => row.id === "gpu-a")).toMatchObject({ running: 1, waiting: 1, name: "5090" });
    expect(activity.find((row) => row.id === "gpu-b")).toMatchObject({ running: 1, waiting: 0, name: "MacBook Pro" });
  });

  it("lets a free node claim an Any open node job and skips AV1 pool jobs it cannot encode", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-pool-claim-")), "polisharr.db"));
    stores.push(store);
    store.upsertNode({
      id: "intel", name: "deskmini", role: "worker", lastSeen: 1,
      hardware: { backend: "vaapi", cuda: false, vaapi: true, av1: false, reason: null },
      concurrency: 2, enabled: true, version: "1", currentJobId: null,
    });
    store.upsertNode({
      id: "5090", name: "5090", role: "worker", lastSeen: 1,
      hardware: { backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null },
      concurrency: 2, enabled: true, version: "1", currentJobId: null,
    });
    const copyPlan = {
      origin: "bulk" as const, video: { kind: "copy" as const }, audio: [], subtitles: [], container: "mkv" as const,
      writeMode: "sidecar" as const, warning: null, reasons: [], estimatedOutputBytes: null, category: "movie1080p" as const,
    };
    const av1Plan = {
      ...copyPlan,
      video: { kind: "size" as const, codec: "av1" as const, targetBytes: 1, downscale1080p: false, bitDepth: 8 },
    };
    store.insertJob({
      id: "pool-copy", itemId: "item-1", suggestionId: null, status: "queued", phase: "queued", progress: 0,
      error: null, warning: null, runNow: false, createdAt: 1, writeMode: "sidecar", plan: copyPlan, assignedNodeId: null,
    });
    store.insertJob({
      id: "pinned", itemId: "item-2", suggestionId: null, status: "queued", phase: "queued", progress: 0,
      error: null, warning: null, runNow: false, createdAt: 2, writeMode: "sidecar", plan: copyPlan, assignedNodeId: "5090",
    });
    store.insertJob({
      id: "pool-av1", itemId: "item-3", suggestionId: null, status: "queued", phase: "queued", progress: 0,
      error: null, warning: null, runNow: false, createdAt: 3, writeMode: "sidecar", plan: av1Plan, assignedNodeId: null,
    });
    const intel = store.claimQueuedJobs("intel", 2, 1_000, 30_000);
    expect(intel.map((job) => job.id)).toEqual(["pool-copy"]);
    expect(store.getJob("pinned")?.status).toBe("queued");
    expect(store.getJob("pool-av1")?.status).toBe("queued");
    const gpu = store.claimQueuedJobs("5090", 2, 1_000, 30_000);
    expect(gpu.map((job) => job.id).sort()).toEqual(["pinned", "pool-av1"]);
  });

  it("spreads leftover Any open node jobs across nodes instead of filling one GPU", () => {
    const hevc = { backend: "cuda" as const, cuda: true, vaapi: false, av1: false, reason: null };
    const av1 = { backend: "cuda" as const, cuda: true, vaapi: false, av1: true, reason: null };
    const hevcPlan = {
      origin: "bulk" as const, video: { kind: "size" as const, codec: "hevc" as const, targetBytes: 1, downscale1080p: false, bitDepth: 8 },
      audio: [], subtitles: [], container: "mkv" as const, writeMode: "sidecar" as const, warning: null, reasons: [],
      estimatedOutputBytes: null, category: "movie1080p" as const,
    };
    const av1Plan = { ...hevcPlan, video: { ...hevcPlan.video, codec: "av1" as const } };
    const cluster = (path: string) => {
      const store = new Store(join(mkdtempSync(join(tmpdir(), path)), "polisharr.db"));
      stores.push(store);
      const add = (id: string, name: string, concurrency: number, hardware = hevc) =>
        store.upsertNode({
          id, name, role: "worker", lastSeen: 1_000, hardware, concurrency, enabled: true, version: "1", currentJobId: null,
        });
      add("5090", "5090", 4, av1);
      add("mac", "MacBook Pro", 4);
      add("deskmini", "deskmini", 2);
      add("homeserver", "homeserver", 1);
      return store;
    };
    const poolJob = (store: Store, id: string, plan: typeof hevcPlan | typeof av1Plan = hevcPlan) =>
      store.insertJob({
        id, itemId: id, suggestionId: null, status: "queued", phase: "queued", progress: 0,
        error: null, warning: null, runNow: false, createdAt: 1, writeMode: "sidecar", plan, assignedNodeId: null,
      });
    const low = cluster("opt-spread-low-");
    for (let index = 1; index <= 5; index += 1) poolJob(low, `low-${index}`);
    expect(low.claimQueuedJobs("5090", 4, 1_000, 30_000).map((job) => job.id)).toEqual(["low-1"]);
    const deep = cluster("opt-spread-deep-");
    for (let index = 1; index <= 12; index += 1) poolJob(deep, `deep-${index}`);
    expect(deep.claimQueuedJobs("5090", 4, 1_000, 30_000)).toHaveLength(4);
    const av1Only = new Store(join(mkdtempSync(join(tmpdir(), "opt-spread-av1-")), "polisharr.db"));
    stores.push(av1Only);
    av1Only.upsertNode({
      id: "5090", name: "5090", role: "worker", lastSeen: 1_000, hardware: av1, concurrency: 4, enabled: true, version: "1", currentJobId: null,
    });
    av1Only.upsertNode({
      id: "intel", name: "deskmini", role: "worker", lastSeen: 1_000,
      hardware: { backend: "vaapi", cuda: false, vaapi: true, av1: false, reason: null },
      concurrency: 2, enabled: true, version: "1", currentJobId: null,
    });
    poolJob(av1Only, "av1-a", av1Plan);
    poolJob(av1Only, "av1-b", av1Plan);
    expect(av1Only.claimQueuedJobs("5090", 4, 1_000, 30_000).map((job) => job.id).sort()).toEqual(["av1-a", "av1-b"]);
    expect(av1Only.claimQueuedJobs("intel", 2, 1_000, 30_000)).toEqual([]);
  });

  it("still fills pinned jobs on one node while spreading the leftover pool", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-spread-pin-")), "polisharr.db"));
    stores.push(store);
    const hardware = { backend: "cuda" as const, cuda: true, vaapi: false, av1: false, reason: null };
    store.upsertNode({
      id: "5090", name: "5090", role: "worker", lastSeen: 1_000, hardware, concurrency: 4, enabled: true, version: "1", currentJobId: null,
    });
    store.upsertNode({
      id: "mac", name: "MacBook Pro", role: "worker", lastSeen: 1_000, hardware, concurrency: 4, enabled: true, version: "1", currentJobId: null,
    });
    const plan = {
      origin: "bulk" as const, video: { kind: "copy" as const }, audio: [], subtitles: [], container: "mkv" as const,
      writeMode: "sidecar" as const, warning: null, reasons: [], estimatedOutputBytes: null, category: "movie1080p" as const,
    };
    store.insertJob({
      id: "pin-a", itemId: "pin-a", suggestionId: null, status: "queued", phase: "queued", progress: 0,
      error: null, warning: null, runNow: false, createdAt: 1, writeMode: "sidecar", plan, assignedNodeId: "5090",
    });
    store.insertJob({
      id: "pin-b", itemId: "pin-b", suggestionId: null, status: "queued", phase: "queued", progress: 0,
      error: null, warning: null, runNow: false, createdAt: 2, writeMode: "sidecar", plan, assignedNodeId: "5090",
    });
    for (const id of ["pool-a", "pool-b", "pool-c"]) {
      store.insertJob({
        id, itemId: id, suggestionId: null, status: "queued", phase: "queued", progress: 0,
        error: null, warning: null, runNow: false, createdAt: 3, writeMode: "sidecar", plan, assignedNodeId: null,
      });
    }
    expect(store.claimQueuedJobs("5090", 4, 1_000, 30_000).map((job) => job.id)).toEqual(["pin-a", "pin-b", "pool-a"]);
  });

  it("does not count playback-blocked peers when spreading pool jobs", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-spread-play-")), "polisharr.db"));
    stores.push(store);
    const hardware = { backend: "cuda" as const, cuda: true, vaapi: false, av1: false, reason: null };
    store.upsertNode({
      id: "5090", name: "5090", role: "worker", lastSeen: 1_000, hardware, concurrency: 4, enabled: true, version: "1", currentJobId: null,
    });
    store.upsertNode({
      id: "mac", name: "MacBook Pro", role: "worker", lastSeen: 1_000, hardware, concurrency: 4, enabled: true, version: "1", currentJobId: null,
    });
    const plan = {
      origin: "bulk" as const, video: { kind: "copy" as const }, audio: [], subtitles: [], container: "mkv" as const,
      writeMode: "sidecar" as const, warning: null, reasons: [], estimatedOutputBytes: null, category: "movie1080p" as const,
    };
    for (const id of ["pool-a", "pool-b", "pool-c", "pool-d", "pool-e"]) {
      store.insertJob({
        id, itemId: id, suggestionId: null, status: "queued", phase: "queued", progress: 0,
        error: null, warning: null, runNow: false, createdAt: 1, writeMode: "sidecar", plan, assignedNodeId: null,
      });
    }
    expect(store.claimQueuedJobs("5090", 4, 1_000, 30_000).map((job) => job.id)).toEqual(["pool-a"]);
    const open = new Store(join(mkdtempSync(join(tmpdir(), "opt-spread-play-open-")), "polisharr.db"));
    stores.push(open);
    open.upsertNode({
      id: "5090", name: "5090", role: "worker", lastSeen: 1_000, hardware, concurrency: 4, enabled: true, version: "1", currentJobId: null,
    });
    open.upsertNode({
      id: "mac", name: "MacBook Pro", role: "worker", lastSeen: 1_000, hardware, concurrency: 4, enabled: true, version: "1", currentJobId: null,
    });
    for (const id of ["pool-a", "pool-b", "pool-c", "pool-d", "pool-e"]) {
      open.insertJob({
        id, itemId: id, suggestionId: null, status: "queued", phase: "queued", progress: 0,
        error: null, warning: null, runNow: false, createdAt: 1, writeMode: "sidecar", plan, assignedNodeId: null,
      });
    }
    expect(open.claimQueuedJobs("5090", 4, 1_000, 30_000, ["mac"]).map((job) => job.id)).toEqual([
      "pool-a", "pool-b", "pool-c", "pool-d",
    ]);
  });

  it("counts assigned waiting jobs toward a node's load", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-busy-count-")), "polisharr.db"));
    stores.push(store);
    const plan = {
      origin: "bulk" as const, video: { kind: "copy" as const }, audio: [], subtitles: [], container: "mkv" as const,
      writeMode: "sidecar" as const, warning: null, reasons: [], estimatedOutputBytes: null, category: "movie1080p" as const,
    };
    store.insertJob({
      id: "run", itemId: "a", suggestionId: null, status: "running", phase: "transcoding", progress: 0.2,
      error: null, warning: null, runNow: false, createdAt: 1, writeMode: "sidecar", plan, assignedNodeId: "5090",
    });
    store.updateJob("run", { nodeId: "5090" });
    store.insertJob({
      id: "wait", itemId: "b", suggestionId: null, status: "queued", phase: "queued", progress: 0,
      error: null, warning: null, runNow: false, createdAt: 2, writeMode: "sidecar", plan, assignedNodeId: "5090",
    });
    expect(store.runningCountOnNode("5090")).toBe(1);
    expect(store.busyCountOnNode("5090")).toBe(2);
  });

  it("counts running preview pairs toward node slots without changing Review or queue totals", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-preview-count-")), "polisharr.db"));
    stores.push(store);
    store.insertPreviewTask({
      id: "prv-1",
      reviewId: "rev-1",
      request: { startMs: 0, durationMs: 15_000, originalAudioIndex: null, sidecarAudioIndex: null },
      createdAt: 1,
    });
    store.updatePreviewTask("prv-1", { status: "running", nodeId: "5090", updatedAt: 2 });
    expect(store.runningCountOnNode("5090")).toBe(1);
    expect(store.runningPreviewCount()).toBe(1);
    expect(store.workSummary()).toMatchObject({ queued: 0, review: 0 });
  });

  it("returns interrupted running jobs to the queue after restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-recovery-"));
    const store = new Store(join(dir, "polisharr.db"));
    stores.push(store);
    store.insertJob({
      id: "job-running", itemId: "item-1", suggestionId: null, status: "running", phase: "transcoding",
      progress: 0.5, error: null, warning: null, runNow: false, createdAt: 1,
      plan: { id: "suggestion", itemId: "item-1", actions: [], reasons: [], warning: null, category: "movie1080p",
        estimatedSavingsBytes: null, now: { codec: null, quality: null, sizeBytes: null, sizePerHourGb: null },
        after: { codec: null, quality: null, sizeBytes: null, sizePerHourGb: null }, dismissed: false,
        keepAudio: [], stripAudio: [], keepSubs: [], stripSubs: [] },
    });

    expect(store.recoverInterruptedJobs()).toBe(1);
    expect(store.getJob("job-running")).toMatchObject({
      status: "queued", phase: "queued", progress: 0, error: "Recovered after Polisharr restarted.",
    });
  });

  it("lets only one claim win and returns an expired lease to the same node", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-lease-"));
    const store = new Store(join(dir, "polisharr.db"));
    stores.push(store);
    store.upsertNode({
      id: "worker-1",
      name: "5090",
      role: "worker",
      lastSeen: 1_000,
      hardware: { backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null },
      concurrency: 1,
      enabled: true,
      version: "1",
      currentJobId: null,
    });
    store.insertJob({
      id: "job-1",
      itemId: "item-1",
      suggestionId: null,
      status: "queued",
      phase: "queued",
      progress: 0,
      error: null,
      warning: null,
      runNow: false,
      createdAt: 1,
      writeMode: "sidecar",
      assignedNodeId: "worker-1",
      plan: { origin: "bulk", video: { kind: "copy" }, audio: [], subtitles: [], container: "mkv", writeMode: "sidecar", warning: null, reasons: [], estimatedOutputBytes: null, category: "movie1080p" },
    });
    const first = store.claimQueuedJobs("worker-1", 1, 1_000, 30_000);
    const second = store.claimQueuedJobs("worker-1", 1, 1_000, 30_000);
    const other = store.claimQueuedJobs("worker-2", 1, 1_000, 30_000);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
    expect(other).toHaveLength(0);
    expect(store.getJob("job-1")).toMatchObject({ status: "running", assignedNodeId: "worker-1", nodeId: "worker-1" });
    expect(store.expireLeases(1_000 + 30_000 + 1)).toBe(1);
    expect(store.getJob("job-1")).toMatchObject({
      status: "queued",
      assignedNodeId: "worker-1",
      nodeId: null,
    });
    expect(store.claimQueuedJobs("worker-1", 1, 50_000, 30_000)).toHaveLength(1);
    expect(store.recoverInterruptedJobs(50_000, "homeserver")).toBe(0);
    expect(store.getJob("job-1")?.status).toBe("running");
    store.updateJob("job-1", { status: "cancelled" });
    expect(store.cancelledIdsForNode("worker-1")).toEqual(["job-1"]);
  });

  it("records first seen and file-changed times so auto-queue can ignore old library leftovers", async () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-seen-")), "polisharr.db"));
    stores.push(store);
    const instanceId = store.upsertInstance({
      kind: "radarr",
      name: "Radarr",
      url: "http://radarr",
      secret: null,
      enabled: true,
    });
    const itemId = `${instanceId}:movie:1`;
    const base = {
      id: itemId,
      instanceId,
      arrId: 1,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie" as const,
      title: "Film",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: "/mnt/nas/Film.mkv",
      sizeBytes: 8,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [] as string[],
      posterRemoteUrl: null,
      sizeExempt: false,
    };
    store.upsertItem(base);
    const created = store.getItem(itemId);
    expect(created?.firstSeenAt).toBeGreaterThan(0);
    expect(created?.fileChangedAt).toBe(created?.firstSeenAt);
    store.upsertItem({ ...base, title: "Film 2" });
    expect(store.getItem(itemId)?.firstSeenAt).toBe(created?.firstSeenAt);
    expect(store.getItem(itemId)?.fileChangedAt).toBe(created?.fileChangedAt);
    await new Promise((resolve) => setTimeout(resolve, 5));
    store.upsertItem({ ...base, path: "/mnt/nas/Film-upgrade.mkv", sizeBytes: 9 });
    const upgraded = store.getItem(itemId);
    expect(upgraded?.firstSeenAt).toBe(created?.firstSeenAt);
    expect(upgraded?.fileChangedAt).toBeGreaterThan(created?.fileChangedAt ?? 0);
  });

  it("invalidates inspection and advances fileChangedAt when Sonarr replaces an episode file with the same path and size", async () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-epfile-replace-")), "polisharr.db"));
    stores.push(store);
    const instanceId = store.upsertInstance({
      kind: "sonarr",
      name: "Sonarr",
      url: "http://sonarr",
      secret: null,
      enabled: true,
    });
    const itemId = `${instanceId}:episode:7377`;
    const base = {
      id: itemId,
      instanceId,
      arrId: 7377,
      arrSeriesId: 95,
      arrEpisodeFileId: 15590,
      type: "episode" as const,
      title: "The Legend of Korra",
      showTitle: "The Legend of Korra",
      season: 4,
      episode: 7,
      episodeTitle: "Reunion",
      path: "/mnt/nas/Kids TV/Korra S04E07.mkv",
      sizeBytes: 6_120_267_219,
      quality: "Bluray-1080p Remux",
      resolution: "1080",
      profile: "HD",
      tags: [] as string[],
      posterRemoteUrl: null,
      sizeExempt: false,
    };
    store.upsertItem(base);
    store.saveInspection(itemId, {
      sourceSig: `${base.path}|${base.sizeBytes}`,
      sourceMethod: "ffprobe",
      listingState: "complete",
      durationSec: 1440,
      isoPlaylist: null,
      sizeBytes: base.sizeBytes,
      sizePerHourGb: 15,
      videoCodec: "h264",
      width: 1920,
      height: 1080,
      bitDepth: 8,
      hdr: "none",
      audio: [],
      subtitles: [],
      hasChapters: false,
      hasAttachments: false,
    });
    const before = store.getItem(itemId);
    expect(store.getInspection(itemId)).toBeDefined();

    await new Promise((resolve) => setTimeout(resolve, 5));
    store.upsertItem({ ...base, arrEpisodeFileId: 15592 });
    const after = store.getItem(itemId);
    expect(after?.arrEpisodeFileId).toBe(15592);
    expect(after?.fileChangedAt).toBeGreaterThan(before?.fileChangedAt ?? 0);
    expect(store.getInspection(itemId)).toBeUndefined();
  });

  it("remembers the kept size so an Arr upgrade can still look like a new file", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-kept-size-")), "polisharr.db"));
    stores.push(store);
    const instanceId = store.upsertInstance({
      kind: "radarr",
      name: "Radarr",
      url: "http://radarr",
      secret: null,
      enabled: true,
    });
    const itemId = `${instanceId}:movie:1`;
    const base = {
      id: itemId,
      instanceId,
      arrId: 1,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie" as const,
      title: "Film",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: "/mnt/nas/Film.mkv",
      sizeBytes: 8,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [] as string[],
      posterRemoteUrl: null,
      sizeExempt: false,
    };
    store.upsertItem(base);
    expect(store.getItem(itemId)?.keptSizeBytes).toBe(0);
    store.updateItemFile(itemId, "/mnt/nas/Film.mkv", 4);
    store.markKeptSize(itemId, 4);
    expect(store.getItem(itemId)).toMatchObject({ sizeBytes: 4, keptSizeBytes: 4 });
    store.upsertItem({ ...base, path: "/mnt/nas/Film-upgrade.mkv", sizeBytes: 9 });
    expect(store.getItem(itemId)).toMatchObject({ sizeBytes: 9, keptSizeBytes: 4 });
  });

  it("does not mark a title unreadable from a file error on an old path", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-stale-error-"));
    const store = new Store(join(dir, "polisharr.db"));
    stores.push(store);
    const instanceId = store.upsertInstance({
      kind: "radarr",
      name: "Radarr",
      url: "http://radarr",
      secret: null,
      enabled: true,
    });
    const itemId = `${instanceId}:movie:438`;
    store.upsertItem({
      id: itemId,
      instanceId,
      arrId: 438,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Cars 3",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: "/mnt/nas/Cars 3 [FGT].iso",
      sizeBytes: 40_000_000_000,
      quality: "BR-DISK",
      resolution: "2160",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    store.setFileError("/mnt/nas/Cars 3 [CODEFLiX].iso", itemId, "ffprobe failed.");
    expect(store.librarySnapshot(itemId)?.error).toBeNull();
    expect(store.listErrors().some((row) => row.path.includes("CODEFLiX"))).toBe(false);
    expect(store.workSummary().errors).toBe(0);
    store.setFileError("/mnt/nas/Cars 3 [FGT].iso", itemId, "This path is not readable inside the container.");
    expect(store.librarySnapshot(itemId)?.error).toMatch(/not readable/);
    expect(store.workSummary().errors).toBe(1);
    store.clearFileErrorsForItem(itemId);
    expect(store.librarySnapshot(itemId)?.error).toBeNull();
  });

  it("drops a folder ffprobe error after the title path becomes the media file", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-folder-error-"));
    const store = new Store(join(dir, "polisharr.db"));
    stores.push(store);
    const instanceId = store.upsertInstance({
      kind: "radarr",
      name: "Radarr",
      url: "http://radarr",
      secret: null,
      enabled: true,
    });
    const itemId = `${instanceId}:movie:241`;
    const folder = "/mnt/nas/Movies/John Wick Chapter 3 - Parabellum (2019)";
    const file = `${folder}/John Wick Chapter 3.mkv`;
    store.upsertItem({
      id: itemId,
      instanceId,
      arrId: 241,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "John Wick: Chapter 3 - Parabellum",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: folder,
      sizeBytes: 0,
      quality: "",
      resolution: "",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    store.setFileError(folder, itemId, "Command failed: ffprobe -v quiet -print_format json -show_format -show_streams " + folder);
    store.upsertItem({
      id: itemId,
      instanceId,
      arrId: 241,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "John Wick: Chapter 3 - Parabellum",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: file,
      sizeBytes: 74_279_424_501,
      quality: "Bluray-2160p",
      resolution: "2160",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    expect(store.listErrors()).toEqual([]);
    expect(store.errorPage(0, 20).items).toEqual([]);
    expect(store.workSummary().errors).toBe(0);
  });

  it("counts healthy movies and open suggestions for the Movies header", () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-movie-health-"));
    const store = new Store(join(dir, "polisharr.db"));
    stores.push(store);
    const instanceId = store.upsertInstance({
      kind: "radarr",
      name: "Radarr",
      url: "http://radarr",
      secret: null,
      enabled: true,
    });
    const movie = (id: string, arrId: number, path: string) =>
      store.upsertItem({
        id,
        instanceId,
        arrId,
        arrSeriesId: null,
        arrEpisodeFileId: null,
        type: "movie",
        title: id,
        showTitle: null,
        season: null,
        episode: null,
        episodeTitle: null,
        path,
        sizeBytes: 1,
        quality: "HD",
        resolution: "1080",
        profile: "HD",
        tags: [],
        posterRemoteUrl: null,
        sizeExempt: false,
      });
    movie("healthy", 1, "/movies/healthy.mkv");
    movie("suggested", 2, "/movies/suggested.mkv");
    movie("unread", 3, "/movies/unread.mkv");
    movie("unreadable", 4, "/movies/unreadable.mkv");
    const inspection = {
      sourceSig: "p|1",
      sourceMethod: "ffprobe" as const,
      listingState: "complete" as const,
      durationSec: 3600,
      isoPlaylist: null,
      sizeBytes: 1,
      sizePerHourGb: 1,
      videoCodec: "hevc",
      width: 1920,
      height: 1080,
      bitDepth: 8,
      hdr: "none" as const,
      audio: [],
      subtitles: [],
      hasChapters: false,
      hasAttachments: false,
    };
    store.saveInspection("healthy", { ...inspection, sourceSig: "/movies/healthy.mkv|1" });
    store.saveInspection("suggested", { ...inspection, sourceSig: "/movies/suggested.mkv|1" });
    store.saveInspection("unreadable", { ...inspection, sourceSig: "/movies/unreadable.mkv|1" });
    store.saveSuggestion("suggested", {
      id: "sug-1",
      itemId: "suggested",
      actions: ["transcode"],
      reasons: ["Over the size cap."],
      warning: null,
      category: "movie1080p",
      estimatedSavingsBytes: 1,
      now: { codec: "h264", quality: "HD", sizeBytes: 1, sizePerHourGb: 1 },
      after: { codec: "hevc", quality: "HD", sizeBytes: 1, sizePerHourGb: 1 },
      dismissed: false,
      keepAudio: [],
      stripAudio: [],
      keepSubs: [],
      stripSubs: [],
    });
    store.setFileError("/movies/unreadable.mkv", "unreadable", "Path is unreadable.");
    expect(store.movieHealth()).toEqual({ total: 4, healthyCount: 1, suggestionCount: 1 });
  });

  it("stores a movie encode target and a series encode target that new lookups inherit", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-codec-target-")), "polisharr.db"));
    stores.push(store);
    const radarr = store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: null, enabled: true });
    const sonarr = store.upsertInstance({ kind: "sonarr", name: "Sonarr", url: "http://sonarr", secret: null, enabled: true });
    const movieId = `${radarr}:movie:1`;
    store.upsertItem({
      id: movieId,
      instanceId: radarr,
      arrId: 1,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Film",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: "/movies/film.mkv",
      sizeBytes: 8,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    expect(store.videoTargetForItem(store.getItem(movieId)!)).toBeNull();
    store.setItemVideoTarget(movieId, "av1");
    expect(store.getItem(movieId)?.videoTarget).toBe("av1");
    store.upsertItem({
      id: movieId,
      instanceId: radarr,
      arrId: 1,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Film",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: "/movies/film.mkv",
      sizeBytes: 9,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    expect(store.getItem(movieId)?.videoTarget).toBe("av1");
    store.setItemVideoTarget(movieId, null);
    expect(store.getItem(movieId)?.videoTarget).toBeNull();

    const episodeId = `${sonarr}:episode:10`;
    store.upsertItem({
      id: episodeId,
      instanceId: sonarr,
      arrId: 10,
      arrSeriesId: 42,
      arrEpisodeFileId: 10,
      type: "episode",
      title: "Pilot",
      showTitle: "Show",
      season: 1,
      episode: 1,
      episodeTitle: "Pilot",
      path: "/tv/show.mkv",
      sizeBytes: 8,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    expect(store.videoTargetForItem(store.getItem(episodeId)!)).toBeNull();
    store.setSeriesVideoTarget(sonarr, 42, "hevc");
    expect(store.getSeriesVideoTarget(sonarr, 42)).toBe("hevc");
    expect(store.videoTargetForItem(store.getItem(episodeId)!)).toBe("hevc");
    expect(store.seriesPage(0, 10).rows[0]?.videoTarget).toBe("hevc");
    store.setSeriesAudioMix(sonarr, 42, "stereo");
    store.setSeriesVideoTarget(sonarr, 42, null);
    expect(store.videoTargetForItem(store.getItem(episodeId)!)).toBeNull();
    expect(store.audioMixForItem(store.getItem(episodeId)!)).toBe("stereo");
    expect(store.seriesPage(0, 10).rows[0]?.audioMix).toBe("stereo");
    store.setSeriesAudioMix(sonarr, 42, null);
    expect(store.audioMixForItem(store.getItem(episodeId)!)).toBeNull();
  });

  it("defaults playback observation off and prunes history by age and count", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-playback-")), "polisharr.db"));
    stores.push(store);
    store.upsertInstance({ id: "jf", kind: "jellyfin", name: "Jellyfin", url: "http://jellyfin", enabled: true });
    store.upsertInstance({ id: "radarr", kind: "radarr", name: "Radarr", url: "http://radarr", enabled: true });
    const settings = store.getPlaybackSettings();
    expect(settings).toEqual([expect.objectContaining({
      connectionId: "jf",
      observePlayback: false,
      retainHistory: true,
      protectNodes: false,
      protectReplacement: false,
      coveredArrInstanceIds: ["radarr"],
    })]);
    store.savePlaybackSettings([{ ...settings[0]!, observePlayback: true }]);
    const reopened = new Store(store.db.name);
    stores.push(reopened);
    expect(reopened.getPlaybackSettings()[0]?.observePlayback).toBe(true);
    const occurrence = (id: string, seen: number) => ({
      id,
      connectionId: "jf",
      deviceId: "tv",
      deviceLabel: "TV",
      sessionId: id,
      itemId: "item",
      mediaSourceId: "src",
      itemName: "Film",
      playMethod: "DirectPlay",
      mediaType: "Video",
      isPaused: false,
      reasons: [],
      rawReasons: [],
      reasonFamily: null,
      selectedTracks: { audioStreamIndex: null, subtitleStreamIndex: null },
      match: "unmatched" as const,
      libraryItemIds: [],
      path: null,
      revision: null,
      startedAt: seen,
      lastSeenAt: seen,
      endedAt: seen,
      gap: false,
    });
    store.savePlaybackOccurrence(occurrence("old", 1));
    store.savePlaybackOccurrence(occurrence("mid", 50));
    store.savePlaybackOccurrence(occurrence("new", 100));
    store.prunePlaybackHistory(100, { maxAgeMs: 80, maxRows: 10 });
    expect(store.listPlaybackOccurrences().items.map((row) => row.id).sort()).toEqual(["mid", "new"]);
    store.prunePlaybackHistory(100, { maxAgeMs: 1_000, maxRows: 1 });
    expect(store.listPlaybackOccurrences().items.map((row) => row.id)).toEqual(["new"]);
    store.clearPlaybackHistory();
    expect(store.listPlaybackOccurrences().items).toEqual([]);
    expect(store.getPlaybackSettings()[0]?.observePlayback).toBe(true);
    store.savePlaybackDismissal({
      id: "diag-1",
      connectionId: "jf",
      deviceId: "tv",
      reasonFamily: "audio",
      revision: null,
      match: "unmatched",
      libraryItemIds: [],
      path: null,
      jellyfinItemId: "item",
      dismissedAt: 1,
    });
    expect(store.listPlaybackDismissals()).toHaveLength(1);
    store.clearPlaybackHistory();
    expect(store.listPlaybackDismissals()).toEqual([]);
  });

  it("looks up a library path by exact match and by case-insensitive SQL", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "opt-path-lookup-")), "polisharr.db"));
    stores.push(store);
    const radarr = store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: null, enabled: true });
    store.upsertItem({
      id: "film-1",
      instanceId: radarr,
      arrId: 1,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Film",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: "/mnt/nas/Movies/Film.mkv",
      sizeBytes: 1,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    expect(store.itemsForCanonicalPath("/mnt/nas/Movies/Film.mkv").map((row) => row.id)).toEqual(["film-1"]);
    expect(store.itemsForCanonicalPath("/mnt/nas/movies/film.mkv")).toEqual([]);
    expect(store.itemsForPathIgnoreCase("/mnt/nas/movies/film.mkv").map((row) => row.id)).toEqual(["film-1"]);
  });
});
