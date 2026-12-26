import { cookie } from "./fixtures/http.ts";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type AppOptions } from "./app.ts";
import { loadEnv } from "./env.ts";
import { parseFfprobe } from "./inspect.ts";
import { isoListedFfmpeg } from "./fixtures/index.ts";
import { NODE_STALE_MS, PREVIEW_PROTOCOL_VERSION, PREVIEW_SDR_1080P_PROFILE } from "./cluster.ts";
import type { HardwareInfo } from "./types.ts";

async function readyToQueue(ctx: Awaited<ReturnType<typeof setup>>): Promise<{ cookie: string; "content-type": string }> {
  ctx.app.jobs.stop();
  const setupRes = await ctx.app.app.request("/api/auth/setup", {
    method: "POST",
    body: JSON.stringify({ username: "ada", password: "secret12" }),
  });
  ctx.store.upsertInstance({ id: "radarr-a", kind: "radarr", name: "Radarr", url: "http://radarr", enabled: true });
  ctx.store.saveSettings({
    ...ctx.store.getSettings(),
    languageConfirmed: true,
    reviewPath: join(ctx.dir, "review"),
  });
  return { cookie: cookie(setupRes), "content-type": "application/json" };
}

function seedSuggestion(ctx: Pick<Awaited<ReturnType<typeof setup>>, "store">, row: {
  id: string;
  title: string;
  savings: number | null;
  arrId: number;
  type?: "movie" | "episode";
  season?: number | null;
  episode?: number | null;
  path?: string;
}): void {
  const type = row.type ?? "movie";
  ctx.store.upsertItem({
    id: row.id,
    instanceId: "radarr-a",
    arrId: row.arrId,
    arrSeriesId: type === "episode" ? 1 : null,
    arrEpisodeFileId: type === "episode" ? row.arrId : null,
    type,
    title: row.title,
    showTitle: type === "episode" ? row.title : null,
    season: row.season ?? null,
    episode: row.episode ?? null,
    episodeTitle: type === "episode" ? `Part ${row.episode}` : null,
    path: row.path ?? `/movies/${row.id}.mkv`,
    sizeBytes: 1_000,
    quality: "HD",
    resolution: "1080",
    profile: "HD",
    tags: [],
    posterRemoteUrl: null,
    sizeExempt: false,
  });
  ctx.store.saveSuggestion(row.id, {
    id: `sug-${row.id}`,
    itemId: row.id,
    actions: ["transcode"],
    reasons: ["Over the size cap."],
    warning: null,
    category: type === "episode" ? "tv1080p" : "movie1080p",
    estimatedSavingsBytes: row.savings,
    now: { codec: "h264", quality: "HD", sizeBytes: 1_000, sizePerHourGb: 1 },
    after: { codec: "hevc", quality: "HD", sizeBytes: 500, sizePerHourGb: 0.5 },
    dismissed: false,
    keepAudio: [],
    stripAudio: [],
    keepSubs: [],
    stripSubs: [],
  });
}

async function queuedItemIds(ctx: Awaited<ReturnType<typeof setup>>, headers: { cookie: string }): Promise<string[]> {
  const body = (await (await ctx.app.app.request("/api/jobs?limit=100", { headers })).json()) as {
    items: Array<{ itemId: string }>;
  };
  return body.items.map((item) => item.itemId);
}

function sparseMovie(path: string, bytes: number): string {
  writeFileSync(path, "");
  truncateSync(path, bytes);
  return path;
}

function mountTestMovie(ctx: Awaited<ReturnType<typeof setup>>): void {
  const movies = join(ctx.dir, "movies");
  mkdirSync(movies);
  const path = sparseMovie(join(movies, "movie.mkv"), ctx.movie.movieFile.size);
  ctx.movie.path = path;
  ctx.movie.movieFile.path = path;
}

async function setup(options: Pick<AppOptions, "importQueueDelayMs" | "readable" | "optimizer" | "probe"> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "opt-"));
  const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
  let probeCalls = 0;
  const movie = {
    id: 10,
    title: "American Underdog",
    path: "/mnt/nas/movies/underdog.mkv",
    sizeOnDisk: 8_000_000_000,
    movieFile: { path: "/mnt/nas/movies/underdog.mkv", size: 8_000_000_000, quality: { quality: { name: "Bluray-1080p" } } },
    images: [{ coverType: "poster", url: "http://radarr/poster.jpg" }],
  };
  const hw: HardwareInfo = { backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null };
  const created = createApp({
    env,
    importQueueDelayMs: options.importQueueDelayMs,
    hardware: async () => hw,
    readable: options.readable ?? (async () => true),
    probe: async (path, size) => {
      probeCalls += 1;
      if (options.probe) return options.probe(path, size);
      return {
        format: { duration: "3600" },
        streams: [
          { codec_type: "video", codec_name: "h264", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "aac", channels: 6, tags: { language: "eng" }, index: 1 },
          { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "spa" }, index: 2 },
        ],
      };
    },
    fetch: (async (url: string) => {
      if (String(url).endsWith("/rootfolder")) return Response.json([{ path: "/mnt/nas/movies" }]);
      if (String(url).includes("/movie")) return new Response(JSON.stringify([movie]));
      if (String(url).includes("system/status")) return new Response(JSON.stringify({ appName: "Radarr", version: "5" }));
      return new Response("{}", { status: 404 });
    }) as typeof fetch,
    optimizer: options.optimizer ?? (async (req) => ({
      sidecarPath: join(dir, "sidecar.mkv"),
      output: {
        ...req.report,
        videoCodec: "hevc",
        sizeBytes: 3_000_000_000,
        sizePerHourGb: 3,
      },
    })),
  });
  return { app: created, store: created.store, dir, movie, probeCalls: () => probeCalls };
}

const FIVE_MINUTES_MS = 5 * 60 * 1000;

async function importQueueReady(
  ctx: Awaited<ReturnType<typeof setup>>,
  queueNewImports = true,
): Promise<{ cookie: string; "content-type": string }> {
  const setupRes = await ctx.app.app.request("/api/auth/setup", {
    method: "POST",
    body: JSON.stringify({ username: "ada", password: "secret12" }),
  });
  const headers = { cookie: cookie(setupRes), "content-type": "application/json" };
  await ctx.app.app.request("/api/integrations", {
    method: "POST",
    headers,
    body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
  });
  const nodes = (await (await ctx.app.app.request("/api/nodes", { headers })).json()) as { thisNodeId: string };
  await ctx.app.app.request(`/api/nodes/${nodes.thisNodeId}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ enabled: false }),
  });
  await ctx.app.app.request("/api/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      languageConfirmed: true,
      preferredLanguage: "eng",
      reviewPath: join(ctx.dir, "review"),
      suggestionDefaults: { queueNewImports },
    }),
  });
  return headers;
}

function importQueueClock(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
}

async function startMovieImport(ctx: Awaited<ReturnType<typeof setup>>) {
  mountTestMovie(ctx);
  const headers = await importQueueReady(ctx);
  importQueueClock();
  await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
  await ctx.app.inspectPending();
  return headers;
}

function importWithAudio(index: number, channels: number) {
  return {
    format: { duration: "1200" },
    streams: [
      { codec_type: "video", codec_name: "h264", width: 1920, height: 1080 },
      { codec_type: "audio", codec_name: "eac3", channels, tags: { language: "eng" }, index },
    ],
  };
}

async function importEpisodes(ctx: Awaited<ReturnType<typeof setup>>, episodeFiles: string[]) {
  const headers = await importQueueReady(ctx);
  importQueueClock();
  const instanceId = ctx.store.upsertInstance({ kind: "sonarr", name: "TV", url: "http://sonarr", enabled: true });
  for (const path of new Set(episodeFiles)) writeFileSync(path, "MEDIA");
  for (const [index, path] of episodeFiles.entries()) {
    const episode = index + 4;
    ctx.store.upsertItem({
      id: `episode-${episode}`, instanceId, arrId: episode, arrSeriesId: 1, arrEpisodeFileId: episodeFiles.indexOf(path) + 1,
      type: "episode", title: "Show", showTitle: "Show", season: 18, episode, episodeTitle: `Part ${episode}`,
      path, sizeBytes: 5, quality: "HD", resolution: "1080", profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
    });
  }
  await ctx.app.inspectPending();
  return headers;
}

describe("public HTTP behavior", () => {
  const apps: Array<{ store: { close: () => void }; app: { jobs: { stop: () => void }; stopImportQueues?: () => void; stopNodePresence?: () => void; alerts?: { stop: () => void }; previews?: { stop: () => void }; workerLoop?: { stop: () => void }; playbackMonitor?: { stop: () => Promise<void> } } }> = [];
  afterEach(async () => {
    for (const a of apps) {
      a.app.stopImportQueues?.();
      a.app.stopNodePresence?.();
      a.app.jobs.stop();
      a.app.alerts?.stop();
      a.app.previews?.stop();
      a.app.workerLoop?.stop();
      await a.app.playbackMonitor?.stop();
      a.store.close();
    }
    apps.length = 0;
    vi.useRealTimers();
  });

  it("queues automatic AV1 imports until a compatible worker connects", async () => {
    const ctx = await setup();
    apps.push(ctx);
    ctx.store.saveSettings({
      ...ctx.store.getSettings(), tvVideoTarget: "av1",
      suggestionDefaults: { ...ctx.store.getSettings().suggestionDefaults, transcodeBelowHevc: true },
    });
    const path = join(ctx.dir, "episode.mkv");
    const headers = await importEpisodes(ctx, [path]);
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS + 10);
    const list = async () => (await ctx.app.app.request("/api/jobs", { headers })).json();
    expect((await list()).items).toMatchObject([{
      status: "queued", waitingForNode: true, waitingReason: "av1",
      plan: { video: { codec: "av1" } },
    }]);
    const localId = ctx.store.localNodeId();
    await ctx.app.app.request(`/api/nodes/${localId}`, { method: "PUT", headers, body: JSON.stringify({ enabled: true }) });
    expect((await list()).items).toMatchObject([{ status: "queued", waitingReason: "av1" }]);
    expect(readFileSync(path, "utf8")).toBe("MEDIA");
  });

  it("checks the current series codec before assigning a waiting import to a worker", async () => {
    const ctx = await setup();
    apps.push(ctx);
    ctx.store.saveSettings({
      ...ctx.store.getSettings(), defaultEncodeNodeId: "any",
      suggestionDefaults: { ...ctx.store.getSettings().suggestionDefaults, transcodeBelowHevc: true },
    });
    await importEpisodes(ctx, [join(ctx.dir, "episode.mkv")]);
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS + 10);
    const [queued] = ctx.store.listJobs(["queued"]);
    expect(queued).toMatchObject({ assignedNodeId: null, plan: { video: { codec: "hevc" } } });
    const item = ctx.store.getItem(queued!.itemId)!;
    ctx.store.setSeriesVideoTarget(item.instanceId, 1, "av1");
    const register = (id: string, av1: boolean, lastSeen = Date.now()) => ctx.store.upsertNode({
      id, name: id, role: "worker", lastSeen, concurrency: 1, enabled: true, version: "1", currentJobId: null,
      hardware: { backend: "cuda", cuda: true, vaapi: false, av1, reason: null },
    });
    register("older", false);
    expect(ctx.app.jobs.claimForNode("older", 1)).toEqual([]);
    register("gpu", true, Date.now() - NODE_STALE_MS - 1);
    expect(ctx.app.jobs.claimForNode("gpu", 1)).toEqual([]);
    register("gpu", true);
    expect(ctx.app.jobs.claimForNode("gpu", 1)).toMatchObject([{
      id: queued!.id, target: "av1", plan: { video: { codec: "av1" } },
    }]);
  });

  it("checks the stored path on request and keeps an unresolved error until the file passes", async () => {
    const path = "/movies/film.mkv";
    let readable = false;
    const ctx = await setup({ readable: async (file) => readable && file === path });
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    seedSuggestion(ctx, { id: "film", title: "Another Night", arrId: 11, savings: null, path });
    ctx.store.setFileError(path, "film", "Permission denied");
    ctx.store.setFileError("/other.mkv", null, "Invalid data");
    const url = "/api/library/items/film/recheck";
    const recheck = () => ctx.app.app.request(url, { method: "POST", headers, body: JSON.stringify({ path: "/other.mkv" }) });
    expect((await ctx.app.app.request(url, { method: "POST" })).status).toBe(401);
    expect((await recheck()).status).toBe(422);
    expect(ctx.store.fileErrorReason(path)).toContain("not readable");
    for (const q of ["AnoTHer", "not readable", "/movies/film"]) {
      const result = await ctx.app.app.request(`/api/errors?q=${encodeURIComponent(q)}`, { headers });
      expect(await result.json()).toMatchObject({ total: 1, items: [{ path }] });
    }
    readable = true;
    expect((await recheck()).status).toBe(200);
    expect(ctx.probeCalls()).toBe(1);
    expect(ctx.store.getInspection("film")?.videoCodec).toBe("h264");
    expect(ctx.store.fileErrorReason(path)).toBeNull();
    expect(ctx.store.fileErrorReason("/other.mkv")).toBe("Invalid data");
    expect((await recheck()).status).toBe(409);
    expect(await queuedItemIds(ctx, headers)).toEqual([]);
  });

  it("identifies a missing worker and lets the operator move the paused job", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    ctx.store.insertJob({
      id: "paused", itemId: "movie", suggestionId: null, status: "paused", phase: "paused", progress: 0,
      assignedNodeId: "removed", createdAt: 1, error: null, warning: null, runNow: false,
      plan: { origin: "bulk", video: { kind: "copy" }, audio: [], subtitles: [], container: "mkv",
        writeMode: "sidecar", warning: null, reasons: [], estimatedOutputBytes: 1, category: "movie1080p" },
    });
    const queue = async () => (await ctx.app.app.request("/api/jobs?view=queued", { headers })).json();
    expect(await queue()).toMatchObject({
      items: [{ status: "paused", assignedNodeId: "removed", waitingForNode: true, waitingReason: "missing" }],
    });
    const moved = await ctx.app.app.request("/api/jobs/paused/move-open", { method: "POST", headers });
    expect(moved.status).toBe(200);
    expect(await queue()).toMatchObject({
      items: [{ status: "paused", assignedNodeId: ctx.store.localNodeId(), waitingReason: null }],
    });
  });

  it("pages each queue view independently, including paused jobs and failed results", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    const request = (query: string) => ctx.app.app.request(`/api/jobs?view=${query}`, { headers });
    expect((await request("oops")).status).toBe(400);
    const states = ["queued", "held", "paused", "failed", "succeeded", "cancelled", "running"] as const;
    for (const [i, status] of states.entries()) {
      ctx.store.insertJob({
        id: status, itemId: status, suggestionId: null, status, phase: "idle", progress: 0,
        position: i, createdAt: i, error: null, warning: null, runNow: false, plan: {},
      });
    }
    const counts = { active: 1, queued: 3, finished: 3, paused: 1, held: 1, failed: 1 };
    expect(await (await request("auto")).json()).toMatchObject({
      queue: { view: "active", counts }, total: 1, items: [{ status: "running" }],
    });
    expect(await (await request("queued&limit=2")).json()).toMatchObject({
      queue: { view: "queued", counts }, total: 3, nextOffset: 2, items: [{ status: "queued" }, { status: "held" }],
    });
    expect(await (await request("queued&offset=2")).json()).toMatchObject({
      total: 3, nextOffset: null, items: [{ status: "paused" }],
    });
    expect(await (await request("finished")).json()).toMatchObject({
      queue: { view: "finished", counts }, total: 3, items: [{ status: "cancelled" }, { status: "succeeded" }, { status: "failed" }],
    });
    expect(await (await request("failed")).json()).toMatchObject({
      queue: { view: "failed", counts }, total: 1, items: [{ status: "failed" }],
    });
    ctx.store.clearFinishedJobs();
    expect(await (await request("finished")).json()).toMatchObject({
      queue: { counts: { ...counts, finished: 0, failed: 0 } }, total: 0, items: [],
    });
  });

  it("applies the saved Encode concurrency to the local node", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    const nodes = async () => (await ctx.app.app.request("/api/nodes", { headers })).json();
    expect(await nodes()).toMatchObject({ nodes: [{ thisNode: true, concurrency: 1 }] });
    const saved = await ctx.app.app.request("/api/settings", {
      method: "PUT", headers, body: JSON.stringify({ concurrency: 3 }),
    });
    expect(await saved.json()).toMatchObject({ ok: true, settings: { concurrency: 3 } });
    expect(await nodes()).toMatchObject({ nodes: [{ thisNode: true, concurrency: 3 }] });
  });

  it("rejects retired preset requests before they can queue a standard encode", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    seedSuggestion(ctx, { id: "old", title: "Old", savings: 10, arrId: 1 });
    const item = ctx.store.getItem("old")!;
    ctx.store.saveInspection(item.id, parseFfprobe(item.path, item.sizeBytes, {
      format: { duration: "3600" },
      streams: [
        { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, index: 0 },
        { codec_type: "audio", codec_name: "aac", channels: 2, index: 1 },
      ],
    }));
    const post = (path: string, body: unknown) => ctx.app.app.request("/api/library/" + path, {
      method: "POST", headers, body: JSON.stringify(body),
    });
    for (const restoration of ["03", "06"]) {
      const video = { mode: "quality", quality: 18, codec: "hevc", restoration, restorationMode: "force" };
      const response = await post("items/old/queue", { draft: { video } });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ errors: [{ field: "video" }] });
    }
    expect((await post("items/old/interlace", {})).status).toBe(404);
    expect((await post("series/radarr-a/1/restore", { preset: "06", preview: false })).status).toBe(404);
    expect(ctx.store.listJobs()).toHaveLength(0);
  });

  it("boots health without secrets", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const res = await ctx.app.app.request("/api/health");
    const body = await res.json() as { ok: boolean; service: string; version: string };
    expect(body).toEqual({ ok: true, service: "polisharr", version: body.version });
    expect(body.version).toMatch(/^\d+\.\d+\.\d+/);
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { version: string };
    expect(body.version).toBe(pkg.version);
  });

  it("bounds library pages and loads episodes for one series", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    ctx.store.upsertInstance({ id: "radarr-a", kind: "radarr", name: "Radarr A", url: "http://radarr", enabled: true });
    ctx.store.upsertInstance({ id: "sonarr-a", kind: "sonarr", name: "Sonarr A", url: "http://sonarr", enabled: true });
    for (let id = 1; id <= 3; id += 1) {
      ctx.store.upsertItem({
        id: `movie-${id}`,
        instanceId: "radarr-a",
        arrId: id,
        arrSeriesId: null,
        arrEpisodeFileId: null,
        type: "movie",
        title: `Movie ${id}`,
        showTitle: null,
        season: null,
        episode: null,
        episodeTitle: null,
        path: `/movies/${id}.mkv`,
        sizeBytes: id * 1_000,
        quality: "Bluray-1080p",
        resolution: "1080",
        profile: "HD",
        tags: [],
        posterRemoteUrl: null,
        sizeExempt: false,
      });
    }
    ctx.store.saveInspection("movie-1", {
      sourceSig: "/movies/1.mkv|1000",
      sourceMethod: "ffprobe",
      listingState: "complete",
      durationSec: 3600,
      sizeBytes: 1_000,
      sizePerHourGb: 1,
      videoCodec: "hevc",
      width: 1920,
      height: 1080,
      bitDepth: 10,
      hdr: "none",
      audio: [{ index: 1, language: "eng", channels: 8, codec: "truehd", title: "", untagged: false, commentary: false }],
      subtitles: [{ index: 2, language: "eng", codec: "pgs", title: "English SDH Forced", untagged: false, forced: true, sdh: true }],
      hasChapters: false,
      hasAttachments: false,
    });
    ctx.store.saveSuggestion("movie-1", {
      id: "suggestion-1",
      itemId: "movie-1",
      actions: ["transcode", "tracks"],
      reasons: ["Video is over the size cap.", "Spanish tracks will be removed."],
      warning: null,
      category: "movie1080p",
      estimatedSavingsBytes: 500,
      now: { codec: "hevc", quality: "Bluray-1080p", sizeBytes: 1_000, sizePerHourGb: 1 },
      after: { codec: "hevc", quality: "Bluray-1080p", sizeBytes: 500, sizePerHourGb: 0.5 },
      dismissed: false,
      keepAudio: [1],
      stripAudio: [],
      keepSubs: [2],
      stripSubs: [],
    });
    ctx.store.setFileError("/movies/2.mkv", "movie-2", "Path is unreadable.");
    ctx.store.setFileError("/movies/2-alt.mkv", "movie-2", "A second read error for the same title.");
    for (const seriesId of [101, 202]) {
      for (let episode = 1; episode <= 2; episode += 1) {
        ctx.store.upsertItem({
          id: `episode-${seriesId}-${episode}`,
          instanceId: "sonarr-a",
          arrId: seriesId * 10 + episode,
          arrSeriesId: seriesId,
          arrEpisodeFileId: seriesId * 100 + episode,
          type: "episode",
          title: `Show ${seriesId}`,
          showTitle: `Show ${seriesId}`,
          season: 1,
          episode,
          episodeTitle: `Episode ${episode}`,
          path: `/shows/${seriesId}/${episode}.mkv`,
          sizeBytes: episode * 1_000,
          quality: "WEBDL-1080p",
          resolution: "1080",
          profile: "TV",
          tags: [],
          posterRemoteUrl: null,
          sizeExempt: false,
        });
      }
    }
    ctx.store.saveInspection("episode-101-1", {
      sourceSig: "/shows/101/1.mkv|1000",
      sourceMethod: "ffprobe",
      listingState: "complete",
      durationSec: 1800,
      sizeBytes: 1_000,
      sizePerHourGb: 2,
      videoCodec: "hevc",
      width: 1920,
      height: 1080,
      bitDepth: 8,
      hdr: "none",
      audio: [],
      subtitles: [],
      hasChapters: false,
      hasAttachments: false,
    });
    ctx.store.saveInspection("episode-101-2", {
      sourceSig: "/shows/101/2.mkv|2000",
      sourceMethod: "ffprobe",
      listingState: "complete",
      durationSec: 1800,
      sizeBytes: 2_000,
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
    });
    ctx.store.saveSuggestion("episode-101-1", {
      id: "suggestion-ep-1",
      itemId: "episode-101-1",
      actions: ["transcode"],
      reasons: ["Over the size cap."],
      warning: null,
      category: "tv1080p",
      estimatedSavingsBytes: 500,
      now: { codec: "hevc", quality: "WEBDL-1080p", sizeBytes: 1_000, sizePerHourGb: 2 },
      after: { codec: "hevc", quality: "WEBDL-1080p", sizeBytes: 500, sizePerHourGb: 1 },
      dismissed: false,
      keepAudio: [],
      stripAudio: [],
      keepSubs: [],
      stripSubs: [],
    });

    const movies = (await (await ctx.app.app.request("/api/library/movies?limit=2", { headers })).json()) as {
      items: Array<Record<string, unknown>>;
      nextOffset: number | null;
      total: number;
    };
    expect(movies).toMatchObject({ nextOffset: 2, total: 3, healthyCount: 0, suggestionCount: 1 });
    expect(movies.items).toHaveLength(2);
    expect(movies.items[0]).toMatchObject({
      mediaState: "inspected",
      videoLabel: "hevc · 1920x1080",
      sizePerHourGb: 1,
      bitDepth: 10,
      hdr: "none",
      targetCodec: "hevc",
      audioLabels: ["eng truehd 7.1"],
      subtitleLabels: ["eng pgs Forced SDH"],
      reasons: ["Video is over the size cap.", "Spanish tracks will be removed."],
    });
    expect(movies.items[1]).toMatchObject({ mediaState: "unreadable", error: "Path is unreadable." });
    const movieContinuation = (await (
      await ctx.app.app.request("/api/library/movies?offset=2&limit=2", { headers })
    ).json()) as { items: Array<{ id: string }> };
    expect(movieContinuation.items.map((item) => item.id)).toEqual(["movie-3"]);

    const largestMovies = (await (
      await ctx.app.app.request("/api/library/movies?limit=2&sort=size", { headers })
    ).json()) as { items: Array<{ id: string }> };
    expect(largestMovies.items.map((item) => item.id)).toEqual(["movie-3", "movie-2"]);

    for (let id = 4; id <= 103; id += 1) {
      ctx.store.upsertItem({
        id: `movie-${id}`,
        instanceId: "radarr-a",
        arrId: id,
        arrSeriesId: null,
        arrEpisodeFileId: null,
        type: "movie",
        title: `Movie ${String(id).padStart(3, "0")}`,
        showTitle: null,
        season: null,
        episode: null,
        episodeTitle: null,
        path: `/movies/${id}.mkv`,
        sizeBytes: id * 1_000,
        quality: "Bluray-1080p",
        resolution: "1080",
        profile: "HD",
        tags: [],
        posterRemoteUrl: null,
        sizeExempt: false,
      });
    }
    const cappedMovies = (await (
      await ctx.app.app.request("/api/library/movies?limit=1000", { headers })
    ).json()) as { items: Array<{ id: string }>; nextOffset: number | null; total: number };
    expect(cappedMovies).toMatchObject({ nextOffset: 100, total: 103 });
    expect(cappedMovies.items).toHaveLength(100);

    const series = (await (await ctx.app.app.request("/api/library/series?limit=1", { headers })).json()) as {
      items: Array<{ instanceId: string; arrSeriesId: number; episodeCount: number; path?: string }>;
      nextOffset: number | null;
      total: number;
    };
    expect(series).toMatchObject({ nextOffset: 1, total: 2 });
    expect(series.items).toHaveLength(1);
    expect(series.items[0]).toMatchObject({
      instanceId: "sonarr-a",
      arrSeriesId: 101,
      episodeCount: 2,
      healthyCount: 1,
      suggestionCount: 1,
    });
    expect(series.items[0]).not.toHaveProperty("path");

    const episodes = (await (
      await ctx.app.app.request("/api/library/series/sonarr-a/101/episodes?limit=1", { headers })
    ).json()) as { items: Array<{ id: string }>; nextOffset: number | null; total: number };
    expect(episodes).toMatchObject({ nextOffset: 1, total: 2 });
    expect(episodes.items).toEqual([expect.objectContaining({ id: "episode-101-1" })]);

    const movieSuggestions = (await (
      await ctx.app.app.request("/api/suggestions?type=movie", { headers })
    ).json()) as { items: Array<{ now: { tracks: string[] }; after: { tracks: string[] } }>; total: number };
    expect(movieSuggestions.total).toBe(1);
    expect(movieSuggestions.items[0]).toMatchObject({
      href: "/movies/movie-1", destination: null, writeMode: "sidecar", now: { tracksAvailable: true },
    });
    expect(movieSuggestions.items[0]).not.toHaveProperty("path");
    expect(movieSuggestions.items[0]?.now.tracks).toEqual([
      "Audio: eng truehd 7.1",
      "Subtitle: eng pgs Forced SDH",
    ]);
    expect(movieSuggestions.items[0]?.after.tracks).toEqual([
      "Audio: eng truehd 7.1",
      "Subtitle: eng pgs Forced SDH",
    ]);
    const episodeSuggestions = (await (
      await ctx.app.app.request("/api/suggestions?type=episode", { headers })
    ).json()) as { items: Array<{ href?: string }>; total: number };
    expect(episodeSuggestions).toMatchObject({ total: 1, items: [{ href: "/series/episodes/episode-101-1" }] });

    ctx.store.setFileError("/shows/101/1.mkv", "episode-101-1", "Episode is unreadable.");
    ctx.store.setFileError("/orphan.mkv", null, "No library row.");
    const errors = (await (await ctx.app.app.request("/api/errors?limit=10", { headers })).json()) as {
      items: Array<{ path: string; href?: string; itemId: string | null }>;
    };
    expect(errors.items.find((row) => row.path === "/movies/2.mkv")).toMatchObject({
      itemId: "movie-2",
      href: "/movies/movie-2",
    });
    expect(errors.items.find((row) => row.path === "/shows/101/1.mkv")).toMatchObject({
      itemId: "episode-101-1",
      href: "/series/episodes/episode-101-1",
    });
    const orphan = errors.items.find((row) => row.path === "/orphan.mkv");
    expect(orphan).toMatchObject({ itemId: null });
    expect(orphan).not.toHaveProperty("href");

    const workEpisodes = (await (
      await ctx.app.app.request("/api/library/series/sonarr-a/101/episodes?work=1", { headers })
    ).json()) as { items: Array<{ id: string }>; total: number };
    expect(workEpisodes).toMatchObject({ total: 1, items: [{ id: "episode-101-1" }] });
    const allEpisodes = (await (
      await ctx.app.app.request("/api/library/series/sonarr-a/101/episodes", { headers })
    ).json()) as { items: Array<{ id: string }>; total: number };
    expect(allEpisodes.total).toBe(2);
    const episode = ctx.store.getItem("episode-202-1")!;
    ctx.store.upsertItem({ ...episode, id: "extra", arrId: 2023, episode: 3, path: "/shows/202/3.mkv", posterRemoteUrl: "/poster.jpg" });
    const summaries = async (query: string) =>
      (await ctx.app.app.request(`/api/library/series?${query}`, { headers })).json();
    expect(await summaries("sort=episodes&limit=1")).toMatchObject({
      total: 2, nextOffset: 1, items: [{ arrSeriesId: 202, episodeCount: 3, posterItemId: "extra" }],
    });
    expect(await summaries("sort=suggestions&work=1&limit=1")).toMatchObject({ total: 2, items: [{ arrSeriesId: 101 }] });
    for (const id of ["episode-202-1", "episode-202-2", "extra"]) {
      ctx.store.saveInspection(id, ctx.store.getInspection("episode-101-2")!);
    }
    expect(await summaries("work=1")).toMatchObject({ total: 1, items: [{ arrSeriesId: 101 }], nextOffset: null });
  });

  it("filters movies that need work and keeps overall health counts", async () => {
    const ctx = await setup();
    apps.push(ctx);
    ctx.app.jobs.stop();
    const setupRes = await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    ctx.store.upsertInstance({ id: "radarr-a", kind: "radarr", name: "Radarr A", url: "http://radarr", enabled: true });
    const inspection = {
      sourceSig: "p|1",
      sourceMethod: "ffprobe" as const,
      listingState: "complete" as const,
      durationSec: 3600,
      sizeBytes: 1,
      sizePerHourGb: 1,
      videoCodec: "hevc",
      width: 1920,
      height: 1080,
      bitDepth: 8,
      hdr: "none" as const,
      audio: [] as [],
      subtitles: [] as [],
      hasChapters: false,
      hasAttachments: false,
    };
    const movie = (id: string, arrId: number, path: string, sizeBytes: number) => {
      ctx.store.upsertItem({
        id,
        instanceId: "radarr-a",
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
        sizeBytes,
        quality: "Bluray-1080p",
        resolution: "1080",
        profile: "HD",
        tags: [],
        posterRemoteUrl: null,
        sizeExempt: false,
      });
    };
    movie("healthy", 1, "/movies/healthy.mkv", 100);
    movie("suggested", 2, "/movies/suggested.mkv", 400);
    movie("unread", 3, "/movies/unread.mkv", 200);
    movie("unreadable", 4, "/movies/unreadable.mkv", 300);
    ctx.store.saveInspection("healthy", { ...inspection, sourceSig: "/movies/healthy.mkv|1" });
    ctx.store.saveInspection("suggested", { ...inspection, sourceSig: "/movies/suggested.mkv|1" });
    ctx.store.saveInspection("unreadable", { ...inspection, sourceSig: "/movies/unreadable.mkv|1" });
    ctx.store.saveSuggestion("suggested", {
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
    ctx.store.setFileError("/movies/unreadable.mkv", "unreadable", "Path is unreadable.");
    const work = (await (
      await ctx.app.app.request("/api/library/movies?work=1&sort=size", { headers })
    ).json()) as { items: Array<{ id: string }>; total: number; libraryTotal: number; healthyCount: number; suggestionCount: number };
    expect(work.libraryTotal).toBe(4);
    expect(work.healthyCount).toBe(1);
    expect(work.suggestionCount).toBe(1);
    expect(work.total).toBe(3);
    expect(work.items.map((item) => item.id)).toEqual(["suggested", "unreadable", "unread"]);
  });

  it("sorts suggestions by estimated savings", async () => {
    const ctx = await setup();
    apps.push(ctx);
    ctx.app.jobs.stop();
    const setupRes = await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    ctx.store.upsertInstance({ id: "radarr-a", kind: "radarr", name: "Radarr A", url: "http://radarr", enabled: true });
    const suggestion = (id: string, title: string, savings: number | null, arrId: number) => {
      ctx.store.upsertItem({
        id,
        instanceId: "radarr-a",
        arrId,
        arrSeriesId: null,
        arrEpisodeFileId: null,
        type: "movie",
        title,
        showTitle: null,
        season: null,
        episode: null,
        episodeTitle: null,
        path: `/movies/${id}.mkv`,
        sizeBytes: 1,
        quality: "HD",
        resolution: "1080",
        profile: "HD",
        tags: [],
        posterRemoteUrl: null,
        sizeExempt: false,
      });
      ctx.store.saveSuggestion(id, {
        id: `sug-${id}`,
        itemId: id,
        actions: ["transcode"],
        reasons: ["Over the size cap."],
        warning: null,
        category: "movie1080p",
        estimatedSavingsBytes: savings,
        now: { codec: "h264", quality: "HD", sizeBytes: 1, sizePerHourGb: 1 },
        after: { codec: "hevc", quality: "HD", sizeBytes: 1, sizePerHourGb: 1 },
        dismissed: false,
        keepAudio: [],
        stripAudio: [],
        keepSubs: [],
        stripSubs: [],
      });
    };
    suggestion("movie-a", "Alpha", 2_000_000_000, 1);
    suggestion("movie-b", "Bravo", 12_000_000_000, 2);
    suggestion("movie-c", "Charlie", null, 3);
    const byTitle = (await (await ctx.app.app.request("/api/suggestions", { headers })).json()) as { items: Array<{ itemId: string }> };
    expect(byTitle.items.map((item) => item.itemId)).toEqual(["movie-a", "movie-b", "movie-c"]);
    const bySavings = (await (
      await ctx.app.app.request("/api/suggestions?sort=savings", { headers })
    ).json()) as { items: Array<{ itemId: string }> };
    expect(bySavings.items.map((item) => item.itemId)).toEqual(["movie-b", "movie-a", "movie-c"]);
    const moviesOnly = (await (
      await ctx.app.app.request("/api/suggestions?type=movie&sort=savings", { headers })
    ).json()) as { items: Array<{ itemId: string }> };
    expect(moviesOnly.items.map((item) => item.itemId)).toEqual(["movie-b", "movie-a", "movie-c"]);
  });

  it("queues the next savings batch, then the following titles", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    for (let index = 1; index <= 11; index += 1) {
      seedSuggestion(ctx, {
        id: `film-${index}`,
        title: `Film ${String(index).padStart(2, "0")}`,
        savings: index * 1_000,
        arrId: index,
      });
    }
    const first = await ctx.app.app.request("/api/suggestions/queue-filtered", {
      method: "POST",
      headers,
      body: JSON.stringify({ filters: {}, sort: "savings", limit: 10 }),
    });
    expect(await first.json()).toEqual({ queued: 10, skipped: 0 });
    expect(await queuedItemIds(ctx, headers)).toEqual([
      "film-11", "film-10", "film-9", "film-8", "film-7", "film-6", "film-5", "film-4", "film-3", "film-2",
    ]);
    const second = await ctx.app.app.request("/api/suggestions/queue-filtered", {
      method: "POST",
      headers,
      body: JSON.stringify({ filters: {}, sort: "savings", limit: 10 }),
    });
    expect(await second.json()).toEqual({ queued: 1, skipped: 10 });
    expect(await queuedItemIds(ctx, headers)).toEqual([
      "film-11", "film-10", "film-9", "film-8", "film-7", "film-6", "film-5", "film-4", "film-3", "film-2", "film-1",
    ]);
  });

  it("queues every filtered suggestion in savings order when no limit is set", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    seedSuggestion(ctx, { id: "low", title: "Alpha", savings: 10, arrId: 1 });
    seedSuggestion(ctx, { id: "high", title: "Bravo", savings: 90, arrId: 2 });
    seedSuggestion(ctx, { id: "mid", title: "Charlie", savings: 40, arrId: 3 });
    const listed = (await (await ctx.app.app.request("/api/suggestions?sort=savings", { headers })).json()) as {
      items: Array<{ itemId: string }>;
    };
    const queued = await ctx.app.app.request("/api/suggestions/queue-filtered", {
      method: "POST",
      headers,
      body: JSON.stringify({ filters: {}, sort: "savings" }),
    });
    expect(await queued.json()).toEqual({ queued: 3, skipped: 0 });
    expect(await queuedItemIds(ctx, headers)).toEqual(listed.items.map((item) => item.itemId));
  });

  it("queues selected suggestions in request order and skips an unknown id", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    seedSuggestion(ctx, { id: "low", title: "Alpha", savings: 10, arrId: 1 });
    seedSuggestion(ctx, { id: "high", title: "Bravo", savings: 90, arrId: 2 });
    const selected = await ctx.app.app.request("/api/suggestions/queue-selected", {
      method: "POST",
      headers,
      body: JSON.stringify({ ids: ["sug-low", "missing", "sug-high"] }),
    });
    expect(await selected.json()).toEqual({ queued: 2, skipped: 1 });
    expect(await queuedItemIds(ctx, headers)).toEqual(["low", "high"]);
  });

  it("queues one episode of a shared file and skips the sibling", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    seedSuggestion(ctx, {
      id: "ep-1", title: "Show", savings: 10, arrId: 1, type: "episode", season: 1, episode: 1, path: "/tv/Show/same.mkv",
    });
    seedSuggestion(ctx, {
      id: "ep-2", title: "Show", savings: 10, arrId: 2, type: "episode", season: 1, episode: 2, path: "/tv/Show/same.mkv",
    });
    const selected = await ctx.app.app.request("/api/suggestions/queue-selected", {
      method: "POST",
      headers,
      body: JSON.stringify({ ids: ["sug-ep-1", "sug-ep-2"] }),
    });
    expect(await selected.json()).toEqual({ queued: 1, skipped: 1 });
    expect(await queuedItemIds(ctx, headers)).toEqual(["ep-1"]);
    const listed = await ctx.app.app.request("/api/suggestions", { headers });
    expect(await listed.json()).toMatchObject({
      items: [
        { destination: "queue", fileItemId: "ep-1", href: "/series/episodes/ep-1" },
        { destination: "queue", fileItemId: "ep-1", href: "/series/episodes/ep-2" },
      ],
    });
  });

  it("identifies searches and direct writes before the user chooses a suggestion", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    ctx.store.saveSettings({ ...ctx.store.getSettings(), writeMode: "direct" });
    seedSuggestion(ctx, { id: "find", title: "Find", savings: null, arrId: 1 });
    const suggestion = ctx.store.openSuggestionForItem("find");
    if (!suggestion) throw new Error("Missing test suggestion.");
    ctx.store.saveSuggestion("find", { ...suggestion, actions: ["search_language"] });
    const listed = await ctx.app.app.request("/api/suggestions", { headers });
    expect(await listed.json()).toMatchObject({
      items: [{ destination: "search", href: "/movies/find", writeMode: "direct" }],
    });
  });

  it("refuses batch queue until language is confirmed", async () => {
    const ctx = await setup();
    apps.push(ctx);
    ctx.app.jobs.stop();
    const setupRes = await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes), "content-type": "application/json" };
    const filtered = await ctx.app.app.request("/api/suggestions/queue-filtered", {
      method: "POST",
      headers,
      body: JSON.stringify({ filters: {}, sort: "savings", limit: 10 }),
    });
    const selected = await ctx.app.app.request("/api/suggestions/queue-selected", {
      method: "POST",
      headers,
      body: JSON.stringify({ ids: ["sug-1"] }),
    });
    expect(filtered.status).toBe(403);
    expect(selected.status).toBe(403);
  });

  it("bounds every work-list response and exposes continuation metadata", async () => {
    const ctx = await setup();
    apps.push(ctx);
    ctx.app.jobs.stop();
    const setupRes = await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    ctx.store.upsertInstance({ id: "radarr-lists", kind: "radarr", name: "Radarr", url: "http://radarr", enabled: true });

    for (let index = 1; index <= 3; index += 1) {
      const itemId = `list-item-${index}`;
      ctx.store.upsertItem({
        id: itemId,
        instanceId: "radarr-lists",
        arrId: index,
        arrSeriesId: null,
        arrEpisodeFileId: null,
        type: "movie",
        title: `List Film ${index}`,
        showTitle: null,
        season: null,
        episode: null,
        episodeTitle: null,
        path: `/movies/list-${index}.mkv`,
        sizeBytes: index * 1_000,
        quality: "HD",
        resolution: "1080",
        profile: "HD",
        tags: [],
        posterRemoteUrl: null,
        sizeExempt: false,
      });
      ctx.store.saveSuggestion(itemId, {
        id: `list-suggestion-${index}`,
        itemId,
        actions: ["transcode"],
        reasons: ["Over the size cap."],
        warning: index === 1 ? "Hardware encode is unavailable. This transcode will fail until CUDA is available." : null,
        category: "movie1080p",
        estimatedSavingsBytes: 500,
        now: { codec: "h264", quality: "HD", sizeBytes: 1_000, sizePerHourGb: 1 },
        after: { codec: "hevc", quality: "HD", sizeBytes: 500, sizePerHourGb: 0.5 },
        dismissed: false,
        keepAudio: [],
        stripAudio: [],
        keepSubs: [],
        stripSubs: [],
      });
      ctx.store.insertJob({
        id: `list-job-${index}`,
        itemId,
        suggestionId: `list-suggestion-${index}`,
        status: "queued",
        phase: "queued",
        progress: 0,
        error: null,
        warning: null,
        runNow: false,
        position: index,
        plan: {},
        createdAt: index,
      });
      ctx.store.insertReview({
        id: `list-review-${index}`,
        jobId: `list-job-${index}`,
        itemId,
        displayTitle: "",
        status: "pending",
        flagged: false,
        flagReason: null,
        sourcePath: `/movies/list-${index}.mkv`,
        sidecarPath: `/review/list-${index}.mkv`,
        source: { codec: "h264", quality: "HD", sizeBytes: 1_000, sizePerHourGb: 1, durationSec: 1, tracks: "" },
        sidecar: { codec: "hevc", quality: "HD", sizeBytes: 500, sizePerHourGb: 0.5, durationSec: 1, tracks: "" },
        error: null,
      });
      ctx.store.setFileError(`/movies/list-${index}.mkv`, itemId, "Unreadable.");
      ctx.store.addHistory(itemId, "kept", 500, index);
    }

    for (const path of ["suggestions", "jobs", "review", "errors", "history"]) {
      const first = (await (await ctx.app.app.request(`/api/${path}?limit=2`, { headers })).json()) as {
        items: Array<{ id?: string; path?: string }>;
        nextOffset: number | null;
        total: number;
      };
      expect(first.items, path).toHaveLength(2);
      expect(first, path).toMatchObject({ nextOffset: 2, total: 3 });
      if (path === "review") {
        expect(first).toMatchObject({ pendingCount: 3 });
        expect(first.items[0]).toMatchObject({ href: "/movies/list-item-1" });
      }
      if (path === "suggestions") {
        expect(first.items[0]).toMatchObject({ destination: "review", now: { container: "MKV", tracksAvailable: false } });
      }
      if (path === "jobs") expect(first).toMatchObject({ finishedCount: 0 });

      const second = (await (await ctx.app.app.request(`/api/${path}?offset=2&limit=2`, { headers })).json()) as {
        items: Array<{ id?: string; path?: string }>;
        nextOffset: number | null;
        total: number;
      };
      expect(second.items, path).toHaveLength(1);
      expect(second, path).toMatchObject({ nextOffset: null, total: 3 });
    }

    const queued = (await (await ctx.app.app.request("/api/jobs?limit=2", { headers })).json()) as {
      items: Array<{ id?: string; href?: string }>;
    };
    expect(queued.items[0]).toMatchObject({ href: "/movies/list-item-1" });
    ctx.store.insertJob({
      id: "orphan-job",
      itemId: "missing-item",
      suggestionId: null,
      status: "failed",
      phase: "idle",
      progress: 0,
      error: "gone",
      warning: null,
      runNow: false,
      position: 99,
      plan: {},
      createdAt: 99,
    });
    const withOrphan = (await (await ctx.app.app.request("/api/jobs?offset=3&limit=2", { headers })).json()) as {
      items: Array<{ id?: string; href?: string }>;
    };
    const orphanJob = withOrphan.items.find((row) => row.id === "orphan-job");
    expect(orphanJob).toBeTruthy();
    expect(orphanJob).not.toHaveProperty("href");

    const matching = (await (
      await ctx.app.app.request("/api/suggestions?q=Film%203&limit=2", { headers })
    ).json()) as { items: Array<{ displayTitle: string }>; nextOffset: number | null; total: number };
    expect(matching).toMatchObject({ nextOffset: null, total: 1 });
    expect(matching.items.map((item) => item.displayTitle)).toEqual(["List Film 3"]);
    const warnings = (await (
      await ctx.app.app.request("/api/suggestions?hardwareWarning=true", { headers })
    ).json()) as { items: Array<{ id: string }>; total: number };
    expect(warnings).toMatchObject({ total: 1, items: [{ id: "list-suggestion-1" }] });

    ctx.store.saveSettings({
      ...ctx.store.getSettings(), languageConfirmed: true, reviewPath: join(ctx.dir, "review"),
    });
    const filtered = await ctx.app.app.request("/api/suggestions/queue-filtered", {
      method: "POST",
      headers,
      body: JSON.stringify({ filters: { type: "movie" }, q: "List Film" }),
    });
    expect(await filtered.json()).toEqual({ queued: 0, skipped: 3 });
  });

  it("signs in from a browser form post and redirects home", async () => {
    const ctx = await setup();
    apps.push(ctx);
    await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const res = await ctx.app.app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "username=ada&password=secret12",
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("set-cookie") ?? "").toMatch(/polisharr=/);
  });

  it("sends a failed browser login back to /login without a session cookie", async () => {
    const ctx = await setup();
    apps.push(ctx);
    await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const res = await ctx.app.app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "username=ada&password=nope",
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login?error=1");
    expect(res.headers.get("set-cookie") ?? "").not.toMatch(/polisharr=/);
  });

  it("rejects a wrong login with one generic error", async () => {
    const ctx = await setup();
    apps.push(ctx);
    await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const res = await ctx.app.app.request("/api/auth/login", { method: "POST", body: JSON.stringify({ username: "ada", password: "nope" }) });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Username or password is wrong." });
  });

  it("gates optimize until language is confirmed and never echoes API keys", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    const denied = await ctx.app.app.request("/api/queue", { method: "POST", headers, body: JSON.stringify({ itemId: "x" }) });
    expect(denied.status).toBe(403);

    await ctx.app.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "super-secret-key", enabled: true }),
    });
    const listed = await ctx.app.app.request("/api/settings", { headers });
    const body = (await listed.json()) as { instances: Array<{ hasApiKey: boolean; apiKey?: string }>; writeMode?: string };
    expect(body.instances[0]?.hasApiKey).toBe(true);
    expect(JSON.stringify(body)).not.toContain("super-secret-key");
    expect(body.writeMode ?? "sidecar").toBe("sidecar");

    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, preferredLanguage: "eng", reviewPath: join(ctx.dir, "review") }),
    });
    const refresh = await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
    expect(refresh.status).toBe(200);
    const movies = await ctx.app.app.request("/api/library/movies", { headers });
    const list = (await movies.json()) as { items: Array<{ title: string; path: string; inspected: boolean }> };
    expect(list.items[0]?.title).toBe("American Underdog");
    expect(list.items[0]?.path).toBe("/mnt/nas/movies/underdog.mkv");
  });

  it("persists the global direct-write policy on a bulk queue job", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await ctx.app.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, preferredLanguage: "eng", reviewPath: join(ctx.dir, "review"), writeMode: "direct" }),
    });
    await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
    await ctx.app.inspectPending();
    const suggestions = await ctx.app.app.request("/api/suggestions", { headers });
    const sug = (await suggestions.json()) as { items: Array<{ id: string }> };
    expect(sug.items.length).toBeGreaterThan(0);
    const queued = await ctx.app.app.request("/api/queue", { method: "POST", headers, body: JSON.stringify({ suggestionId: sug.items[0].id }) });
    expect(queued.status).toBe(200);
    const queuedBody = (await queued.json()) as { id: string };
    expect(ctx.store.getJob(queuedBody.id)).toMatchObject({
      writeMode: "direct",
      plan: { origin: "bulk", writeMode: "direct", writeModeLocked: false },
    });
    await vi.waitFor(() => expect(["failed", "succeeded"]).toContain(ctx.store.getJob(queuedBody.id)?.status));
  });

  it("queues an automatic import as a locked direct write when that choice overrides sidecar", async () => {
    const ctx = await setup({ importQueueDelayMs: 0 });
    mountTestMovie(ctx);
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes), "content-type": "application/json" };
    await ctx.app.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const nodes = (await (await ctx.app.app.request("/api/nodes", { headers })).json()) as { thisNodeId: string };
    await ctx.app.app.request(`/api/nodes/${nodes.thisNodeId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        reviewPath: join(ctx.dir, "review"),
        writeMode: "sidecar",
        queueNewImportWriteMode: "direct",
        suggestionDefaults: { queueNewImports: true },
      }),
    });
    await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
    await ctx.app.inspectPending();
    const jobs = ctx.store.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      writeMode: "direct",
      plan: { writeMode: "direct", writeModeLocked: true },
    });
  });

  it("follows a later Write finished files change for an unlocked automatic import", async () => {
    const ctx = await setup({ importQueueDelayMs: 0 });
    mountTestMovie(ctx);
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes), "content-type": "application/json" };
    await ctx.app.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const nodes = (await (await ctx.app.app.request("/api/nodes", { headers })).json()) as { thisNodeId: string };
    await ctx.app.app.request(`/api/nodes/${nodes.thisNodeId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        reviewPath: join(ctx.dir, "review"),
        writeMode: "sidecar",
        queueNewImportWriteMode: "default",
        suggestionDefaults: { queueNewImports: true },
      }),
    });
    const saved = await (await ctx.app.app.request("/api/settings", { headers })).json() as { queueNewImportWriteMode: string };
    expect(saved.queueNewImportWriteMode).toBe("follow");
    await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
    await ctx.app.inspectPending();
    const queued = ctx.store.listJobs()[0];
    expect(queued).toMatchObject({
      status: "queued",
      writeMode: "sidecar",
      plan: { writeModeLocked: false },
    });
    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ writeMode: "direct", queueNewImportWriteMode: "follow" }),
    });
    const queue = await (await ctx.app.app.request("/api/jobs", { headers })).json();
    expect(queue.items[0]).toMatchObject({ id: queued!.id, pendingWriteMode: "direct" });
    await ctx.app.app.request(`/api/nodes/${nodes.thisNodeId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: true }),
    });
    await vi.waitFor(() => expect(ctx.store.getJob(queued!.id)?.dispatchedWriteMode).toBe("direct"));
  });

  it("keeps a queued sidecar import on sidecar after the import choice and Write finished files change", async () => {
    const ctx = await setup({ importQueueDelayMs: 0 });
    mountTestMovie(ctx);
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes), "content-type": "application/json" };
    await ctx.app.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const nodes = (await (await ctx.app.app.request("/api/nodes", { headers })).json()) as { thisNodeId: string };
    await ctx.app.app.request(`/api/nodes/${nodes.thisNodeId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        reviewPath: join(ctx.dir, "review"),
        writeMode: "sidecar",
        suggestionDefaults: { queueNewImports: true },
      }),
    });
    await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
    await ctx.app.inspectPending();
    const queued = ctx.store.listJobs()[0];
    expect(queued?.plan).toMatchObject({ writeMode: "sidecar", writeModeLocked: true });
    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ writeMode: "direct", queueNewImportWriteMode: "direct" }),
    });
    const queue = await (await ctx.app.app.request("/api/jobs", { headers })).json();
    expect(queue.items[0]).toMatchObject({ id: queued!.id, pendingWriteMode: "sidecar" });
    await ctx.app.app.request(`/api/nodes/${nodes.thisNodeId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: true }),
    });
    await vi.waitFor(() => expect(ctx.store.getJob(queued!.id)?.dispatchedWriteMode).toBe("sidecar"));
  });

  it("keeps a delayed import out of Queue after the last library connection is disabled", async () => {
    const ctx = await setup({ importQueueDelayMs: FIVE_MINUTES_MS });
    apps.push(ctx);
    const headers = await startMovieImport(ctx);
    expect(await queuedItemIds(ctx, headers)).toEqual([]);
    const { id, kind, name, url } = ctx.store.listInstances()[0]!;
    const disabled = await ctx.app.app.request("/api/integrations", {
      method: "POST", headers, body: JSON.stringify({ id, kind, name, url, enabled: false }),
    });
    expect(disabled.status).toBe(200);
    const status = await ctx.app.app.request("/api/ready");
    expect(await status.json()).toMatchObject({ firstRun: { hasArr: false, complete: false } });
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
    expect(await queuedItemIds(ctx, headers)).toEqual([]);
  });

  it("queues a new import immediately after inspection finishes", async () => {
    const ctx = await setup();
    apps.push(ctx);
    await startMovieImport(ctx);
    expect(ctx.store.listJobs()).toHaveLength(1);
    expect(ctx.probeCalls()).toBe(1);
  });

  it("finishes an automatic encode when the file timestamp changes after queueing", async () => {
    const ctx = await setup({
      optimizer: async ({ reviewDir, report }) => {
        mkdirSync(reviewDir, { recursive: true });
        const sizeBytes = 3_000_000_000;
        return {
          sidecarPath: sparseMovie(join(reviewDir, "finished.mkv"), sizeBytes),
          output: { ...report, videoCodec: "hevc", sizeBytes, sizePerHourGb: sizeBytes / 1024 ** 3 },
        };
      },
    });
    apps.push(ctx);
    const headers = await startMovieImport(ctx);
    expect(await queuedItemIds(ctx, headers)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    utimesSync(ctx.movie.path, new Date(), new Date());
    await ctx.app.app.request(`/api/nodes/${ctx.store.localNodeId()}`, {
      method: "PUT", headers, body: JSON.stringify({ enabled: true }),
    });
    await vi.waitFor(() => expect(ctx.store.listJobs()[0]?.status).toMatch(/succeeded|failed/));
    expect(ctx.store.listJobs()).toMatchObject([{ status: "succeeded", error: null }]);
  });

  it("checks a changed shared episode file once and queues one plan using its new audio track", async () => {
    let audioIndex = 1;
    const ctx = await setup({
      importQueueDelayMs: FIVE_MINUTES_MS,
      probe: async () => {
        if (audioIndex === 3) await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
        return importWithAudio(audioIndex, 6);
      },
    });
    apps.push(ctx);
    const path = join(ctx.dir, "S18E04-E05.mkv");
    const headers = await importEpisodes(ctx, [path, path]);
    audioIndex = 3;
    utimesSync(path, 100, 100);
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
    expect(await queuedItemIds(ctx, headers)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ctx.store.listJobs()).toMatchObject([{ plan: { audio: [{ op: "keep", index: 3 }, { op: "add_downmix", index: 3 }] } }]);
    expect(ctx.probeCalls()).toBe(2);
  });

  it("limits simultaneous rechecks when several import timers expire together", async () => {
    let slow = false;
    const ctx = await setup({
      importQueueDelayMs: FIVE_MINUTES_MS,
      probe: async () => {
        if (slow) await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
        return importWithAudio(1, 6);
      },
    });
    apps.push(ctx);
    const files = ["E04.mkv", "E05.mkv"].map((name) => join(ctx.dir, name));
    const headers = await importEpisodes(ctx, files);
    slow = true;
    for (const path of files) utimesSync(path, 100, 100);
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS + 1_000);
    expect(await queuedItemIds(ctx, headers)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await queuedItemIds(ctx, headers)).toHaveLength(2);
  });

  it("leaves a manually queued plan alone when the automatic import timer expires", async () => {
    const ctx = await setup({ importQueueDelayMs: FIVE_MINUTES_MS });
    apps.push(ctx);
    const headers = await startMovieImport(ctx);
    const queued = await ctx.app.app.request("/api/suggestions/queue-filtered", {
      method: "POST", headers, body: JSON.stringify({ filters: {} }),
    });
    expect(await queued.json()).toMatchObject({ queued: 1 });
    const [manual] = ctx.store.listJobs();
    utimesSync(ctx.movie.path, 100, 100);
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
    expect(ctx.store.listJobs()).toMatchObject([{ id: manual.id, plan: manual.plan }]);
    expect(ctx.probeCalls()).toBe(1);
  });

  it("reports a failed import recheck and leaves the file out of Queue", async () => {
    let readable = true;
    const ctx = await setup({ importQueueDelayMs: FIVE_MINUTES_MS, readable: async () => readable });
    apps.push(ctx);
    ctx.movie.movieFile.size = 5;
    const headers = await startMovieImport(ctx);
    writeFileSync(ctx.movie.path, "MEDIA");
    utimesSync(ctx.movie.path, 100, 100);
    readable = false;
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
    const errors = await ctx.app.app.request("/api/errors", { headers });
    expect(await errors.json()).toMatchObject({ items: [{ path: ctx.movie.path, reason: expect.stringContaining("not readable") }] });
    expect(ctx.store.listSuggestions()).toEqual([]);
    expect(await queuedItemIds(ctx, headers)).toEqual([]);
    expect(readFileSync(ctx.movie.path, "utf8")).toBe("MEDIA");
  });

  it("lists a missing import in Errors when the file disappears during the wait", async () => {
    const ctx = await setup({ importQueueDelayMs: FIVE_MINUTES_MS });
    apps.push(ctx);
    const headers = await startMovieImport(ctx);
    renameSync(ctx.movie.path, join(ctx.dir, "moved.mkv"));
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
    const errors = await ctx.app.app.request("/api/errors", { headers });
    expect(await errors.json()).toMatchObject({ items: [{ path: ctx.movie.path, reason: expect.stringContaining("file exists") }] });
    expect(ctx.store.listSuggestions()).toEqual([]);
    expect(await queuedItemIds(ctx, headers)).toEqual([]);
  });

  it("drops the automatic suggestion when a replacement already has stereo audio", async () => {
    let channels = 6;
    const ctx = await setup({ importQueueDelayMs: FIVE_MINUTES_MS, probe: async () => importWithAudio(1, channels) });
    apps.push(ctx);
    ctx.movie.movieFile.size = 5;
    const headers = await startMovieImport(ctx);
    expect(ctx.store.listSuggestions()).toMatchObject([{ actions: ["add_stereo"] }]);
    const replacement = join(ctx.dir, "replacement.mkv");
    writeFileSync(replacement, "NEWER");
    channels = 2;
    renameSync(replacement, ctx.movie.path);
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
    expect(ctx.store.listSuggestions()).toEqual([]);
    expect(await queuedItemIds(ctx, headers)).toEqual([]);
    expect(readFileSync(ctx.movie.path, "utf8")).toBe("NEWER");
  });

  it("starts the five minutes again when the imported file path changes", async () => {
    const ctx = await setup({ importQueueDelayMs: FIVE_MINUTES_MS });
    apps.push(ctx);
    const headers = await startMovieImport(ctx);
    await vi.advanceTimersByTimeAsync(60_000);
    const renamed = join(ctx.dir, "movies", "renamed.mkv");
    renameSync(ctx.movie.path, renamed);
    ctx.movie.path = renamed;
    ctx.movie.movieFile = { ...ctx.movie.movieFile, path: ctx.movie.path };
    await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
    await ctx.app.inspectPending();
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS - 1_000);
    expect(ctx.store.listJobs()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    const item = ctx.store.listItems("movie")[0];
    expect(item?.path).toBe(renamed);
    expect(ctx.store.listJobs()).toEqual([expect.objectContaining({ itemId: item?.id })]);
  });

  it("waits another five minutes after the library catches up with a size change", async () => {
    const ctx = await setup({ importQueueDelayMs: FIVE_MINUTES_MS });
    apps.push(ctx);
    const headers = await startMovieImport(ctx);
    const size = ctx.movie.movieFile.size + 1_000;
    truncateSync(ctx.movie.path, size);
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
    expect(await queuedItemIds(ctx, headers)).toEqual([]);
    ctx.movie.movieFile.size = size;
    await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
    await ctx.app.inspectPending();
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS - 1);
    expect(await queuedItemIds(ctx, headers)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await queuedItemIds(ctx, headers)).toHaveLength(1);
  });

  it("queues a waited import after restart once the five minutes have passed", async () => {
    const ctx = await setup({ importQueueDelayMs: FIVE_MINUTES_MS });
    apps.push(ctx);
    await startMovieImport(ctx);
    expect(ctx.store.listJobs()).toHaveLength(0);
    expect(ctx.store.listImportQueueWaits()).toHaveLength(1);
    ctx.app.stopImportQueues();
    ctx.app.jobs.stop();
    ctx.app.sync.stop();
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS);
    expect(ctx.store.listJobs()).toHaveLength(0);
    const restarted = createApp({
      env: loadEnv({ CONFIG_DIR: ctx.dir, PORT: "7373" }),
      store: ctx.store,
      syncIntervalMs: 0,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      probe: async () => ({ format: { duration: "3600" }, streams: [] }),
      fetch: (async () => new Response("{}", { status: 404 })) as typeof fetch,
    });
    try {
      expect(ctx.store.listJobs()).toHaveLength(1);
      expect(ctx.store.listImportQueueWaits()).toHaveLength(0);
    } finally {
      restarted.stopImportQueues();
      restarted.jobs.stop();
      restarted.alerts.stop();
      restarted.previews.stop();
      restarted.sync.stop();
      restarted.workerLoop.stop();
      await restarted.playbackMonitor.stop();
    }
  });

  it("returns running Queue jobs before finished jobs and reports finishedCount", async () => {
    const ctx = await setup();
    apps.push(ctx);
    ctx.app.jobs.stop();
    const setupRes = await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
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
    for (let index = 1; index <= 55; index += 1) {
      ctx.store.insertJob({
        id: `job-done-${index}`,
        itemId: `item-${index}`,
        suggestionId: null,
        status: "succeeded",
        phase: "idle",
        progress: 1,
        error: null,
        warning: null,
        runNow: false,
        position: index,
        createdAt: index,
        plan,
      });
    }
    ctx.store.insertJob({
      id: "job-run",
      itemId: "item-run",
      suggestionId: null,
      status: "running",
      phase: "transcoding",
      progress: 0.4,
      error: null,
      warning: null,
      runNow: false,
      position: 56,
      createdAt: 56,
      plan,
    });
    ctx.store.insertJob({
      id: "job-wait",
      itemId: "item-wait",
      suggestionId: null,
      status: "queued",
      phase: "queued",
      progress: 0,
      error: null,
      warning: null,
      runNow: false,
      position: 57,
      createdAt: 57,
      plan,
    });
    const page = (await (await ctx.app.app.request("/api/jobs?limit=50", { headers })).json()) as {
      items: Array<{ id: string }>;
      finishedCount: number;
      total: number;
    };
    expect(page.items[0]?.id).toBe("job-run");
    expect(page.items[1]?.id).toBe("job-wait");
    expect(page.items[2]?.id).toBe("job-done-55");
    expect(page.items[2]).toMatchObject({ finishedAt: 55 });
    expect(page.finishedCount).toBe(55);
    expect(page.total).toBe(57);
  });

  it("cancels all active jobs and removes Queue rows without deleting History, Review, or media", async () => {
    const ctx = await setup();
    apps.push(ctx);
    ctx.app.jobs.stop();
    const setupRes = await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    ctx.store.upsertInstance({ id: "radarr-queue", kind: "radarr", name: "Radarr", url: "http://radarr", enabled: true });
    const mediaPath = join(ctx.dir, "queue-movie.mkv");
    writeFileSync(mediaPath, "ORIGINAL");
    ctx.store.upsertItem({
      id: "queue-item",
      instanceId: "radarr-queue",
      arrId: 1,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Queue Film",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: mediaPath,
      sizeBytes: 8,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    const statuses = ["queued", "held", "paused", "running", "succeeded", "failed", "cancelled"] as const;
    for (const [position, status] of statuses.entries()) {
      ctx.store.insertJob({
        id: `job-${status}`,
        itemId: "queue-item",
        suggestionId: null,
        status,
        phase: status === "queued" || status === "held" || status === "paused" ? status : "idle",
        progress: 0,
        error: null,
        warning: null,
        runNow: false,
        position,
        plan: {},
        createdAt: position,
      });
    }
    ctx.store.addHistory("queue-item", "failed", 0, 1);
    ctx.store.insertReview({
      id: "review-1",
      jobId: "job-succeeded",
      itemId: "queue-item",
      displayTitle: "Queue Film",
      status: "pending",
      flagged: false,
      flagReason: null,
      sourcePath: mediaPath,
      sidecarPath: join(ctx.dir, "sidecar.mkv"),
      source: { codec: "h264", quality: "HD", sizeBytes: 8, sizePerHourGb: 1, durationSec: 1, tracks: "0 audio / 0 subtitles" },
      sidecar: { codec: "hevc", quality: "HD", sizeBytes: 4, sizePerHourGb: 0.5, durationSec: 1, tracks: "0 audio / 0 subtitles" },
      error: null,
    });

    const queue = await (await ctx.app.app.request("/api/jobs", { headers })).json();
    expect(queue.items).toContainEqual(expect.objectContaining({ id: "job-succeeded", reviewStatus: "pending" }));
    expect(queue.items.filter((job: { reviewStatus?: string }) => job.reviewStatus)).toHaveLength(1);
    expect((await ctx.app.app.request("/api/jobs/cancel-all", { method: "POST" })).status).toBe(401);
    expect((await ctx.app.app.request("/api/jobs/job-failed", { method: "DELETE" })).status).toBe(401);

    const cancelled = await ctx.app.app.request("/api/jobs/cancel-all", { method: "POST", headers });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ ok: true, cancelled: 4 });
    expect(ctx.store.listJobs().filter((job) => job.status === "cancelled")).toHaveLength(5);
    expect(readFileSync(mediaPath, "utf8")).toBe("ORIGINAL");

    ctx.store.insertJob({
      id: "job-active",
      itemId: "queue-item",
      suggestionId: null,
      status: "paused",
      phase: "paused",
      progress: 0,
      error: null,
      warning: null,
      runNow: false,
      position: 99,
      plan: {},
      createdAt: 99,
    });
    expect((await ctx.app.app.request("/api/jobs/job-active", { method: "DELETE", headers })).status).toBe(409);
    expect((await ctx.app.app.request("/api/jobs/job-failed", { method: "DELETE", headers })).status).toBe(200);
    const cleared = await ctx.app.app.request("/api/jobs/finished", { method: "DELETE", headers });
    expect(await cleared.json()).toEqual({ ok: true, removed: 6 });
    expect(ctx.store.listJobs().map((job) => job.id)).toEqual(["job-active"]);
    expect(ctx.store.getJob("job-succeeded")?.status).toBe("succeeded");
    expect(ctx.store.listHistory()).toHaveLength(5);
    expect(ctx.store.listReviews()).toHaveLength(1);
    expect(readFileSync(mediaPath, "utf8")).toBe("ORIGINAL");
  });

  it("finishes an ISO Keep with the promoted MKV inspected and integrations refreshed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-keep-"));
    const reviewDir = mkdtempSync(join(tmpdir(), "opt-review-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const isoPath = join(dir, "movie.iso");
    const sidecarPath = join(reviewDir, "movie-sidecar.mkv");
    writeFileSync(isoPath, "ORIGINAL-ISO");
    const calls: string[] = [];
    const probed: string[] = [];
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      listIso: async () => isoListedFfmpeg,
      probe: async (path) => {
        probed.push(path);
        return {
          format: { duration: "3600" },
          streams: [
            { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
            { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "eng" }, index: 1 },
          ],
        };
      },
      optimizer: async (req) => {
        writeFileSync(sidecarPath, "PROMOTED-MKV");
        return {
          sidecarPath,
          output: { ...req.report, videoCodec: "hevc", sizeBytes: 12, sizePerHourGb: 0.01 },
        };
      },
      fetch: (async (url, init) => {
        const text = String(url);
        calls.push(`${init?.method ?? "GET"} ${text}`);
        if (text.endsWith("/rootfolder")) return Response.json([{ path: dir }]);
        if (text.endsWith("/api/v3/movie")) {
          return new Response(JSON.stringify([
            {
              id: 10,
              title: "Disc Film",
              path: isoPath,
              sizeOnDisk: 12,
              movieFile: { path: isoPath, size: 12, quality: { quality: { name: "Bluray-1080p" } } },
            },
          ]));
        }
        if (text.endsWith("/api/v3/qualityprofile")) {
          return new Response(JSON.stringify([
            {
              id: 1,
              name: "No Upgrades",
              upgradeAllowed: false,
              items: [{ allowed: true, quality: { name: "Bluray-1080p" } }],
            },
          ]));
        }
        if (text.endsWith("/api/v3/movie/10")) {
          return new Response(JSON.stringify({ id: 10, title: "Disc Film", monitored: true, movieFile: { quality: { quality: { name: "Bluray-1080p" } } } }));
        }
        return new Response("{}", { status: 201 });
      }) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "jellyfin", name: "Jellyfin", url: "http://jellyfin", token: "t", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, preferredLanguage: "eng", reviewPath: reviewDir }),
    });
    await created.app.request("/api/library/refresh", { method: "POST", headers });
    await created.inspectPending();
    const suggestions = (await (await created.app.request("/api/suggestions", { headers })).json()) as { items: Array<{ id: string; itemId: string }> };
    await created.app.request("/api/queue", {
      method: "POST",
      headers,
      body: JSON.stringify({ suggestionId: suggestions.items[0]?.id }),
    });
    await vi.waitFor(async () => {
      const review = (await (await created.app.request("/api/review", { headers })).json()) as { items: Array<{ id: string }> };
      expect(review.items).toHaveLength(1);
    });
    const review = (await (await created.app.request("/api/review", { headers })).json()) as { items: Array<{ id: string }> };
    const keep = await created.app.request(`/api/review/${review.items[0]?.id}/keep`, { method: "POST", headers });
    expect(keep.status).toBe(202);
    await vi.waitFor(async () => {
      const pending = (await (await created.app.request("/api/review", { headers })).json()) as { items: unknown[] };
      expect(pending.items).toHaveLength(0);
    });

    const title = (await (await created.app.request(`/api/library/items/${suggestions.items[0]?.itemId}`, { headers })).json()) as {
      item: { path: string; inspected: boolean; report?: { sourceMethod?: string; sourceSig?: string } };
    };
    expect(title.item.path).toBe(join(dir, "movie.mkv"));
    expect(title.item.inspected).toBe(true);
    expect(title.item.report?.sourceMethod).toBe("ffprobe");
    expect(title.item.report?.sourceSig).toBe(`${join(dir, "movie.mkv")}|12`);
    expect(probed).toEqual([join(dir, "movie.mkv")]);
    expect(calls.some((call) => call.includes("POST http://radarr/api/v3/command"))).toBe(true);
    expect(calls.some((call) => call.includes("POST http://jellyfin/Library/Refresh"))).toBe(true);
    expect(calls.some((call) => call.includes("qualityprofile"))).toBe(false);
  });

  it("does not auto-queue a Keep of an over-cap sidecar, and does auto-queue a later Arr upgrade", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-keep-loop-"));
    const reviewDir = mkdtempSync(join(tmpdir(), "opt-keep-loop-review-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const sourcePath = join(dir, "avatar.mkv");
    const sidecarPath = join(reviewDir, "avatar-sidecar.mkv");
    const originalSize = 8_000_000_000;
    const keptSize = 4_000_000_000;
    const upgradeSize = 10_000_000_000;
    sparseMovie(sourcePath, originalSize);
    const movie = {
      id: 10,
      title: "Avatar",
      path: sourcePath,
      sizeOnDisk: originalSize,
      movieFile: { path: sourcePath, size: originalSize, quality: { quality: { name: "Bluray-1080p" } } },
    };
    const arrRefreshes: Array<{ sizeBytes: number; keptSizeBytes: number }> = [];
    let storeRef: { listItems: (type?: "movie") => Array<{ sizeBytes: number; keptSizeBytes?: number }> } | undefined;
    const created = createApp({
      env,
      importQueueDelayMs: 0,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      probe: async () => ({
        format: { duration: "3600" },
        streams: [
          { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "eng" }, index: 1 },
        ],
      }),
      optimizer: async (req) => {
        sparseMovie(sidecarPath, keptSize);
        return {
          sidecarPath,
          output: { ...req.report, videoCodec: "hevc", sizeBytes: keptSize, sizePerHourGb: keptSize / 1024 ** 3 },
        };
      },
      fetch: (async (url, init) => {
        const text = String(url);
        if (text.includes("/api/v3/command") && (init?.method ?? "GET") === "POST") {
          const item = storeRef?.listItems("movie")[0];
          arrRefreshes.push({ sizeBytes: item?.sizeBytes ?? 0, keptSizeBytes: item?.keptSizeBytes ?? 0 });
          return new Response("{}", { status: 201 });
        }
        if (text.endsWith("/api/v3/movie")) return new Response(JSON.stringify([movie]));
        if (text.endsWith("/api/v3/movie/10")) return new Response(JSON.stringify(movie));
        if (text.includes("system/status")) return new Response(JSON.stringify({ appName: "Radarr", version: "5" }));
        if (text.includes("/rootfolder")) return new Response("[]");
        return new Response("{}", { status: 201 });
      }) as typeof fetch,
    });
    storeRef = created.store;
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        reviewPath: reviewDir,
        profileAutoAssign: false,
        suggestionDefaults: { queueNewImports: true },
      }),
    });
    await created.app.request("/api/library/refresh", { method: "POST", headers });
    await created.inspectPending();
    await vi.waitFor(async () => {
      const review = (await (await created.app.request("/api/review", { headers })).json()) as { items: Array<{ id: string }> };
      expect(review.items).toHaveLength(1);
    });
    const review = (await (await created.app.request("/api/review", { headers })).json()) as { items: Array<{ id: string }> };
    const keep = await created.app.request(`/api/review/${review.items[0]?.id}/keep`, { method: "POST", headers });
    expect(keep.status).toBe(202);
    await vi.waitFor(async () => {
      const pending = (await (await created.app.request("/api/review", { headers })).json()) as { items: unknown[] };
      expect(pending.items).toHaveLength(0);
    });
    const jobsAfterKeep = (await (await created.app.request("/api/jobs", { headers })).json()) as { items: Array<{ status: string }> };
    expect(jobsAfterKeep.items.filter((job) => job.status === "queued" || job.status === "held" || job.status === "running")).toEqual([]);
    const history = (await (await created.app.request("/api/history", { headers })).json()) as { items: Array<{ outcome: string }> };
    const kept = history.items.find((row) => row.outcome === "kept");
    expect(kept).toMatchObject({
      comparison: {
        before: { sizeBytes: originalSize, width: 1920, audio: [{ language: "eng", channels: 2 }] },
        after: { sizeBytes: keptSize, codec: "hevc" },
        intentOrigin: "keep",
      },
    });
    expect(JSON.stringify(kept)).not.toContain(dir);
    const home = await (await created.app.request("/api/home", { headers })).json() as { recent: unknown[] };
    expect(home.recent[0]).not.toHaveProperty("comparison");
    expect(arrRefreshes.at(-1)).toEqual({ sizeBytes: keptSize, keptSizeBytes: keptSize });

    movie.path = join(dir, "avatar-kept.mkv");
    movie.movieFile = { ...movie.movieFile, path: movie.path, size: keptSize };
    movie.sizeOnDisk = keptSize;
    const minted = (await (await created.app.request("/api/settings/webhook-token", { method: "POST", headers })).json()) as { token: string };
    const renamed = await created.app.request("/api/hooks/arr", {
      method: "POST",
      headers: { "X-Api-Key": minted.token },
      body: JSON.stringify({ eventType: "Download", movie: { id: 10 } }),
    });
    expect(renamed.status).toBe(200);
    await vi.waitFor(() => {
      expect(created.store.listItems("movie")[0]?.path).toBe(movie.path);
    });
    await created.inspectPending();
    const jobsAfterRename = (await (await created.app.request("/api/jobs", { headers })).json()) as { items: Array<{ status: string }> };
    expect(jobsAfterRename.items.filter((job) => job.status === "queued" || job.status === "held" || job.status === "running")).toEqual([]);

    sparseMovie(movie.path, upgradeSize);
    movie.movieFile = { ...movie.movieFile, size: upgradeSize };
    movie.sizeOnDisk = upgradeSize;
    const upgraded = await created.app.request("/api/hooks/arr", {
      method: "POST",
      headers: { "X-Api-Key": minted.token },
      body: JSON.stringify({ eventType: "Download", movie: { id: 10 } }),
    });
    expect(upgraded.status).toBe(200);
    await vi.waitFor(() => {
      expect(created.store.listItems("movie")[0]?.sizeBytes).toBe(upgradeSize);
    });
    await created.inspectPending();
    await vi.waitFor(async () => {
      const jobs = (await (await created.app.request("/api/jobs", { headers })).json()) as { items: Array<{ status: string }> };
      expect(jobs.items.some((job) => job.status === "queued" || job.status === "held" || job.status === "running" || job.status === "succeeded")).toBe(true);
      const open = (await (await created.app.request("/api/review", { headers })).json()) as { items: unknown[] };
      const active = jobs.items.filter((job) => job.status === "queued" || job.status === "held" || job.status === "running");
      expect(active.length + open.items.length).toBeGreaterThan(0);
    });
  });

  it("rejects writing integrations without a session", async () => {
    const ctx = await setup();
    apps.push(ctx);
    await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const res = await ctx.app.app.request("/api/integrations", {
      method: "POST",
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "secret-key", enabled: true }),
    });
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).not.toContain("secret-key");
    const listed = await ctx.app.app.request("/api/integrations");
    expect(listed.status).toBe(401);
  });

  it("rejects enqueue without a session after first-run is complete", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await ctx.app.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, preferredLanguage: "eng", reviewPath: join(ctx.dir, "review") }),
    });
    const res = await ctx.app.app.request("/api/queue", { method: "POST", body: JSON.stringify({ itemId: "missing" }) });
    expect(res.status).toBe(401);
  });

  it("links history titles that are still in the library and charts kept savings from the last 12 weeks", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    const now = Date.now();
    const week = 7 * 24 * 60 * 60 * 1000;
    const item = {
      instanceId: "radarr-a",
      arrSeriesId: null as number | null,
      arrEpisodeFileId: null as number | null,
      showTitle: null as string | null,
      season: null as number | null,
      episode: null as number | null,
      episodeTitle: null as string | null,
      sizeBytes: 1_000,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [] as string[],
      posterRemoteUrl: null,
      sizeExempt: false,
    };
    ctx.store.upsertItem({
      ...item,
      id: "home-film",
      arrId: 41,
      type: "movie",
      title: "Home Film",
      path: "/movies/home-film.mkv",
    });
    ctx.store.upsertItem({
      ...item,
      id: "home-ep",
      arrId: 42,
      arrSeriesId: 7,
      arrEpisodeFileId: 42,
      type: "episode",
      title: "Home Show",
      showTitle: "Home Show",
      season: 1,
      episode: 2,
      episodeTitle: "Pilot",
      path: "/tv/home-show.mkv",
    });
    ctx.store.addHistory("home-film", "kept", 2_000_000_000, now);
    ctx.store.addHistory("home-film", "kept", 9_000_000_000, now - 13 * week);
    ctx.store.addHistory("home-ep", "discarded", 0, now - 2_000);
    ctx.store.addHistory("gone-title", "failed", 0, now - 3_000);

    const home = await (await ctx.app.app.request("/api/home", { headers })).json() as {
      filesOptimized: number;
      spaceSavedBytes: number;
      activityByDay: Array<{ dayStart: number; bytesSaved: number }>;
      savingsByWeek: Array<{ weekStart: number; bytesSaved: number; files: number }>;
      outcomes: { kept: number; discarded: number; failed: number; flagged: number; cancelled: number; searched: number; removed: number };
      recent: Array<{ displayTitle: string; href?: string }>;
    };
    expect(home.filesOptimized).toBe(2);
    expect(home.spaceSavedBytes).toBe(11_000_000_000);
    expect(home.savingsByWeek).toHaveLength(12);
    expect(home.activityByDay).toHaveLength(30);
    expect(home.activityByDay.reduce((sum, row) => sum + row.bytesSaved, 0)).toBe(2_000_000_000);
    const range = await ctx.app.app.request(`/api/history?from=${now - 3000}&until=${now}&limit=1`, { headers });
    expect(await range.json()).toMatchObject({ total: 2, nextOffset: 1, items: [{ outcome: "discarded" }] });
    const kept = await ctx.app.app.request(`/api/history?from=${now}&until=${now + 1}&q=film&outcome=kept`, { headers });
    expect(await kept.json()).toMatchObject({ total: 1, items: [{ bytesSaved: 2_000_000_000 }] });
    expect((await ctx.app.app.request("/api/history?from=100&until=foo", { headers })).status).toBe(400);
    expect(home.savingsByWeek.reduce((sum, row) => sum + row.bytesSaved, 0)).toBe(2_000_000_000);
    expect(home.savingsByWeek.at(-1)).toMatchObject({ bytesSaved: 2_000_000_000, files: 1 });
    expect(home.savingsByWeek[0]!.weekStart + 11 * week).toBe(home.savingsByWeek[11]!.weekStart);
    expect(home.outcomes).toMatchObject({ kept: 1, discarded: 1, failed: 1, flagged: 0, cancelled: 0, searched: 0, removed: 0 });
    expect(home.recent).toEqual(expect.arrayContaining([
      expect.objectContaining({ displayTitle: "Home Film", href: "/movies/home-film" }),
      expect.objectContaining({ href: "/series/episodes/home-ep" }),
    ]));
    expect(home.recent.find((row) => row.displayTitle === "gone-title")?.href).toBeUndefined();

    const history = await (await ctx.app.app.request("/api/history", { headers })).json() as {
      items: Array<{ displayTitle: string; href?: string }>;
    };
    expect(history.items.find((row) => row.displayTitle === "Home Film")?.href).toBe("/movies/home-film");
    expect(history.items.find((row) => row.href === "/series/episodes/home-ep")).toBeTruthy();
    expect(history.items.find((row) => row.displayTitle === "gone-title")?.href).toBeUndefined();
    ctx.store.deleteLibraryItem("home-film");
    const filtered = await (await ctx.app.app.request("/api/history?q=FILM&outcome=kept&limit=1", { headers })).json() as {
      items: unknown[];
    };
    expect(filtered).toMatchObject({ total: 2, nextOffset: 1, items: [{ displayTitle: "Home Film", bytesSaved: 2_000_000_000 }] });
    expect(filtered.items[0]).not.toHaveProperty("href");
    expect(filtered.items[0]).not.toHaveProperty("comparison");
    expect(await (await ctx.app.app.request("/api/history?outcome=discarded&q=film", { headers })).json()).toMatchObject({ total: 0 });
    expect((await ctx.app.app.request("/api/history?q=film")).status).toBe(401);
  });

  it("does not trust client address headers when proxy trust is disabled", async () => {
    const ctx = await setup();
    apps.push(ctx);
    await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    ctx.store.saveSettings({ ...ctx.store.getSettings(), localAuthBypass: true });

    const res = await ctx.app.app.request("/api/home", {
      headers: { "x-real-ip": "127.0.0.1", "x-forwarded-for": "127.0.0.1" },
    });

    expect(res.status).toBe(401);
    expect((await ctx.app.app.request("/api/work", {
      headers: { "x-real-ip": "127.0.0.1", "x-forwarded-for": "127.0.0.1" },
    })).status).toBe(401);
  });

  it("does not send an Arr API key to an external poster host", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-poster-"));
    const requests: Array<{ url: string; key: string | null }> = [];
    const created = createApp({
      env: loadEnv({ CONFIG_DIR: dir, PORT: "7373" }),
      hardware: async () => ({ backend: "none", cuda: false, vaapi: false, av1: false, reason: null }),
      fetch: (async (input, init) => {
        requests.push({ url: String(input), key: new Headers(init?.headers).get("X-Api-Key") });
        return new Response("poster", { headers: { "content-type": "image/jpeg" } });
      }) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "secret", enabled: true }),
    });
    const instanceId = created.store.listInstances()[0]!.id;
    created.store.upsertItem({
      id: "poster-item", instanceId, arrId: 1, arrSeriesId: null, arrEpisodeFileId: null, type: "movie",
      title: "Film", showTitle: null, season: null, episode: null, episodeTitle: null,
      path: "/movies/film.mkv", sizeBytes: 1, quality: "HD", resolution: "1080", profile: "HD", tags: [],
      posterRemoteUrl: "https://cdn.example/poster.jpg", sizeExempt: false,
    });

    expect((await created.app.request("/api/library/poster-item/poster", { headers })).status).toBe(200);
    expect(requests.at(-1)).toEqual({ url: "https://cdn.example/poster.jpg", key: null });
  });

  it("rejects a review folder that is a sibling of a title inside an Arr root", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    ctx.store.replaceLibraryRoots("radarr-a", ["/mnt/nas/movies"]);

    const res = await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers: { cookie: cookie(setupRes) },
      body: JSON.stringify({ reviewPath: "/mnt/nas/movies/review" }),
    });

    expect(res.status).toBe(400);
  });

  it("reports whether Keep can rename on the review volume", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const movies = join(ctx.dir, "Movies");
    const review = join(ctx.dir, "review-path");
    mkdirSync(movies);
    mkdirSync(review);
    ctx.store.replaceLibraryRoots("radarr-a", [movies]);
    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers: { cookie: cookie(setupRes) },
      body: JSON.stringify({ reviewPath: review }),
    });
    const body = (await (await ctx.app.app.request("/api/settings", { headers: { cookie: cookie(setupRes) } })).json()) as {
      storage?: { sameVolume: boolean; note: string };
    };
    expect(body.storage).toEqual({
      sameVolume: true,
      note: "Keep can rename on this volume.",
    });
  });

  it("rejects malformed Settings input without changing saved values", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const before = ctx.store.getSettings();

    const res = await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers: { cookie: cookie(setupRes) },
      body: JSON.stringify({ concurrency: "many", writeMode: "overwrite" }),
    });

    expect(res.status).toBe(400);
    expect(ctx.store.getSettings()).toEqual(before);
  });

  it("returns not found for missing suggestion and job mutations", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };

    expect((await ctx.app.app.request("/api/suggestions/missing/dismiss", { method: "POST", headers })).status).toBe(404);
    expect((await ctx.app.app.request("/api/jobs/missing/run-now", { method: "POST", headers })).status).toBe(404);
    ctx.store.insertJob({
      id: "finished", itemId: "missing", suggestionId: null, status: "succeeded", phase: "idle", progress: 1,
      error: null, warning: null, runNow: false, createdAt: 1, plan: {},
    });
    expect((await ctx.app.app.request("/api/jobs/finished/run-now", { method: "POST", headers })).status).toBe(409);
  });

  it("creates, lists, and removes suggestion exclusions", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    const added = await ctx.app.app.request("/api/exclusions", {
      method: "POST", headers, body: JSON.stringify({ kind: "path", value: "/archive" }),
    });
    const addedBody = (await added.json()) as { id: string };
    expect((await (await ctx.app.app.request("/api/exclusions", { headers })).json())).toMatchObject({
      exclusions: [{ id: addedBody.id, kind: "path", value: "/archive" }],
    });
    expect((await ctx.app.app.request(`/api/exclusions/${addedBody.id}`, { method: "DELETE", headers })).status).toBe(200);
    expect(await (await ctx.app.app.request("/api/exclusions", { headers })).json()).toEqual({ exclusions: [] });
  });

  it("rejects minting a widget key without a session", async () => {
    const ctx = await setup();
    apps.push(ctx);
    await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const res = await ctx.app.app.request("/api/settings/widget-key", { method: "POST" });
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).not.toMatch(/[a-f0-9]{32}/);
  });

  it("mints a widget key once and exposes hasWidgetKey on settings", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    const minted = (await (await ctx.app.app.request("/api/settings/widget-key", { method: "POST", headers })).json()) as { key: string };
    expect(minted.key).toMatch(/^[a-f0-9]{48}$/);
    const settings = (await (await ctx.app.app.request("/api/settings", { headers })).json()) as { hasWidgetKey: boolean; username: string };
    expect(settings).toMatchObject({ hasWidgetKey: true, username: "ada" });
    expect(JSON.stringify(settings)).not.toContain(minted.key);
  });

  it("returns a bounded job log for an authed operator", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    ctx.store.insertJob({
      id: "job-log",
      itemId: "movie-1",
      suggestionId: null,
      status: "failed",
      phase: "idle",
      progress: 0,
      error: "Hardware encode is unavailable.",
      warning: null,
      runNow: false,
      createdAt: 1,
      plan: {},
    });
    ctx.store.appendJobLog("job-log", "ffmpeg: nack\n");
    const logs = (await (await ctx.app.app.request("/api/jobs/job-log/logs", { headers })).json()) as { log: string };
    expect(logs.log).toContain("ffmpeg: nack");
    expect((await ctx.app.app.request("/api/jobs/job-log/logs")).status).toBe(401);
  });

  it("requires a widget key on a public address", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const res = await ctx.app.app.request("/api/widget", { headers: { "x-real-ip": "8.8.8.8" } });
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).not.toContain("/mnt/nas");
  });

  it("lists ISO files with ffmpeg and never calls ffprobe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    let probeCalls = 0;
    let isoCalls = 0;
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      probe: async () => {
        probeCalls += 1;
        return { format: { duration: "3600" }, streams: [] };
      },
      listIso: async () => {
        isoCalls += 1;
        return isoListedFfmpeg;
      },
      fetch: (async () => new Response("[]")) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    created.store.upsertItem({
      id: `${instanceId}:movie:iso`,
      instanceId,
      arrId: 99,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Disc",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: "/mnt/nas/discs/Example.ISO",
      sizeBytes: 19_000_000_000,
      quality: "Bluray-1080p",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    await created.inspectPending();
    expect(isoCalls).toBe(1);
    expect(probeCalls).toBe(0);
    const report = created.store.getInspection(`${instanceId}:movie:iso`);
    expect(report?.sourceMethod).toBe("iso_ffmpeg");
    expect(report?.listingState).toBe("complete");
    expect(created.store.listErrors()).toHaveLength(0);
  });

  it("returns profile previews and sends search to title pages", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await ctx.app.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, preferredLanguage: "eng", reviewPath: join(ctx.dir, "review") }),
    });
    await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
    const settings = (await (await ctx.app.app.request("/api/settings", { headers })).json()) as { profilePreviews?: Array<{ name: string }>; writeMode?: string };
    expect(settings.writeMode).toBe("sidecar");
    expect(settings.profilePreviews?.[0]?.name).toMatch(/^Polisharr /);
    const search = (await (await ctx.app.app.request("/api/search?q=underdog", { headers })).json()) as { items: Array<{ href: string }> };
    expect(search.items[0]?.href).toMatch(/^\/movies\//);
  });

  it("puts exact titles and prefixes ahead of older substring matches and distinguishes copies", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    for (let n = 1; n <= 22; n++) {
      seedSuggestion(ctx, { id: `old-${n}`, arrId: n, title: `Before Amélie ${n}`, savings: null });
    }
    seedSuggestion(ctx, { id: "next", arrId: 23, title: "Amélie Returns", savings: null });
    seedSuggestion(ctx, { id: "exact", arrId: 24, title: "Amélie", savings: null });
    const search = async (q: string) => (await ctx.app.app.request(`/api/search?q=${encodeURIComponent(q)}`, { headers })).json();
    const result = await search("amelie");
    expect(result.items).toHaveLength(20);
    expect(result.items.slice(0, 2)).toMatchObject([
      { itemId: "exact", displayTitle: "Amélie", quality: "HD", sizeBytes: 1000 },
      { itemId: "next" },
    ]);
    expect(await search("   ")).toEqual({ items: [] });
    expect((await search("radarr returns")).items).toMatchObject([{ itemId: "next" }]);
    seedSuggestion(ctx, { id: "exact", arrId: 24, title: "The Film", savings: null });
    expect((await search("amelie")).items[0].itemId).toBe("next");
    seedSuggestion(ctx, { id: "short", arrId: 25, title: "La Land", savings: null });
    seedSuggestion(ctx, { id: "repeat", arrId: 26, title: "La La Land", savings: null });
    expect((await search("la la land")).items[0].itemId).toBe("repeat");
  });

  it("searches every movie and episode page while preserving library and show totals", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    const read = async (url: string) => (await ctx.app.app.request(`/api/library/${url}`, { headers })).json();
    seedSuggestion(ctx, { id: "one", arrId: 1, title: "Ocean’s One", savings: null });
    seedSuggestion(ctx, { id: "two", arrId: 2, title: "Ocean’s Two", savings: null });
    seedSuggestion(ctx, { id: "three", arrId: 3, title: "The Sea", savings: null });
    expect(await read("movies?limit=1&work=1&q=ocean's")).toMatchObject({
      items: [{ id: "one" }], nextOffset: 1, total: 2, libraryTotal: 3, suggestionCount: 3,
    });
    expect(await read("movies?limit=1&offset=1&q=ocean")).toMatchObject({
      items: [{ id: "two" }], nextOffset: null, total: 2,
    });
    for (const episode of [1, 2]) {
      seedSuggestion(ctx, { id: `ep${episode}`, arrId: episode, type: "episode", title: "Voyáge", season: 2, episode, savings: null });
    }
    expect(await read("series?q=voyage+radarr&work=1")).toMatchObject({
      items: [{ showTitle: "Voyáge", episodeCount: 2, suggestionCount: 2 }], total: 1,
    });
    expect(await read("series?q=absent")).toMatchObject({ items: [], total: 0 });
    const longTitle = Array.from({ length: 20 }, (_, i) => `word${i}`).join(" ");
    seedSuggestion(ctx, { id: "long", arrId: 4, title: longTitle, savings: null });
    expect(await read(`movies?q=${encodeURIComponent(longTitle)}+radarr`)).toMatchObject({ items: [{ id: "long" }] });
    expect(await read(`movies?q=${encodeURIComponent(longTitle)}+missing`)).toMatchObject({ total: 0 });
    expect(await read("series/radarr-a/1/episodes?q=part+2x2")).toMatchObject({ items: [{ id: "ep2" }], total: 1 });
  });

  it("matches literal punctuation and accents identically in suggestions and filtered queueing", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    seedSuggestion(ctx, { id: "yes", arrId: 1, title: "Été 100%_HD", savings: null });
    seedSuggestion(ctx, { id: "no", arrId: 2, title: "Été 1001HD", savings: null });
    const q = "100%_ ete radarr";
    const suggestions = await ctx.app.app.request(`/api/suggestions?q=${encodeURIComponent(q)}`, { headers });
    expect(await suggestions.json()).toMatchObject({ items: [{ itemId: "yes" }], total: 1 });
    const queued = await ctx.app.app.request("/api/suggestions/queue-filtered", {
      method: "POST", headers, body: JSON.stringify({ q }),
    });
    expect(queued.status).toBe(200);
    expect(await queuedItemIds(ctx, headers)).toEqual(["yes"]);
  });

  it("finds a file error by reason and episode and a historical title by words in any order", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    seedSuggestion(ctx, { id: "ep", arrId: 1, title: "Été", type: "episode", season: 4, episode: 3, savings: null });
    ctx.store.setFileError("/movies/ep.mkv", "ep", "Permission denied");
    ctx.store.addHistory("ep", "failed", 0, 10);
    ctx.store.addHistory("removed", "removed", 0, 20, { title: "The Last Café S02E05" });
    const get = async (url: string) => (await ctx.app.app.request(`/api/${url}`, { headers })).json();
    expect(await get("errors?q=denied+4x3+ETE")).toMatchObject({ items: [{ itemId: "ep" }], total: 1 });
    expect(await get("errors?q=denied+missing")).toMatchObject({ items: [], total: 0 });
    expect(await get("history?q=4x3+ete&outcome=failed")).toMatchObject({ items: [{ itemId: "ep" }], total: 1 });
    expect(await get("history?q=cafe+the+2x5")).toMatchObject({ items: [{ itemId: "removed" }], total: 1 });
  });

  it("searches by episode, source and literal punctuation and returns at most twenty titles", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    for (let n = 1; n <= 25; n++) {
      seedSuggestion(ctx, { id: `ep-${n}`, arrId: n, title: "Étude 100%", savings: null, type: "episode", season: 3, episode: n });
    }
    const search = async (q: string) => {
      const response = await ctx.app.app.request(`/api/search?q=${encodeURIComponent(q)}`, { headers });
      return (await response.json() as { items: Array<{ itemId: string }> }).items;
    };
    expect(await search("étude radarr")).toHaveLength(20);
    expect(await search("100% 3x2")).toMatchObject([{ itemId: "ep-2" }]);
    expect(await search("s03e02 part")).toMatchObject([{ itemId: "ep-2" }]);
    expect(await search("100_")).toEqual([]);
  });

  it("validates language choices, rebuilds commentary plans and accepts manual stereo", async () => {
    const ctx = await setup({ probe: async () => ({
      format: { duration: "3600" },
      streams: [
        { codec_type: "video", codec_name: "h264", width: 1920, height: 1080 },
        { index: 1, codec_type: "audio", channels: 6, tags: { language: "eng" } },
        { index: 2, codec_type: "audio", channels: 2, tags: { language: "eng", title: "Commentary" } },
        { index: 3, codec_type: "audio", channels: 2, tags: { language: "spa" } },
      ],
    }) });
    apps.push(ctx);
    const headers = await importQueueReady(ctx, false);
    const save = (patch: object) => ctx.app.app.request("/api/settings", { method: "PUT", headers, body: JSON.stringify(patch) });
    for (const patch of [{ preferredLanguage: "enggg" }, { additionalLanguages: ["und"] }, { additionalLanguages: [1] },
      { suggestionDefaults: { removeCommentary: "yes" } }]) {
      expect((await save(patch)).status).toBe(400);
    }
    await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
    await ctx.app.inspectPending();
    expect((await save({ preferredLanguage: "EN", additionalLanguages: ["es", "spa", "eng"], suggestionDefaults: { removeCommentary: true } })).status).toBe(200);
    expect(ctx.store.getSettings()).toMatchObject({ preferredLanguage: "eng", additionalLanguages: ["spa"] });
    expect(ctx.store.listSuggestions()[0]).toMatchObject({ keepAudio: [1, 3], stripAudio: [2], stereoSource: 1 });
    const id = ctx.store.listSuggestions()[0].itemId;
    expect((await ctx.app.app.request(`/api/library/items/${id}/stereo`, { method: "POST", headers })).status).toBe(200);
  });

  it("remembers dismissed work across rebuilds but offers new work and file upgrades", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await importQueueReady(ctx, false);
    const refresh = async () => {
      await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
      await ctx.app.inspectPending();
    };
    const setRemoval = async (removeNonPreferredAudio: boolean) => {
      const result = await ctx.app.app.request("/api/settings", {
        method: "PUT", headers, body: JSON.stringify({ suggestionDefaults: { removeNonPreferredAudio } }),
      });
      expect(result.status).toBe(200);
    };
    await setRemoval(true);
    await refresh();
    const first = ctx.store.listSuggestions()[0];
    expect(first.stripAudio).toContain(2);
    const dismissed = await ctx.app.app.request(`/api/suggestions/${first.id}/dismiss`, { method: "POST", headers });
    expect(dismissed.status).toBe(200);
    await refresh();
    expect(ctx.store.listSuggestions()).toEqual([]);
    await setRemoval(false);
    expect(ctx.store.listSuggestions()[0]?.keepAudio).toContain(2);
    await setRemoval(true);
    expect(ctx.store.listSuggestions()).toEqual([]);
    ctx.movie.movieFile.size += 1000;
    await refresh();
    expect(ctx.store.listSuggestions()[0]?.stripAudio).toContain(2);
    expect(ctx.probeCalls()).toBe(2);
  });

  it("keeps an unchanged suggestion selected across refresh and updates its quality without probing again", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await importQueueReady(ctx, false);
    const refresh = async () => {
      const response = await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
      expect(response.status).toBe(200);
      await ctx.app.inspectPending();
      return ctx.store.listSuggestions()[0];
    };
    const original = await refresh();
    expect(original?.id).toBeTruthy();
    expect((await refresh())?.id).toBe(original.id);
    ctx.movie.movieFile.quality.quality.name = "Bluray-2160p";
    expect((await refresh())?.now.quality).toBe("Bluray-2160p");
    expect(ctx.probeCalls()).toBe(1);
  });

  it("applies the latest settings across a library larger than one page", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    for (let i = 0; i < 150; i += 1) {
      const id = `film-${i}`;
      seedSuggestion(ctx, { id, arrId: i, title: id, savings: 500 });
      ctx.store.saveInspection(id, {
        sourceSig: `/movies/${id}.mkv|1000`, sourceMethod: "ffprobe", listingState: "complete",
        durationSec: 3600, sizeBytes: 1000, sizePerHourGb: 1, videoCodec: "h264", width: 1920, height: 1080,
        bitDepth: 8, hdr: "none", audio: [], subtitles: [], hasChapters: false, hasAttachments: false,
      });
    }
    const setTranscode = (transcodeBelowHevc: boolean) => ctx.app.app.request("/api/settings", {
      method: "PUT", headers, body: JSON.stringify({ suggestionDefaults: { transcodeBelowHevc } }),
    });
    expect((await setTranscode(true)).status).toBe(200);
    expect(ctx.store.workSummary().suggestions).toBe(150);
    const disabled = setTranscode(false);
    const excluded = ctx.app.app.request("/api/exclusions", {
      method: "POST", headers, body: JSON.stringify({ kind: "path", value: "/other/" }),
    });
    expect((await disabled).status).toBe(200);
    const queued = await ctx.app.app.request("/api/suggestions/queue-filtered", {
      method: "POST", headers, body: JSON.stringify({ filters: {} }),
    });
    expect((await excluded).status).toBe(200);
    expect(await queued.json()).toMatchObject({ queued: 0 });
    expect(ctx.store.workSummary().suggestions).toBe(0);
    expect(ctx.probeCalls()).toBe(0);
  });

  it("recomputes automatic suggestions when their settings are disabled", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    await ctx.app.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, preferredLanguage: "eng", reviewPath: join(ctx.dir, "review") }),
    });
    await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
    await ctx.app.inspectPending();
    expect(((await (await ctx.app.app.request("/api/suggestions", { headers })).json()) as { items: unknown[] }).items).toHaveLength(1);
    const probesBeforeSave = ctx.probeCalls();

    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        suggestionDefaults: {
          removeNonPreferredSubtitles: false,
          removeNonPreferredAudio: false,
          addStereo: false,
          transcodeToSizeCap: false,
          convertMp4ToMkv: true,
        },
      }),
    });

    const settings = (await (await ctx.app.app.request("/api/settings", { headers })).json()) as {
      suggestionDefaults?: Record<string, boolean>;
    };
    const suggestions = (await (await ctx.app.app.request("/api/suggestions", { headers })).json()) as { items: unknown[] };
    expect(settings.suggestionDefaults).toEqual({
      removeCommentary: false,
      removeNonPreferredSubtitles: false,
      removeNonPreferredAudio: false,
      addStereo: false,
      transcodeToSizeCap: false,
      transcodeBelowHevc: false,
      convertMp4ToMkv: true,
      convertIsoToMkv: false,
      searchPreferredLanguage: false,
      queueNewImports: false,
      identifyUnknownLanguages: false,
    });
    expect(suggestions.items).toHaveLength(0);
    expect(ctx.probeCalls()).toBe(probesBeforeSave);
  });

  it("suggests AV1 for already-inspected HEVC on library refresh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null }),
      readable: async () => true,
      probe: async () => ({
        format: { duration: "3600" },
        streams: [
          { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "eng" }, index: 1 },
        ],
      }),
      fetch: (async (url: string) => {
        if (String(url).endsWith("/rootfolder")) return Response.json([{ path: "/mnt/nas/movies" }]);
        if (String(url).includes("/movie")) {
          return new Response(JSON.stringify([{
            id: 10,
            title: "Already HEVC",
            path: "/mnt/nas/movies/hevc.mkv",
            sizeOnDisk: 1_000_000_000,
            movieFile: { path: "/mnt/nas/movies/hevc.mkv", size: 1_000_000_000, quality: { quality: { name: "Bluray-1080p" } } },
            images: [],
          }]));
        }
        if (String(url).includes("system/status")) return new Response(JSON.stringify({ appName: "Radarr", version: "5" }));
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        reviewPath: join(dir, "review"),
        videoTarget: "av1",
        suggestionDefaults: {
          transcodeToSizeCap: false,
          transcodeBelowHevc: false,
          removeNonPreferredSubtitles: false,
          removeNonPreferredAudio: false,
          addStereo: false,
        },
      }),
    });
    await created.app.request("/api/library/refresh", { method: "POST", headers });
    await created.inspectPending();
    expect(((await (await created.app.request("/api/suggestions", { headers })).json()) as { items: unknown[] }).items).toHaveLength(0);

    created.store.saveSettings({
      ...created.store.getSettings(),
      suggestionDefaults: { ...created.store.getSettings().suggestionDefaults, transcodeBelowHevc: true },
    });
    await created.app.request("/api/library/refresh", { method: "POST", headers });
    await created.inspectPending();
    const suggestions = (await (await created.app.request("/api/suggestions", { headers })).json()) as {
      items: Array<{ after?: { codec?: string }; reasons?: string[] }>;
    };
    expect(suggestions.items).toHaveLength(1);
    expect(suggestions.items[0]?.after?.codec).toBe("AV1");
    expect(suggestions.items[0]?.reasons?.some((reason) => reason.includes("HEVC") && reason.includes("AV1"))).toBe(true);
  });

  it("keeps AV1 while the GPU starts and clears the waiting message when it connects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    let releaseHardware: ((hw: HardwareInfo) => void) | undefined;
    const hardwareReady = new Promise<HardwareInfo>((resolve) => {
      releaseHardware = resolve;
    });
    const created = createApp({
      env,
      hardware: () => hardwareReady,
      readable: async () => true,
      probe: async () => ({
        format: { duration: "3600" },
        streams: [
          { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "eng" }, index: 1 },
        ],
      }),
      fetch: (async (url: string) => {
        if (String(url).endsWith("/rootfolder")) return Response.json([{ path: "/mnt/nas/movies" }]);
        if (String(url).includes("/movie")) {
          return new Response(JSON.stringify([{
            id: 10,
            title: "Already HEVC",
            path: "/mnt/nas/movies/hevc.mkv",
            sizeOnDisk: 1_000_000_000,
            movieFile: { path: "/mnt/nas/movies/hevc.mkv", size: 1_000_000_000, quality: { quality: { name: "Bluray-1080p" } } },
            images: [],
          }]));
        }
        if (String(url).includes("system/status")) return new Response(JSON.stringify({ appName: "Radarr", version: "5" }));
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        reviewPath: join(dir, "review"),
        videoTarget: "av1",
        suggestionDefaults: {
          transcodeToSizeCap: false,
          transcodeBelowHevc: true,
          removeNonPreferredSubtitles: false,
          removeNonPreferredAudio: false,
          addStereo: false,
        },
      }),
    });
    await created.app.request("/api/library/refresh", { method: "POST", headers });
    await created.inspectPending();
    const waiting = await (await created.app.request("/api/suggestions", { headers })).json();
    expect(waiting.items).toMatchObject([{ after: { codec: "AV1" }, warning: expect.stringContaining("Waiting for an AV1 encoder") }]);
    const filtered = await created.app.request("/api/suggestions?hardwareWarning=true", { headers });
    expect(await filtered.json()).toMatchObject({ total: 1 });

    releaseHardware?.({ backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null });
    await vi.waitFor(async () => {
      const suggestions = (await (await created.app.request("/api/suggestions", { headers })).json()) as {
        items: Array<{ after?: { codec?: string } }>;
      };
      expect(suggestions.items).toMatchObject([{ after: { codec: "AV1" }, warning: null }]);
    });
  });

  it("lets a movie encode target override the house HEVC target for AV1 suggestions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null }),
      readable: async () => true,
      probe: async () => ({
        format: { duration: "3600" },
        streams: [
          { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "eng" }, index: 1 },
        ],
      }),
      fetch: (async (url: string) => {
        if (String(url).endsWith("/rootfolder")) return Response.json([{ path: "/mnt/nas/movies" }]);
        if (String(url).includes("/movie")) {
          return new Response(JSON.stringify([{
            id: 10,
            title: "Already HEVC",
            path: "/mnt/nas/movies/hevc.mkv",
            sizeOnDisk: 1_000_000_000,
            movieFile: { path: "/mnt/nas/movies/hevc.mkv", size: 1_000_000_000, quality: { quality: { name: "Bluray-1080p" } } },
            images: [],
          }]));
        }
        if (String(url).includes("system/status")) return new Response(JSON.stringify({ appName: "Radarr", version: "5" }));
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        reviewPath: join(dir, "review"),
        movieVideoTarget: "hevc",
        tvVideoTarget: "av1",
        suggestionDefaults: {
          transcodeToSizeCap: false,
          transcodeBelowHevc: true,
          removeNonPreferredSubtitles: false,
          removeNonPreferredAudio: false,
          addStereo: false,
        },
      }),
    });
    await created.app.request("/api/library/refresh", { method: "POST", headers });
    await created.inspectPending();
    expect(((await (await created.app.request("/api/suggestions", { headers })).json()) as { items: unknown[] }).items).toHaveLength(0);
    const itemId = created.store.listItems("movie")[0]?.id ?? "";
    const saved = await created.app.request(`/api/library/items/${itemId}/video-target`, {
      method: "POST",
      headers,
      body: JSON.stringify({ videoTarget: "av1" }),
    });
    expect(saved.status).toBe(200);
    const body = (await saved.json()) as { item?: { videoTarget?: string }; healthyCount?: number; suggestionCount?: number };
    expect(body.item?.videoTarget).toBe("av1");
    expect(body.healthyCount).toBe(0);
    expect(body.suggestionCount).toBe(1);
    const suggestions = (await (await created.app.request("/api/suggestions", { headers })).json()) as {
      items: Array<{ after?: { codec?: string } }>;
    };
    expect(suggestions.items).toHaveLength(1);
    expect(suggestions.items[0]?.after?.codec).toBe("AV1");
  });

  it("lets a series encode target override the house target for every episode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null }),
      readable: async () => true,
      probe: async () => ({
        format: { duration: "1369" },
        streams: [
          { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "eng" }, index: 1 },
        ],
      }),
      fetch: (async (url: string) => {
        if (String(url).includes("system/status")) return new Response(JSON.stringify({ appName: "Sonarr", version: "4" }));
        return new Response("[]");
      }) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "sonarr", name: "Sonarr", url: "http://sonarr:8989", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        reviewPath: join(dir, "review"),
        videoTarget: "hevc",
        suggestionDefaults: {
          transcodeToSizeCap: false,
          transcodeBelowHevc: true,
          removeNonPreferredSubtitles: false,
          removeNonPreferredAudio: false,
          addStereo: false,
        },
      }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    created.store.upsertItem({
      id: `${instanceId}:episode:10`,
      instanceId,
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
      sizeBytes: 1_000_000_000,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    await created.inspectPending();
    expect(((await (await created.app.request("/api/suggestions", { headers })).json()) as { items: unknown[] }).items).toHaveLength(0);
    const saved = await created.app.request(`/api/library/series/${instanceId}/42/video-target`, {
      method: "POST",
      headers,
      body: JSON.stringify({ videoTarget: "av1" }),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ videoTarget: "av1", healthyCount: 0, suggestionCount: 1 });
    const series = (await (await created.app.request("/api/library/series", { headers })).json()) as {
      items: Array<{ videoTarget?: string | null; healthyCount?: number; suggestionCount?: number }>;
    };
    expect(series.items[0]?.videoTarget).toBe("av1");
    expect(series.items[0]?.healthyCount).toBe(0);
    expect(series.items[0]?.suggestionCount).toBe(1);
    const suggestions = (await (await created.app.request("/api/suggestions", { headers })).json()) as {
      items: Array<{ after?: { codec?: string } }>;
    };
    expect(suggestions.items).toHaveLength(1);
    expect(suggestions.items[0]?.after?.codec).toBe("AV1");
  });

  it("uses the TV encode target for episodes and keeps a series pin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null }),
      readable: async () => true,
      probe: async () => ({
        format: { duration: "1369" },
        streams: [
          { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "eng" }, index: 1 },
        ],
      }),
      fetch: (async (url: string) => {
        if (String(url).includes("system/status")) return new Response(JSON.stringify({ appName: "Sonarr", version: "4" }));
        return new Response("[]");
      }) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "sonarr", name: "Sonarr", url: "http://sonarr:8989", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        reviewPath: join(dir, "review"),
        movieVideoTarget: "hevc",
        tvVideoTarget: "hevc",
        suggestionDefaults: {
          transcodeToSizeCap: false,
          transcodeBelowHevc: true,
          removeNonPreferredSubtitles: false,
          removeNonPreferredAudio: false,
          addStereo: false,
        },
      }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    const itemId = `${instanceId}:episode:10`;
    created.store.upsertItem({
      id: itemId,
      instanceId,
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
      sizeBytes: 1_000_000_000,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    await created.inspectPending();
    expect(((await (await created.app.request("/api/suggestions", { headers })).json()) as { items: unknown[] }).items).toHaveLength(0);

    const saved = await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ tvVideoTarget: "av1" }),
    });
    expect(saved.status).toBe(200);
    const suggestions = (await (await created.app.request("/api/suggestions", { headers })).json()) as {
      items: Array<{ after?: { codec?: string } }>;
    };
    expect(suggestions.items).toHaveLength(1);
    expect(suggestions.items[0]?.after?.codec).toBe("AV1");
    const title = (await (await created.app.request(`/api/library/items/${encodeURIComponent(itemId)}`, { headers })).json()) as {
      item?: { videoTarget?: string | null };
      settings?: { movieVideoTarget?: string; tvVideoTarget?: string };
    };
    expect(title.settings).toMatchObject({ movieVideoTarget: "hevc", tvVideoTarget: "av1" });
    expect(title.item?.videoTarget ?? null).toBeNull();

    const pinned = await created.app.request(`/api/library/series/${instanceId}/42/video-target`, {
      method: "POST",
      headers,
      body: JSON.stringify({ videoTarget: "hevc" }),
    });
    expect(pinned.status).toBe(200);
    expect(((await (await created.app.request("/api/suggestions", { headers })).json()) as { items: unknown[] }).items).toHaveLength(0);
    const pinnedTitle = (await (await created.app.request(`/api/library/items/${encodeURIComponent(itemId)}`, { headers })).json()) as {
      item?: { videoTarget?: string | null };
    };
    expect(pinnedTitle.item?.videoTarget).toBe("hevc");
  });

  it("lets a series prefer stereo so 5.1 episodes get a stereo suggestion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      probe: async () => ({
        format: { duration: "1369" },
        streams: [
          { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "ac3", channels: 6, tags: { language: "eng" }, index: 1 },
        ],
      }),
      fetch: (async (url: string) => {
        if (String(url).includes("system/status")) return new Response(JSON.stringify({ appName: "Sonarr", version: "4" }));
        return new Response("[]");
      }) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "sonarr", name: "Sonarr", url: "http://sonarr:8989", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        reviewPath: join(dir, "review"),
        suggestionDefaults: {
          transcodeToSizeCap: false,
          transcodeBelowHevc: false,
          removeNonPreferredSubtitles: false,
          removeNonPreferredAudio: false,
          addStereo: true,
        },
      }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    created.store.upsertItem({
      id: `${instanceId}:episode:10`,
      instanceId,
      arrId: 10,
      arrSeriesId: 42,
      arrEpisodeFileId: 10,
      type: "episode",
      title: "Pilot",
      showTitle: "Kids Show",
      season: 1,
      episode: 1,
      episodeTitle: "Pilot",
      path: "/tv/kids.mkv",
      sizeBytes: 1_000_000_000,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    await created.inspectPending();
    const before = (await (await created.app.request("/api/suggestions", { headers })).json()) as {
      items: Array<{ actions?: string[]; keepAudio?: number[]; stripAudio?: number[]; reasons?: string[] }>;
    };
    expect(before.items).toHaveLength(1);
    expect(before.items[0]?.actions).toEqual(["add_stereo"]);
    expect(before.items[0]?.keepAudio).toEqual([1]);
    expect(before.items[0]?.stripAudio).toEqual([]);
    expect(before.items[0]?.reasons?.some((reason) => /Add an AAC stereo track/i.test(reason))).toBe(true);
    const seriesBefore = (await (await created.app.request("/api/library/series", { headers })).json()) as {
      items: Array<{ healthyCount?: number; suggestionCount?: number }>;
    };
    expect(seriesBefore.items[0]?.healthyCount).toBe(0);
    expect(seriesBefore.items[0]?.suggestionCount).toBe(1);
    const saved = await created.app.request(`/api/library/series/${instanceId}/42/audio-mix`, {
      method: "POST",
      headers,
      body: JSON.stringify({ audioMix: "stereo" }),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ audioMix: "stereo", healthyCount: 0, suggestionCount: 1 });
    const suggestions = (await (await created.app.request("/api/suggestions", { headers })).json()) as {
      items: Array<{
        reasons?: string[];
        keepAudio?: number[];
        stripAudio?: number[];
        actions?: string[];
        after?: { tracks?: string[] };
      }>;
    };
    expect(suggestions.items).toHaveLength(1);
    expect(suggestions.items[0]?.actions).toEqual(expect.arrayContaining(["tracks", "add_stereo"]));
    expect(suggestions.items[0]?.keepAudio).toEqual([]);
    expect(suggestions.items[0]?.stripAudio).toEqual([1]);
    expect(suggestions.items[0]?.reasons?.some((reason) => /Replace surround/i.test(reason))).toBe(true);
    expect(suggestions.items[0]?.after?.tracks?.some((track) => /AAC 2\.0/i.test(track))).toBe(true);
    expect(suggestions.items[0]?.after?.tracks?.some((track) => /5\.1|ac3/i.test(track))).toBe(false);
  });

  it("marks a surround-only movie unhealthy while Add stereo from surround audio is on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      probe: async () => ({
        format: { duration: "3600" },
        streams: [
          { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "ac3", channels: 6, tags: { language: "eng" }, index: 1 },
        ],
      }),
      fetch: (async (url: string) => {
        if (String(url).includes("system/status")) return new Response(JSON.stringify({ appName: "Radarr", version: "5" }));
        return new Response("[]");
      }) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        reviewPath: join(dir, "review"),
        suggestionDefaults: { addStereo: true, transcodeToSizeCap: false, transcodeBelowHevc: false },
      }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    created.store.upsertItem({
      id: `${instanceId}:movie:10`,
      instanceId,
      arrId: 10,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Surround Only",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: "/mnt/nas/movies/surround-only.mkv",
      sizeBytes: 1_000_000_000,
      quality: "Bluray-1080p",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    await created.inspectPending();

    const unhealthy = (await (await created.app.request("/api/library/movies", { headers })).json()) as {
      healthyCount: number;
      suggestionCount: number;
      items: Array<{ reasons?: string[] }>;
    };
    expect(unhealthy.healthyCount).toBe(0);
    expect(unhealthy.suggestionCount).toBe(1);
    expect(unhealthy.items[0]?.reasons?.some((reason) => /Add an AAC stereo track/i.test(reason))).toBe(true);

    const saved = await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ suggestionDefaults: { addStereo: false } }),
    });
    expect(saved.status).toBe(200);
    const healthy = (await (await created.app.request("/api/library/movies", { headers })).json()) as {
      healthyCount: number;
      suggestionCount: number;
      items: Array<{ reasons?: string[] }>;
    };
    expect(healthy.healthyCount).toBe(1);
    expect(healthy.suggestionCount).toBe(0);
    expect(healthy.items[0]?.reasons ?? []).toEqual([]);
  });

  it("shows the same track changes before queueing and on both episodes sharing a queued file", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    const path = "/media/series/Two Parts.mkv";
    for (const episode of [1, 2]) {
      seedSuggestion(ctx, { id: `ep${episode}`, title: "Two Parts", type: "episode", episode, path, arrId: episode, savings: null });
    }
    const source = ctx.store.getSuggestion("sug-ep1")!;
    ctx.store.saveSuggestion("ep1", {
      ...source, actions: ["add_stereo"], stereoSource: 1, stripAudio: [1], keepSubs: [2], stripSubs: [3],
    });
    const read = async (id: string) => (await ctx.app.app.request(`/api/library/items/${id}`, { headers })).json();
    const plan = {
      video: { kind: "copy" }, writeMode: "sidecar",
      audio: [{ index: 1, op: "replace_downmix", channels: 2 }],
      subtitles: [{ index: 2, op: "keep" }, { index: 3, op: "remove" }],
    };
    expect(await read("ep1")).toMatchObject({ item: { suggestedPlan: plan, existingWork: null } });
    const queued = await ctx.app.app.request("/api/queue", {
      method: "POST", headers, body: JSON.stringify({ suggestionId: source.id }),
    });
    expect(queued.status).toBe(200);
    for (const id of ["ep1", "ep2"]) {
      const detail = await read(id);
      expect(detail).toMatchObject({ item: { suggestedPlan: null, existingWork: { destination: "queue", plan } } });
      expect(JSON.stringify(detail)).not.toContain("approvedInput");
    }
  });

  it("keeps replacement searches separate from plans on the movie page", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const headers = await readyToQueue(ctx);
    seedSuggestion(ctx, { id: "film", title: "First Snow", arrId: 1, savings: null });
    ctx.store.saveSuggestion("film", { ...ctx.store.getSuggestion("sug-film")!, actions: ["search_language"] });
    const detail = await ctx.app.app.request("/api/library/items/film", { headers });
    expect(await detail.json()).toMatchObject({
      item: { suggestion: { actions: ["search_language"] }, suggestedPlan: null, existingWork: null },
    });
  });

  it("rejects a do-nothing custom plan with a field error", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await ctx.app.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, preferredLanguage: "eng", reviewPath: join(ctx.dir, "review") }),
    });
    await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
    await ctx.app.inspectPending();
    const movies = (await (await ctx.app.app.request("/api/library/movies", { headers })).json()) as {
      items: Array<{ id: string; videoLabel?: string; report?: unknown }>;
    };
    const id = movies.items[0]?.id ?? "";
    expect(movies.items[0]?.videoLabel).toMatch(/h264/i);
    expect(movies.items[0]?.report).toBeUndefined();
    const title = (await (await ctx.app.app.request(`/api/library/items/${id}`, { headers })).json()) as { item: { report?: { durationSec?: number } } };
    expect(title.item.report?.durationSec).toBeGreaterThan(0);
    const empty = await ctx.app.app.request(`/api/library/items/${id}/plan`, { method: "POST", headers, body: JSON.stringify({ draft: {} }) });
    expect(empty.status).toBe(400);
    const body = (await empty.json()) as { errors?: Array<{ field: string }> };
    expect(body.errors?.[0]?.field).toBe("plan");
  });

  it("removes the automatic suggestion when a custom plan is queued", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await ctx.app.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, preferredLanguage: "eng", reviewPath: join(ctx.dir, "review") }),
    });
    await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
    await ctx.app.inspectPending();
    const movies = (await (await ctx.app.app.request("/api/library/movies", { headers })).json()) as {
      items: Array<{ id: string; reasons: string[]; suggestion: { id: string } | null }>;
    };
    const id = movies.items[0]?.id ?? "";
    const suggestionId = movies.items[0]?.suggestion?.id;
    expect(suggestionId).toBeTruthy();
    const queued = await ctx.app.app.request(`/api/library/items/${id}/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({ draft: { video: { mode: "quality", quality: 22 } } }),
    });
    expect(queued.status).toBe(200);
    const suggestions = (await (await ctx.app.app.request("/api/suggestions", { headers })).json()) as { items: Array<{ id: string }> };
    expect(suggestions.items.some((row) => row.id === suggestionId)).toBe(false);
    const after = (await (await ctx.app.app.request("/api/library/movies", { headers })).json()) as {
      items: Array<{ id: string; reasons: string[]; suggestion: { id: string } | null }>;
    };
    expect(after.items[0]?.suggestion).toBeNull();
    const jobs = (await (await ctx.app.app.request("/api/jobs", { headers })).json()) as { items: Array<{ status: string }> };
    if (jobs.items.some((job) => job.status === "queued" || job.status === "running" || job.status === "held")) {
      expect(after.items[0]?.reasons.some((reason) => /encoder quality/i.test(reason) || /quality/i.test(reason))).toBe(true);
    }
    const bulk = await ctx.app.app.request("/api/queue", {
      method: "POST",
      headers,
      body: JSON.stringify({ suggestionId }),
    });
    expect(bulk.status).toBe(400);
  });

  it("rejects downscale on a copy-mode custom plan without a type assertion", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await ctx.app.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await ctx.app.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, preferredLanguage: "eng", reviewPath: join(ctx.dir, "review") }),
    });
    await ctx.app.app.request("/api/library/refresh", { method: "POST", headers });
    await ctx.app.inspectPending();
    const movies = (await (await ctx.app.app.request("/api/library/movies", { headers })).json()) as { items: Array<{ id: string }> };
    const id = movies.items[0]?.id ?? "";
    const res = await ctx.app.app.request(`/api/library/items/${id}/plan`, {
      method: "POST",
      headers,
      body: JSON.stringify({ draft: { video: { mode: "copy", downscale1080p: true } } }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { errors?: Array<{ field: string }> };
    expect(body.errors?.[0]?.field).toBe("video.downscale1080p");
  });

  it("ends inspect after unreadable files and does not leave pending work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    let missingReads = 0;
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async (path) => {
        if (path.includes("missing")) missingReads += 1;
        return !path.includes("missing");
      },
      probe: async () => ({
        format: { duration: "3600" },
        streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080 }],
      }),
      fetch: (async () => new Response("[]")) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    created.store.upsertItem({
      id: `${instanceId}:movie:ok`,
      instanceId,
      arrId: 1,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Ok",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: "/mnt/nas/ok.mkv",
      sizeBytes: 1_000,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    created.store.upsertItem({
      id: `${instanceId}:movie:missing`,
      instanceId,
      arrId: 2,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Missing",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: "/mnt/nas/missing.mkv",
      sizeBytes: 1_000,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    await created.inspectPending();
    const state = created.store.getInspectState();
    expect(state.walking).toBe(false);
    expect(state.pending).toBe(0);
    expect(state.failed).toBe(1);
    expect(created.store.getInspection(`${instanceId}:movie:ok`)).toBeTruthy();
    expect(created.store.listErrors().some((e) => e.path.includes("missing"))).toBe(true);
    expect(missingReads).toBe(1);
    await created.inspectPending();
    expect(missingReads).toBe(1);
    expect(created.store.getInspectState().pending).toBe(0);
    expect(created.store.getInspectState().walking).toBe(false);
  });

  it("does not reset leftover count when inspect is already walking", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let probes = 0;
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      probe: async () => {
        probes += 1;
        if (probes === 2) await gate;
        return {
          format: { duration: "3600" },
          streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080 }],
        };
      },
      fetch: (async () => new Response("[]")) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    for (const name of ["one", "two"] as const) {
      created.store.upsertItem({
        id: `${instanceId}:movie:${name}`,
        instanceId,
        arrId: name === "one" ? 1 : 2,
        arrSeriesId: null,
        arrEpisodeFileId: null,
        type: "movie",
        title: name,
        showTitle: null,
        season: null,
        episode: null,
        episodeTitle: null,
        path: `/mnt/nas/${name}.mkv`,
        sizeBytes: 1_000,
        quality: "HD",
        resolution: "1080",
        profile: "HD",
        tags: [],
        posterRemoteUrl: null,
        sizeExempt: false,
      });
    }
    const first = created.inspectPending();
    await vi.waitFor(() => {
      expect(created.store.getInspectState().pending).toBe(1);
    });
    const during = created.store.getInspectState().pending;
    const second = created.inspectPending();
    expect(created.store.getInspectState().pending).toBe(during);
    release();
    await first;
    await second;
    expect(probes).toBe(2);
    expect(created.store.getInspectState().pending).toBe(0);
    expect(created.store.getInspectState().walking).toBe(false);
  });

  it("does not count episodes without a file path as leftover inspect work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      probe: async () => ({
        format: { duration: "3600" },
        streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080 }],
      }),
      fetch: (async () => new Response("[]")) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    await created.app.request("/api/integrations", {
      method: "POST",
      headers: { cookie: cookie(setupRes) },
      body: JSON.stringify({ kind: "sonarr", name: "Sonarr", url: "http://sonarr:8989", apiKey: "k", enabled: true }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    created.store.upsertItem({
      id: `${instanceId}:episode:1`,
      instanceId,
      arrId: 1,
      arrSeriesId: 9,
      arrEpisodeFileId: null,
      type: "episode",
      title: "Star Wars Rebels",
      showTitle: "Star Wars Rebels",
      season: 1,
      episode: 1,
      episodeTitle: "Spark",
      path: "",
      sizeBytes: 0,
      quality: "",
      resolution: "",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    await created.inspectPending();
    expect(created.store.getInspectState().pending).toBe(0);
    expect(created.store.getInspection(`${instanceId}:episode:1`)).toBeUndefined();
  });

  it("drops leftover count when a file starts inspecting, not only after it finishes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      probe: async () => {
        await gate;
        return {
          format: { duration: "3600" },
          streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080 }],
        };
      },
      fetch: (async () => new Response("[]")) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    created.store.upsertItem({
      id: `${instanceId}:movie:slow`,
      instanceId,
      arrId: 1,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Slow",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: "/mnt/nas/slow.mkv",
      sizeBytes: 1_000,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    const walk = created.inspectPending();
    await vi.waitFor(() => {
      expect(created.store.getInspectState().pending).toBe(0);
    });
    expect(created.store.getInspectState().walking).toBe(true);
    release();
    await walk;
    expect(created.store.getInspectState().walking).toBe(false);
  });

  it("lists this machine as the only encode node without a cluster token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373", POLISHARR_NODE_NAME: "homeserver" });
    const hw: HardwareInfo = { backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null };
    const created = createApp({ env, hardware: async () => hw });
    apps.push({ store: created.store, app: created });
    expect((await created.app.request("/api/nodes")).status).toBe(401);
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    const listed = await created.app.request("/api/nodes", { headers });
    const body = (await listed.json()) as {
      thisNodeId: string;
      defaultEncodeNodeId: string;
      nodes: Array<{ name: string; role: string; roleLabel: string; thisNode: boolean; hardwareLabel: string; concurrency: number; online: boolean }>;
    };
    expect(body.nodes).toHaveLength(1);
    expect(body.nodes[0]?.name).toBe("homeserver");
    expect(body.nodes[0]?.role).toBe("standalone");
    expect(body.nodes[0]?.roleLabel).toBe("This machine");
    expect(body.nodes[0]?.thisNode).toBe(true);
    expect(body.nodes[0]?.online).toBe(true);
    expect(body.nodes[0]?.hardwareLabel).toBe("NVIDIA GPU, AV1 encoder listed");
    expect(body.nodes[0]?.concurrency).toBe(1);
    expect(body.defaultEncodeNodeId).toBe(body.thisNodeId);
    const settings = (await (await created.app.request("/api/settings", { headers })).json()) as { hasClusterToken?: boolean; thisNodeId?: string };
    expect(settings.hasClusterToken).toBe(false);
    expect(settings.thisNodeId).toBe(body.thisNodeId);
  });

  it("lets a worker hello a master and marks it offline after the stale window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    let now = 1_000;
    const env = loadEnv({
      CONFIG_DIR: dir,
      PORT: "7373",
      POLISHARR_ROLE: "master",
      POLISHARR_NODE_NAME: "homeserver",
      POLISHARR_CLUSTER_TOKEN: "cluster-secret",
    });
    const hw: HardwareInfo = { backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null };
    const created = createApp({ env, hardware: async () => hw, clock: () => now });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    const denied = await created.app.request("/api/cluster/hello", {
      method: "POST",
      body: JSON.stringify({ nodeId: "worker-1", name: "5090", version: "0.2.18", hardware: hw, concurrency: 1 }),
    });
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ error: "The cluster token is wrong." });
    const hello = await created.app.request("/api/cluster/hello", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "worker-1", name: "5090", version: "0.2.18", hardware: hw, concurrency: 1 }),
    });
    expect(hello.status).toBe(200);
    const listed = (await (await created.app.request("/api/nodes", { headers })).json()) as {
      nodes: Array<{ id: string; name: string; role: string; online: boolean; thisNode: boolean }>;
      defaultEncodeNodeId: string;
    };
    const worker = listed.nodes.find((node) => node.id === "worker-1");
    const masterNode = listed.nodes.find((node) => node.thisNode);
    expect(worker).toMatchObject({ name: "5090", role: "worker", online: true });
    expect(masterNode).toMatchObject({ name: "homeserver", role: "master", online: true });
    now = 1_000 + 60_000 + 1;
    const stale = (await (await created.app.request("/api/nodes", { headers })).json()) as {
      nodes: Array<{ id: string; online: boolean }>;
    };
    expect(stale.nodes.find((node) => node.id === "worker-1")?.online).toBe(false);
    const beat = await created.app.request("/api/cluster/heartbeat", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "worker-1", hardware: hw, concurrency: 1 }),
    });
    expect(beat.status).toBe(200);
    const fresh = (await (await created.app.request("/api/nodes", { headers })).json()) as {
      nodes: Array<{ id: string; online: boolean }>;
    };
    expect(fresh.nodes.find((node) => node.id === "worker-1")?.online).toBe(true);
    const unknown = await created.app.request("/api/cluster/heartbeat", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "missing", hardware: hw }),
    });
    expect(unknown.status).toBe(404);
    const saved = await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ defaultEncodeNodeId: "worker-1" }),
    });
    expect(saved.status).toBe(200);
    const settings = (await (await created.app.request("/api/settings", { headers })).json()) as { defaultEncodeNodeId: string };
    expect(settings.defaultEncodeNodeId).toBe("worker-1");
  });

  it("keeps the master online so an AV1 target still applies after the stale window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-master-presence-"));
    let now = 5_000_000;
    const env = loadEnv({
      CONFIG_DIR: dir,
      PORT: "7373",
      POLISHARR_ROLE: "master",
      POLISHARR_NODE_NAME: "homeserverarc",
    });
    const hw: HardwareInfo = { backend: "vaapi", cuda: false, vaapi: true, av1: true, qsv: true, reason: null };
    const created = createApp({
      env,
      hardware: async () => hw,
      clock: () => now,
      nodeHeartbeatMs: 20,
      fetch: (async () => new Response("{}", { status: 404 })) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: "secret12" }),
    });
    const headers = { cookie: cookie(setupRes), "content-type": "application/json" };
    await vi.waitFor(() => {
      const node = created.store.getNode(created.store.localNodeId());
      expect(node?.hardware.av1).toBe(true);
      expect(node != null && node.lastSeen <= now && now - node.lastSeen <= NODE_STALE_MS).toBe(true);
    });
    const instanceId = created.store.upsertInstance({ kind: "sonarr", name: "Sonarr", url: "http://sonarr:8989", enabled: true });
    const itemId = `${instanceId}:episode:4`;
    const sourcePath = join(dir, "library", "boys-club.mkv");
    created.store.upsertItem({
      id: itemId,
      instanceId,
      arrId: 4,
      arrSeriesId: 40,
      arrEpisodeFileId: null,
      type: "episode",
      title: "Parks and Recreation",
      showTitle: "Parks and Recreation",
      season: 1,
      episode: 4,
      episodeTitle: "Boys' Club",
      path: sourcePath,
      sizeBytes: 500_000_000,
      quality: "Bluray-1080p",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    created.store.saveInspection(itemId, {
      sourceSig: `${sourcePath}|500000000`,
      sourceMethod: "ffprobe",
      listingState: "complete",
      durationSec: 1200,
      sizeBytes: 500_000_000,
      sizePerHourGb: 1.5,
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
    created.store.setSeriesVideoTarget(instanceId, 40, "av1");
    const saved = await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        reviewPath: join(dir, "review"),
        tvVideoTarget: "av1",
        suggestionDefaults: {
          transcodeBelowHevc: true,
          transcodeToSizeCap: false,
          addStereo: false,
          removeNonPreferredAudio: false,
          removeNonPreferredSubtitles: false,
        },
      }),
    });
    expect(saved.status).toBe(200);
    now += NODE_STALE_MS + 5_000;
    const node = created.store.getNode(created.store.localNodeId());
    expect(node).toBeTruthy();
    created.store.upsertNode({ ...node!, lastSeen: now - NODE_STALE_MS - 1 });
    const recomputed = await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ movieVideoTarget: "av1" }),
    });
    expect(recomputed.status).toBe(200);
    await vi.waitFor(async () => {
      const fresh = created.store.getNode(created.store.localNodeId());
      expect(fresh != null && fresh.lastSeen <= now && now - fresh.lastSeen <= NODE_STALE_MS).toBe(true);
      const suggestions = (await (await created.app.request("/api/suggestions", { headers })).json()) as {
        items: Array<{ reasons?: string[]; after?: { codec?: string } }>;
      };
      expect(suggestions.items[0]?.after?.codec).toBe("AV1");
      expect(suggestions.items[0]?.reasons).toContain("This video is H.264. Re-encode to AV1.");
    });
    const work = (await (await created.app.request("/api/work", { headers })).json()) as {
      nodes: Array<{ name: string; online: boolean }>;
    };
    expect(work.nodes.find((row) => row.name === "homeserverarc")?.online).toBe(true);
    const title = (await (await created.app.request(`/api/library/items/${encodeURIComponent(itemId)}`, { headers })).json()) as {
      av1Available?: boolean;
    };
    expect(title.av1Available).toBe(true);
  });

  it("shows each node's Polisharr version and ffmpeg build, and keeps a build a heartbeat does not repeat", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-node-build-"));
    const env = loadEnv({
      CONFIG_DIR: dir,
      PORT: "7373",
      POLISHARR_ROLE: "master",
      POLISHARR_NODE_NAME: "homeserver",
      POLISHARR_CLUSTER_TOKEN: "cluster-secret",
    });
    const hw: HardwareInfo = { backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null };
    const created = createApp({ env, hardware: async () => hw, version: "0.2.46", ffmpegVersion: "7.0.2-Jellyfin" });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    const hello = await created.app.request("/api/cluster/hello", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({
        nodeId: "worker-1",
        name: "4070",
        version: "0.2.46",
        ffmpegVersion: "8.1.3-Jellyfin",
        hardware: hw,
        concurrency: 1,
      }),
    });
    expect(hello.status).toBe(200);
    const listed = (await (await created.app.request("/api/nodes", { headers })).json()) as {
      nodes: Array<{ id: string; name: string; thisNode: boolean; version: string; ffmpegVersion: string }>;
    };
    expect(listed.nodes.find((node) => node.thisNode)).toMatchObject({ name: "homeserver", version: "0.2.46", ffmpegVersion: "7.0.2-Jellyfin" });
    expect(listed.nodes.find((node) => node.id === "worker-1")).toMatchObject({ version: "0.2.46", ffmpegVersion: "8.1.3-Jellyfin" });
    const updated = await created.app.request("/api/cluster/heartbeat", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "worker-1", hardware: hw, version: "0.2.47", ffmpegVersion: "8.1.3-Jellyfin", concurrency: 1 }),
    });
    expect(updated.status).toBe(200);
    const kept = await created.app.request("/api/cluster/heartbeat", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "worker-1", hardware: hw, concurrency: 1 }),
    });
    expect(kept.status).toBe(200);
    const after = (await (await created.app.request("/api/nodes", { headers })).json()) as {
      nodes: Array<{ id: string; version: string; ffmpegVersion: string }>;
    };
    expect(after.nodes.find((node) => node.id === "worker-1")).toMatchObject({ version: "0.2.47", ffmpegVersion: "8.1.3-Jellyfin" });
    const cleared = await created.app.request("/api/cluster/heartbeat", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "worker-1", hardware: hw, ffmpegVersion: "", concurrency: 1 }),
    });
    expect(cleared.status).toBe(200);
    const blank = (await (await created.app.request("/api/nodes", { headers })).json()) as {
      nodes: Array<{ id: string; version: string; ffmpegVersion: string }>;
    };
    expect(blank.nodes.find((node) => node.id === "worker-1")).toMatchObject({ version: "0.2.47", ffmpegVersion: "" });
  });

  it("returns 202 for a Review preview task and leases it on a capable worker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-preview-http-"));
    const env = loadEnv({
      CONFIG_DIR: dir,
      PORT: "7373",
      POLISHARR_ROLE: "master",
      POLISHARR_NODE_NAME: "homeserver",
      POLISHARR_CLUSTER_TOKEN: "cluster-secret",
    });
    const hw: HardwareInfo = { backend: "none", cuda: false, vaapi: false, av1: false, reason: "No GPU." };
    const created = createApp({
      env,
      hardware: async () => hw,
      previewCapability: async () => null,
      previewProbe: async () => ({
        durationMs: 60_000,
        width: 1920,
        height: 1080,
        sarNum: 1,
        sarDen: 1,
        hdr: "none",
        videoIndex: 0,
        audio: [{ index: 1, language: "eng", channels: 6, codec: "ac3", default: true }],
        hasVideo: true,
      }),
    });
    created.jobs.stop();
    created.previews.stop();
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, preferredLanguage: "eng", reviewPath: join(dir, "review") }),
    });
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const instanceId = created.store.listInstances()[0]!.id;
    const sourcePath = join(dir, "movie.mkv");
    const sidecarPath = join(dir, "sidecar.mkv");
    writeFileSync(sourcePath, "ORIGINAL!");
    writeFileSync(sidecarPath, "SIDECAR!!!");
    const itemId = `${instanceId}:movie:10`;
    created.store.upsertItem({
      id: itemId, instanceId, arrId: 10, arrSeriesId: null, arrEpisodeFileId: null, type: "movie",
      title: "Film", showTitle: null, season: null, episode: null, episodeTitle: null, path: sourcePath,
      sizeBytes: 9, quality: "HD", resolution: "1080", profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
    });
    created.store.insertJob({
      id: "job-1", itemId, suggestionId: null, status: "succeeded", phase: "idle", progress: 1,
      error: null, warning: null, runNow: false, createdAt: 1, writeMode: "sidecar",
      plan: { origin: "custom", video: { kind: "copy" }, audio: [], subtitles: [], container: "mkv", writeMode: "sidecar", warning: null, reasons: [], estimatedOutputBytes: 3, category: "movie1080p" },
    });
    created.store.insertReview({
      id: "rev-1", jobId: "job-1", itemId, displayTitle: "Film", status: "pending", flagged: false, flagReason: null,
      sourcePath, sidecarPath,
      source: { codec: "hevc", quality: "HD", sizeBytes: 9, sizePerHourGb: 1, durationSec: 60, tracks: "1 audio / 0 subtitles" },
      sidecar: { codec: "hevc", quality: "HD", sizeBytes: 10, sizePerHourGb: 0.5, durationSec: 60, tracks: "1 audio / 0 subtitles" },
      error: null,
    });
    const previewCap = {
      protocolVersion: PREVIEW_PROTOCOL_VERSION,
      h264Encoder: "h264_nvenc",
      profiles: [PREVIEW_SDR_1080P_PROFILE],
    };
    const hello = await created.app.request("/api/cluster/hello", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({
        nodeId: "worker-1",
        name: "5090",
        version: "0.2.37",
        hardware: { backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null },
        concurrency: 1,
        preview: previewCap,
      }),
    });
    expect(hello.status).toBe(200);
    const queued = await created.app.request("/api/review/rev-1/previews", {
      method: "POST",
      headers,
      body: JSON.stringify({ startMs: 1000 }),
    });
    expect(queued.status).toBe(202);
    const queuedBody = await queued.json() as { id: string; status: string };
    expect(queuedBody.status).toBe("queued");
    expect(queuedBody.id).not.toBe("job-1");
    const oldClaim = await created.app.request("/api/cluster/previews/claim", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "missing", freeSlots: 1 }),
    });
    expect(oldClaim.status).toBe(404);
    const claimed = await created.app.request("/api/cluster/previews/claim", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "worker-1", freeSlots: 1 }),
    });
    const claimedBody = await claimed.json() as { previews: Array<{ id: string; kind: string; leaseToken: string }> };
    expect(claimedBody.previews).toHaveLength(1);
    expect(claimedBody.previews[0]?.kind).toBe("preview");
    expect(claimedBody.previews[0]?.id).toBe(queuedBody.id);
    const jobClaim = await created.app.request("/api/cluster/claim", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "worker-1", freeSlots: 1 }),
    });
    expect(((await jobClaim.json()) as { jobs: unknown[] }).jobs).toHaveLength(0);
    const done = await created.app.request(`/api/cluster/previews/${queuedBody.id}/complete`, {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ leaseToken: claimedBody.previews[0]?.leaseToken, sidecarPath: "/nope.mkv", output: {} }),
    });
    expect(done.status).toBe(400);
    const pairDir = join(dir, "review", ".previews", queuedBody.id);
    mkdirSync(pairDir, { recursive: true });
    writeFileSync(join(pairDir, "original.mp4"), "ORIGCLIP!!");
    writeFileSync(join(pairDir, "finished.mp4"), "FINCLIP!!!");
    writeFileSync(join(pairDir, ".published"), "");
    const ready = await created.app.request(`/api/cluster/previews/${queuedBody.id}/complete`, {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ leaseToken: claimedBody.previews[0]?.leaseToken }),
    });
    expect(ready.status).toBe(200);
    const status = await created.app.request(`/api/review/rev-1/previews/${queuedBody.id}`, { headers });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ status: "ready", nodeId: "worker-1", nodeName: "5090" });
    const clip = await created.app.request(`/api/review/rev-1/previews/${queuedBody.id}/clips/original`, { headers });
    expect(clip.status).toBe(200);
    expect(clip.headers.get("content-type")).toBe("video/mp4");
    expect(clip.headers.get("cache-control")).toBe("private, no-store");
    expect(await clip.text()).toBe("ORIGCLIP!!");
    const ranged = await created.app.request(`/api/review/rev-1/previews/${queuedBody.id}/clips/original`, {
      headers: { ...headers, Range: "bytes=0-3" },
    });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe("ORIG");
    const head = await created.app.request(`/api/review/rev-1/previews/${queuedBody.id}/clips/finished`, {
      method: "HEAD",
      headers,
    });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String("FINCLIP!!!".length));
    expect(await head.text()).toBe("");
    const badRange = await created.app.request(`/api/review/rev-1/previews/${queuedBody.id}/clips/original`, {
      headers: { ...headers, Range: "bytes=500-600" },
    });
    expect(badRange.status).toBe(416);
    const anon = await created.app.request(`/api/review/rev-1/previews/${queuedBody.id}/clips/original`);
    expect(anon.status).toBe(401);
    const traversal = await created.app.request(`/api/review/rev-1/previews/${queuedBody.id}/clips/secret`, { headers });
    expect(traversal.status).toBe(404);
    const loggedOut = await created.app.request("/api/auth/logout", { method: "POST", headers });
    expect(loggedOut.status).toBe(200);
    const afterLogout = await created.app.request(`/api/review/rev-1/previews/${queuedBody.id}/clips/original`, { headers });
    expect(afterLogout.status).toBe(401);
  });

  it("removes a dead worker and refuses to remove this computer or a node with waiting work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({
      CONFIG_DIR: dir,
      PORT: "7373",
      POLISHARR_ROLE: "master",
      POLISHARR_NODE_NAME: "homeserver",
      POLISHARR_CLUSTER_TOKEN: "cluster-secret",
    });
    const hw: HardwareInfo = { backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null };
    const created = createApp({ env, hardware: async () => hw });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/cluster/hello", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "mac-1", name: "MacBook Pro", version: "0.2.22", hardware: hw, concurrency: 1 }),
    });
    const self = (await (await created.app.request("/api/nodes", { headers })).json()) as { thisNodeId: string };
    const refuseSelf = await created.app.request(`/api/nodes/${self.thisNodeId}`, { method: "DELETE", headers });
    expect(refuseSelf.status).toBe(400);
    expect(await refuseSelf.json()).toMatchObject({ error: "This computer is the master. It cannot be removed." });
    created.store.insertJob({
      id: "job-1",
      itemId: "missing",
      suggestionId: null,
      status: "queued",
      phase: "queued",
      progress: 0,
      error: null,
      warning: null,
      runNow: false,
      createdAt: 1,
      writeMode: "sidecar",
      plan: { origin: "bulk", video: { kind: "copy" }, audio: [], subtitles: [], container: "mkv", writeMode: "sidecar", warning: null, reasons: [], estimatedOutputBytes: 1, category: "movie1080p" },
      assignedNodeId: "mac-1",
    });
    const busy = await created.app.request("/api/nodes/mac-1", { method: "DELETE", headers });
    expect(busy.status).toBe(409);
    const pause = await created.app.request("/api/jobs/job-1/pause", { method: "POST", headers });
    expect(pause.status).toBe(200);
    const paused = await created.app.request("/api/nodes/mac-1", { method: "DELETE", headers });
    expect(paused.status).toBe(409);
    expect(await paused.json()).toMatchObject({ error: expect.stringContaining("Move or cancel") });
    const queue = await created.app.request("/api/jobs?view=queued", { headers });
    expect(await queue.json()).toMatchObject({
      items: [{ id: "job-1", status: "paused", assignedNodeName: "MacBook Pro" }],
    });
    const cancel = await created.app.request("/api/jobs/job-1/cancel", { method: "POST", headers });
    expect(cancel.status).toBe(200);
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ defaultEncodeNodeId: "mac-1" }),
    });
    const removed = await created.app.request("/api/nodes/mac-1", { method: "DELETE", headers });
    expect(removed.status).toBe(200);
    const body = (await removed.json()) as { nodes: Array<{ id: string }>; defaultEncodeNodeId: string };
    expect(body.nodes.map((node) => node.id)).not.toContain("mac-1");
    expect(body.defaultEncodeNodeId).toBe(self.thisNodeId);
    expect(created.store.getNode("mac-1")).toBeUndefined();
  });

  it("leases a job to the assigned worker and writes Review from a remote sidecar", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    mkdirSync(join(dir, "movies"));
    const source = sparseMovie(join(dir, "movies", "movie.mkv"), 8_000_000_000);
    const env = loadEnv({
      CONFIG_DIR: dir,
      PORT: "7373",
      POLISHARR_ROLE: "master",
      POLISHARR_NODE_NAME: "homeserver",
      POLISHARR_CLUSTER_TOKEN: "cluster-secret",
    });
    const hw: HardwareInfo = { backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null };
    const created = createApp({
      env,
      hardware: async () => hw,
      readable: async () => true,
      probe: async () => ({
        format: { duration: "3600" },
        streams: [
          { codec_type: "video", codec_name: "h264", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "aac", channels: 6, tags: { language: "eng" }, index: 1 },
          { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "spa" }, index: 2 },
        ],
      }),
      fetch: (async (url: string) => {
        if (String(url).endsWith("/rootfolder")) return Response.json([{ path: "/mnt/nas/movies" }]);
        if (String(url).includes("/movie")) {
          return new Response(JSON.stringify([{
            id: 10,
            title: "American Underdog",
            path: source,
            sizeOnDisk: 8_000_000_000,
            movieFile: { path: source, size: 8_000_000_000, quality: { quality: { name: "Bluray-1080p" } } },
          }]));
        }
        if (String(url).includes("system/status")) return new Response(JSON.stringify({ appName: "Radarr", version: "5" }));
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
      optimizer: async () => {
        throw new Error("The master must not run a job assigned to a worker.");
      },
    });
    created.jobs.stop();
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, preferredLanguage: "eng", reviewPath: join(dir, "review") }),
    });
    await created.app.request("/api/library/refresh", { method: "POST", headers });
    await created.inspectPending();
    await created.app.request("/api/cluster/hello", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "worker-1", name: "5090", version: "0.2.18", hardware: hw, concurrency: 1 }),
    });
    const suggestions = (await (await created.app.request("/api/suggestions", { headers })).json()) as { items: Array<{ id: string }> };
    expect(suggestions.items.length).toBeGreaterThan(0);
    const queued = await created.app.request("/api/queue", {
      method: "POST",
      headers,
      body: JSON.stringify({ suggestionId: suggestions.items[0]?.id, assignedNodeId: "worker-1" }),
    });
    expect(queued.status).toBe(200);
    const queuedBody = (await queued.json()) as { id: string };
    expect(created.store.getJob(queuedBody.id)).toMatchObject({ status: "queued", assignedNodeId: "worker-1" });
    await created.app.request("/api/cluster/hello", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "worker-2", name: "intel", version: "0.2.18", hardware: hw, concurrency: 1 }),
    });
    const empty = await created.app.request("/api/cluster/claim", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "worker-2", freeSlots: 1 }),
    });
    expect(((await empty.json()) as { jobs: unknown[] }).jobs).toHaveLength(0);
    const claimed = await created.app.request("/api/cluster/claim", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "worker-1", freeSlots: 1 }),
    });
    const claimedBody = (await claimed.json()) as { jobs: Array<{ id: string; leaseToken: string; sourcePath: string; outputPath: string }> };
    expect(claimedBody.jobs).toHaveLength(1);
    expect(claimedBody.jobs[0]?.id).toBe(queuedBody.id);
    const again = await created.app.request("/api/cluster/claim", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "worker-1", freeSlots: 1 }),
    });
    expect(((await again.json()) as { jobs: unknown[] }).jobs).toHaveLength(0);
    const progressed = await created.app.request(`/api/cluster/jobs/${queuedBody.id}/progress`, {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ leaseToken: claimedBody.jobs[0]?.leaseToken, phase: "transcoding", progress: 0.4, log: "frame=1\n" }),
    });
    expect(progressed.status).toBe(200);
    expect(created.store.getJob(queuedBody.id)).toMatchObject({ phase: "transcoding", progress: 0.4 });
    const logOnly = await created.app.request(`/api/cluster/jobs/${queuedBody.id}/progress`, {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ leaseToken: claimedBody.jobs[0]?.leaseToken, log: "frame=2\n" }),
    });
    expect(logOnly.status).toBe(200);
    expect(created.store.getJob(queuedBody.id)).toMatchObject({ phase: "transcoding", progress: 0.4 });
    const oldWorkerLog = await created.app.request(`/api/cluster/jobs/${queuedBody.id}/progress`, {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ leaseToken: claimedBody.jobs[0]?.leaseToken, phase: "transcoding", progress: 0, log: "frame=3\n" }),
    });
    expect(oldWorkerLog.status).toBe(200);
    expect(created.store.getJob(queuedBody.id)).toMatchObject({ phase: "transcoding", progress: 0.4 });
    const sidecarPath = claimedBody.jobs[0]!.outputPath;
    mkdirSync(join(dir, "review"), { recursive: true });
    writeFileSync(sidecarPath, "SIDECAR");
    const done = await created.app.request(`/api/cluster/jobs/${queuedBody.id}/complete`, {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({
        leaseToken: claimedBody.jobs[0]?.leaseToken,
        sidecarPath,
        output: {
          sourceSig: "out|7",
          sourceMethod: "ffprobe",
          listingState: "complete",
          durationSec: 3600,
          sizeBytes: 7,
          sizePerHourGb: 3,
          videoCodec: "hevc",
          width: 1920,
          height: 1080,
          bitDepth: 8,
          hdr: "none",
          audio: [
            { index: 1, language: "eng", channels: 6, codec: "aac", title: "", untagged: false, commentary: false },
            { index: 2, language: "eng", channels: 2, codec: "aac", title: "", untagged: false, commentary: false },
          ],
          subtitles: [],
          hasChapters: false,
          hasAttachments: false,
        },
      }),
    });
    expect(done.status, await done.text()).toBe(200);
    expect(created.store.getJob(queuedBody.id)?.status).toBe("succeeded");
    expect(created.store.listReviews()).toHaveLength(1);
    expect(created.store.listReviews()[0]?.sidecarPath).toBe(sidecarPath);
    expect(created.store.listReviews()[0]).toMatchObject({
      nodeName: "5090",
      encodeApi: "CUDA",
    });
    expect(created.store.listReviews()[0]?.encodeApi).not.toBe("QuickSync");
    expect(created.store.listReviews()[0]?.encodeMs).toBeGreaterThanOrEqual(0);
    const listed = (await (await created.app.request("/api/jobs", { headers })).json()) as {
      items: Array<{ id: string; assignedNodeName: string | null }>;
    };
    expect(listed.items.find((job) => job.id === queuedBody.id)?.assignedNodeName).toBe("5090");
  });

  it("rejects an AV1 job on a HEVC-only node, offers cluster AV1, and skips claims on a drained node", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({
      CONFIG_DIR: dir,
      PORT: "7373",
      POLISHARR_ROLE: "master",
      POLISHARR_NODE_NAME: "homeserver",
      POLISHARR_CLUSTER_TOKEN: "cluster-secret",
    });
    const hw: HardwareInfo = { backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null };
    const created = createApp({ env, hardware: async () => hw });
    created.jobs.stop();
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/cluster/hello", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({
        nodeId: "intel",
        name: "intel",
        version: "0.2.18",
        hardware: { backend: "vaapi", cuda: false, vaapi: true, av1: false, reason: null },
        concurrency: 1,
      }),
    });
    await created.app.request("/api/cluster/hello", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({
        nodeId: "5090",
        name: "5090",
        version: "0.2.18",
        hardware: { backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null },
        concurrency: 1,
      }),
    });
    const listed = (await (await created.app.request("/api/nodes", { headers })).json()) as { av1Available: boolean };
    expect(listed.av1Available).toBe(true);
    const instanceId = created.store.upsertInstance({
      kind: "radarr",
      name: "Radarr",
      url: "http://radarr",
      secret: "k",
      enabled: true,
    });
    created.store.upsertItem({
      id: `${instanceId}:movie:1`,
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
      path: "/mnt/nas/movies/film.mkv",
      sizeBytes: 8,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    created.store.saveInspection(`${instanceId}:movie:1`, {
      sourceSig: "p|1",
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
    });
    const av1Plan = {
      origin: "custom" as const,
      video: { kind: "size" as const, codec: "av1" as const, targetBytes: 3, downscale1080p: false, bitDepth: 8 },
      audio: [],
      subtitles: [],
      container: "mkv" as const,
      writeMode: "sidecar" as const,
      warning: null,
      reasons: ["AV1"],
      estimatedOutputBytes: 3,
      category: "movie1080p" as const,
    };
    const denied = created.jobs.enqueueCustom(`${instanceId}:movie:1`, av1Plan, { assignedNodeId: "intel" });
    expect(denied).toMatchObject({ error: "That encode node cannot run this plan.", status: 400 });
    const ok = created.jobs.enqueueCustom(`${instanceId}:movie:1`, av1Plan, { assignedNodeId: "5090" });
    expect("id" in ok).toBe(true);
    if (!("id" in ok)) return;
    await created.app.request("/api/nodes/5090", {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    const claimed = await created.app.request("/api/cluster/claim", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "5090", freeSlots: 1 }),
    });
    expect(((await claimed.json()) as { jobs: unknown[] }).jobs).toHaveLength(0);
    expect(created.store.getJob(ok.id)?.status).toBe("queued");
    await created.app.request(`/api/jobs/${ok.id}/assign`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nodeId: "intel" }),
    });
    expect(created.store.getJob(ok.id)?.assignedNodeId).toBe("5090");
    await created.app.request("/api/nodes/5090", {
      method: "PUT", headers, body: JSON.stringify({ enabled: true }),
    });
    expect(created.jobs.claimForNode("5090", 1)).toMatchObject([{
      id: ok.id, plan: { origin: "custom", video: { codec: "av1" } },
    }]);
  });

  it("clears the hardware-unavailable warning when a GPU worker heartbeats after a bounce", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({
      CONFIG_DIR: dir,
      PORT: "7373",
      POLISHARR_ROLE: "master",
      POLISHARR_NODE_NAME: "homeserver",
      POLISHARR_CLUSTER_TOKEN: "cluster-secret",
    });
    const none: HardwareInfo = { backend: "none", cuda: false, vaapi: false, av1: false, reason: "No GPU." };
    const cuda: HardwareInfo = { backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null };
    const created = createApp({ env, hardware: async () => none });
    created.jobs.stop();
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/cluster/hello", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "5090", name: "5090", version: "0.2.38", hardware: none, concurrency: 1 }),
    });
    const instanceId = created.store.upsertInstance({ kind: "radarr", name: "Radarr", url: "http://radarr", secret: "k", enabled: true });
    const itemId = `${instanceId}:movie:1`;
    created.store.upsertItem({
      id: itemId, instanceId, arrId: 1, arrSeriesId: null, arrEpisodeFileId: null, type: "movie",
      title: "War Machine", showTitle: null, season: null, episode: null, episodeTitle: null,
      path: "/mnt/nas/movies/war.mkv", sizeBytes: 8_000_000_000, quality: "HD", resolution: "1080",
      profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
    });
    created.store.saveInspection(itemId, {
      sourceSig: "p|1", sourceMethod: "ffprobe", listingState: "complete", durationSec: 3600,
      sizeBytes: 8_000_000_000, sizePerHourGb: 8, videoCodec: "h264", width: 1920, height: 1080,
      bitDepth: 8, hdr: "none", audio: [], subtitles: [], hasChapters: false, hasAttachments: false,
    });
    const hardwareWarning = "Hardware encode is unavailable. This transcode will fail until NVIDIA, Intel/AMD, or an Apple media engine is available.";
    created.store.saveSuggestion(itemId, {
      id: "sug-stale-hw",
      itemId,
      actions: ["transcode"],
      reasons: ["This video is H.264. Re-encode to HEVC."],
      warning: hardwareWarning,
      category: "movie1080p",
      estimatedSavingsBytes: 1,
      now: { codec: "h264", quality: "HD", sizeBytes: 8_000_000_000, sizePerHourGb: 8 },
      after: { codec: "hevc", quality: "HD", sizeBytes: 4_000_000_000, sizePerHourGb: 4 },
      dismissed: false,
      keepAudio: [],
      stripAudio: [],
      keepSubs: [],
      stripSubs: [],
    });
    expect(created.store.openSuggestionForItem(itemId)?.warning).toMatch(/Hardware encode is unavailable/);
    created.store.insertJob({
      id: "job-stale-hw",
      itemId,
      suggestionId: "sug-stale-hw",
      status: "running",
      phase: "transcoding",
      progress: 0.5,
      error: null,
      warning: hardwareWarning,
      runNow: false,
      createdAt: 1,
      plan: {},
    });
    const beat = await created.app.request("/api/cluster/heartbeat", {
      method: "POST",
      headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "5090", hardware: cuda, concurrency: 1, currentJobId: "job-stale-hw" }),
    });
    expect(beat.status).toBe(200);
    expect(created.store.openSuggestionForItem(itemId)?.warning ?? "").not.toMatch(/Hardware encode is unavailable/);
    expect(created.store.getJob("job-stale-hw")?.warning ?? "").not.toMatch(/Hardware encode is unavailable/);

    const enable = (enabled: boolean) => created.app.request("/api/nodes/5090", {
      method: "PUT", headers, body: JSON.stringify({ enabled }),
    });
    const warning = () => created.store.openSuggestionForItem(itemId)?.warning;
    await enable(false);
    expect(warning()).toMatch(/Hardware encode is unavailable/);
    await enable(true);
    expect(warning()).toBeNull();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + NODE_STALE_MS + 1);
    await created.app.request("/api/nodes", { headers });
    expect(warning()).toMatch(/Hardware encode is unavailable/);
    await created.app.request("/api/cluster/heartbeat", {
      method: "POST", headers: { Authorization: "Bearer cluster-secret" },
      body: JSON.stringify({ nodeId: "5090", hardware: cuda, concurrency: 1, currentJobId: null }),
    });
    expect(warning()).toBeNull();
  });

  it("does not accept cluster hello on standalone", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await ctx.app.app.request("/api/settings/cluster-token", { method: "POST", headers });
    const hello = await ctx.app.app.request("/api/cluster/hello", {
      method: "POST",
      headers: { Authorization: "Bearer unused" },
      body: JSON.stringify({ nodeId: "worker-1", name: "5090", version: "0.2.18" }),
    });
    expect(hello.status).toBe(404);
    expect(await hello.json()).toEqual({
      error: "This Polisharr is not accepting workers. Set POLISHARR_ROLE=master on the always-on host.",
    });
  });

  it("keeps a worker from creating an admin or mutating the library", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-"));
    const env = loadEnv({
      CONFIG_DIR: dir,
      PORT: "7373",
      POLISHARR_ROLE: "worker",
      POLISHARR_NODE_NAME: "5090",
      POLISHARR_MASTER_URL: "http://192.168.1.10:7373",
      POLISHARR_CLUSTER_TOKEN: "cluster-secret",
    });
    const hw: HardwareInfo = { backend: "cuda", cuda: true, vaapi: false, av1: true, reason: null };
    const created = createApp({
      env,
      hardware: async () => hw,
      fetch: (async () => new Response("{}", { status: 500 })) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const status = (await (await created.app.request("/api/auth/status")).json()) as { role: string };
    expect(status.role).toBe("worker");
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    expect(setupRes.status).toBe(409);
    expect(await setupRes.json()).toEqual({ error: "This container is a worker. Open the master to manage the library." });
    expect(created.store.userCount()).toBe(0);
    const queue = await created.app.request("/api/queue", { method: "POST", body: JSON.stringify({}) });
    expect(queue.status).toBe(409);
    const worker = (await (await created.app.request("/api/worker")).json()) as {
      name: string;
      masterUrl: string;
      hardwareLabel: string;
      detail: string;
    };
    expect(worker.name).toBe("5090");
    expect(worker.masterUrl).toBe("http://192.168.1.10:7373");
    expect(worker.hardwareLabel).toContain("NVIDIA GPU");
    expect(worker.detail).toContain("http://192.168.1.10:7373");
  });

  it("mints a cluster token once and never echoes it from settings", async () => {
    const ctx = await setup();
    apps.push(ctx);
    expect((await ctx.app.app.request("/api/settings/cluster-token", { method: "POST" })).status).toBe(401);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    const minted = await ctx.app.app.request("/api/settings/cluster-token", { method: "POST", headers });
    const body = (await minted.json()) as { token?: string };
    expect(body.token).toMatch(/^[a-f0-9]{48}$/);
    const listed = await ctx.app.app.request("/api/settings", { headers });
    const settings = (await listed.json()) as { hasClusterToken?: boolean };
    expect(settings.hasClusterToken).toBe(true);
    expect(JSON.stringify(settings)).not.toContain(body.token);
  });

  it("mints a webhook token once and never echoes it from settings", async () => {
    const ctx = await setup();
    apps.push(ctx);
    expect((await ctx.app.app.request("/api/settings/webhook-token", { method: "POST" })).status).toBe(401);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    const minted = await ctx.app.app.request("/api/settings/webhook-token", { method: "POST", headers });
    const body = (await minted.json()) as { token?: string; url?: string };
    expect(body.token).toMatch(/^[a-f0-9]{48}$/);
    expect(body.url).toBe("/api/hooks/arr");
    const listed = await ctx.app.app.request("/api/settings", { headers });
    const settings = (await listed.json()) as { hasWebhookToken?: boolean };
    expect(settings.hasWebhookToken).toBe(true);
    expect(JSON.stringify(settings)).not.toContain(body.token);
  });

  it("accepts an Arr webhook with a header or Basic token and rejects a bad token", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    const minted = (await (await ctx.app.app.request("/api/settings/webhook-token", { method: "POST", headers })).json()) as { token: string };
    const denied = await ctx.app.app.request("/api/hooks/arr", { method: "POST", body: JSON.stringify({ eventType: "Test" }) });
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ error: "The webhook token is wrong." });
    const testOk = await ctx.app.app.request("/api/hooks/arr", {
      method: "POST",
      headers: { "X-Api-Key": minted.token },
      body: JSON.stringify({ eventType: "Test" }),
    });
    expect(testOk.status).toBe(200);
    const basicOk = await ctx.app.app.request("/api/hooks/arr", {
      method: "POST",
      headers: { Authorization: `Basic ${Buffer.from(`hook:${minted.token}`).toString("base64")}` },
      body: JSON.stringify({ eventType: "Test" }),
    });
    expect(basicOk.status).toBe(200);
    const queryOk = await ctx.app.app.request(`/api/hooks/arr?apikey=${minted.token}`, {
      method: "POST",
      body: JSON.stringify({ eventType: "Test" }),
    });
    expect(queryOk.status).toBe(200);
  });

  it("syncs a Radarr import from the webhook without enqueueing optimize", async () => {
    const ctx = await setup();
    apps.push(ctx);
    const setupRes = await ctx.app.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await ctx.app.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const minted = (await (await ctx.app.app.request("/api/settings/webhook-token", { method: "POST", headers })).json()) as { token: string };
    const jobsBefore = (await (await ctx.app.app.request("/api/jobs", { headers })).json()) as { items: unknown[] };
    expect(jobsBefore.items).toEqual([]);
    const accepted = await ctx.app.app.request("/api/hooks/arr", {
      method: "POST",
      headers: { "X-Api-Key": minted.token },
      body: JSON.stringify({ eventType: "Download", movie: { id: 10 } }),
    });
    expect(accepted.status).toBe(200);
    await vi.waitFor(() => {
      expect(ctx.store.listItems("movie").some((item) => item.title === "American Underdog")).toBe(true);
    });
    const jobsAfter = (await (await ctx.app.app.request("/api/jobs", { headers })).json()) as { items: unknown[] };
    expect(jobsAfter.items).toEqual([]);
  });

  it("requires a session and a confirm before asking Radarr to search for preferred audio", async () => {
    const calls: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), "opt-search-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      fetch: (async (url, init) => {
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (String(url).includes("/system/status")) return new Response(JSON.stringify({ appName: "Radarr", version: "5" }));
        if (String(url).endsWith("/movie/10")) {
          return new Response(JSON.stringify({ id: 10, movieFile: { id: 77, path: "/media/film.mkv" } }));
        }
        return new Response("{}", { status: 201 });
      }) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    expect((await created.app.request("/api/library/items/x/search-preferred", { method: "POST", body: "{}" })).status).toBe(401);
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, preferredLanguage: "eng", reviewPath: join(dir, "review") }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    const itemId = `${instanceId}:movie:10`;
    created.store.upsertItem({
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
      path: "/media/film.mkv",
      sizeBytes: 1,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    created.store.saveInspection(itemId, {
      sourceSig: "/media/film.mkv|1",
      sourceMethod: "ffprobe",
      listingState: "complete",
      durationSec: 3600,
      isoPlaylist: null,
      sizeBytes: 1,
      sizePerHourGb: 1,
      videoCodec: "h264",
      width: 1920,
      height: 1080,
      bitDepth: 8,
      hdr: "none",
      audio: [{ index: 1, language: "deu", channels: 6, codec: "ac3", title: "", untagged: false, commentary: false }],
      subtitles: [],
      hasChapters: false,
      hasAttachments: false,
    });
    const denied = await created.app.request(`/api/library/items/${itemId}/search-preferred`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(denied.status).toBe(400);
    const ok = await created.app.request(`/api/library/items/${itemId}/search-preferred`, {
      method: "POST",
      headers,
      body: JSON.stringify({ confirm: true }),
    });
    expect(ok.status).toBe(200);
    expect(created.store.getItem(itemId)).toBeUndefined();
    expect(calls.some((call) => call.startsWith("DELETE ") && call.includes("/moviefile/77"))).toBe(true);
    expect(calls.some((call) => call.startsWith("POST ") && call.includes("/command"))).toBe(true);
  });

  it.each([false, true])("removes shared rows and retries only the search after deletion (connection lost %s)", async (dropSearch) => {
    let failSearch = dropSearch;
    const calls: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), "opt-replace-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      fetch: (async (url, init) => {
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (String(url).endsWith("/command") && failSearch) {
          failSearch = false;
          throw new Error("Connection lost.");
        }
        if (String(url).includes("/system/status")) return new Response(JSON.stringify({ appName: "Sonarr", version: "4" }));
        return new Response("{}", { status: 201 });
      }) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "sonarr", name: "Sonarr", url: "http://sonarr:8989", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, preferredLanguage: "eng", reviewPath: join(dir, "review") }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    const episode = (id: string, arrId: number, episodeNo: number) => {
      created.store.upsertItem({
        id,
        instanceId,
        arrId,
        arrSeriesId: 9,
        arrEpisodeFileId: 77,
        type: "episode",
        title: "Paw Patrol",
        showTitle: "Paw Patrol",
        season: 8,
        episode: episodeNo,
        episodeTitle: `Episode ${episodeNo}`,
        path: "/shows/paw.mkv",
        sizeBytes: 1,
        quality: "HD",
        resolution: "1080",
        profile: "TV",
        tags: [],
        posterRemoteUrl: null,
        sizeExempt: false,
      });
    };
    episode("ep-35", 35, 35);
    episode("ep-36", 36, 36);
    const denied = await created.app.request("/api/library/items/ep-35/replace-search", {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(denied.status).toBe(400);
    const ok = await created.app.request("/api/library/items/ep-35/replace-search", {
      method: "POST",
      headers,
      body: JSON.stringify({ confirm: true }),
    });
    expect(ok.status).toBe(dropSearch ? 502 : 200);
    if (dropSearch) {
      expect(await ok.json()).toMatchObject({ removed: true, error: expect.stringMatching(/removed/) });
      const retry = await created.app.request("/api/library/items/ep-35/retry-search", {
        method: "POST", headers, body: JSON.stringify({ confirm: true }),
      });
      expect(retry.status).toBe(200);
      expect(calls.filter((call) => call.startsWith("DELETE "))).toHaveLength(1);
      expect(calls.filter((call) => call.endsWith("/command"))).toHaveLength(2);
    }
    expect(created.store.getItem("ep-35")).toBeUndefined();
    expect(created.store.getItem("ep-36")).toBeUndefined();
    expect(calls.some((call) => call.startsWith("DELETE ") && call.includes("/episodefile/77"))).toBe(true);
    expect(calls.some((call) => call.startsWith("POST ") && call.includes("/command"))).toBe(true);
  });

  it("refuses replace-search when a sibling is in Review", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-replace-lock-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      fetch: (async () => new Response("{}", { status: 201 })) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "sonarr", name: "Sonarr", url: "http://sonarr:8989", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, reviewPath: join(dir, "review") }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    created.store.upsertItem({
      id: "ep-35",
      instanceId,
      arrId: 35,
      arrSeriesId: 9,
      arrEpisodeFileId: 77,
      type: "episode",
      title: "Paw Patrol",
      showTitle: "Paw Patrol",
      season: 8,
      episode: 35,
      episodeTitle: "E35",
      path: "/shows/paw.mkv",
      sizeBytes: 1,
      quality: "HD",
      resolution: "1080",
      profile: "TV",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    created.store.upsertItem({
      id: "ep-36",
      instanceId,
      arrId: 36,
      arrSeriesId: 9,
      arrEpisodeFileId: 77,
      type: "episode",
      title: "Paw Patrol",
      showTitle: "Paw Patrol",
      season: 8,
      episode: 36,
      episodeTitle: "E36",
      path: "/shows/paw.mkv",
      sizeBytes: 1,
      quality: "HD",
      resolution: "1080",
      profile: "TV",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    created.store.insertReview({
      id: "rev-36",
      jobId: "job-36",
      itemId: "ep-36",
      displayTitle: "Paw Patrol",
      status: "pending",
      flagged: false,
      flagReason: null,
      sourcePath: "/shows/paw.mkv",
      sidecarPath: join(dir, "sidecar.mkv"),
      source: { codec: "h264", quality: "HD", sizeBytes: 1, sizePerHourGb: 1, durationSec: 1, tracks: "" },
      sidecar: { codec: "hevc", quality: "HD", sizeBytes: 1, sizePerHourGb: 1, durationSec: 1, tracks: "" },
      error: null,
    });
    const locked = await created.app.request("/api/library/items/ep-35/replace-search", {
      method: "POST",
      headers,
      body: JSON.stringify({ confirm: true }),
    });
    expect(locked.status).toBe(409);
    expect(created.store.getItem("ep-35")).toBeDefined();
  });

  it("stops tracking a movie in Radarr and a series in Sonarr", async () => {
    const calls: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), "opt-untrack-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      fetch: (async (url, init) => {
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (String(url).includes("/system/status")) return new Response(JSON.stringify({ appName: "Radarr", version: "5" }));
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "sonarr", name: "Sonarr", url: "http://sonarr:8989", apiKey: "k", enabled: true }),
    });
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ languageConfirmed: true, reviewPath: join(dir, "review") }),
    });
    const radarrId = created.store.listInstances().find((row) => row.kind === "radarr")?.id ?? "";
    const sonarrId = created.store.listInstances().find((row) => row.kind === "sonarr")?.id ?? "";
    const otherSonarr = created.store.upsertInstance({
      id: "sonarr-b",
      kind: "sonarr",
      name: "Sonarr B",
      url: "http://sonarr-b",
      enabled: true,
    });
    created.store.upsertItem({
      id: "movie-1",
      instanceId: radarrId,
      arrId: 10,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Dune",
      showTitle: null,
      season: null,
      episode: null,
      episodeTitle: null,
      path: "/movies/dune.mkv",
      sizeBytes: 1,
      quality: "HD",
      resolution: "1080",
      profile: "HD",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    created.store.upsertItem({
      id: "ep-1",
      instanceId: sonarrId,
      arrId: 1,
      arrSeriesId: 42,
      arrEpisodeFileId: 7,
      type: "episode",
      title: "SpongeBob SquarePants",
      showTitle: "SpongeBob SquarePants",
      season: 1,
      episode: 1,
      episodeTitle: "Help Wanted",
      path: "/shows/s1e1.mkv",
      sizeBytes: 1,
      quality: "HD",
      resolution: "1080",
      profile: "TV",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    created.store.upsertItem({
      id: "ep-2",
      instanceId: sonarrId,
      arrId: 2,
      arrSeriesId: 42,
      arrEpisodeFileId: 8,
      type: "episode",
      title: "SpongeBob SquarePants",
      showTitle: "SpongeBob SquarePants",
      season: 1,
      episode: 2,
      episodeTitle: "Bubblestand",
      path: "/shows/s1e2.mkv",
      sizeBytes: 1,
      quality: "HD",
      resolution: "1080",
      profile: "TV",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    created.store.upsertItem({
      id: "ep-other",
      instanceId: otherSonarr,
      arrId: 9,
      arrSeriesId: 42,
      arrEpisodeFileId: 9,
      type: "episode",
      title: "SpongeBob SquarePants",
      showTitle: "SpongeBob SquarePants",
      season: 1,
      episode: 1,
      episodeTitle: "Help Wanted",
      path: "/shows-b/s1e1.mkv",
      sizeBytes: 1,
      quality: "HD",
      resolution: "1080",
      profile: "TV",
      tags: [],
      posterRemoteUrl: null,
      sizeExempt: false,
    });
    const noConfirm = await created.app.request("/api/library/items/movie-1/untrack", {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(noConfirm.status).toBe(400);
    const movieOk = await created.app.request("/api/library/items/movie-1/untrack", {
      method: "POST",
      headers,
      body: JSON.stringify({ confirm: true }),
    });
    expect(movieOk.status).toBe(200);
    expect(created.store.getItem("movie-1")).toBeUndefined();
    expect(calls.some((call) => call.includes("DELETE ") && call.includes("/movie/10?") && call.includes("deleteFiles=true") && call.includes("addImportExclusion=true"))).toBe(true);
    const seriesOk = await created.app.request(`/api/library/series/${sonarrId}/42/untrack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ confirm: true }),
    });
    expect(seriesOk.status).toBe(200);
    expect(created.store.getItem("ep-1")).toBeUndefined();
    expect(created.store.getItem("ep-2")).toBeUndefined();
    expect(created.store.getItem("ep-other")).toBeDefined();
    expect(calls.some((call) => call.includes("DELETE ") && call.includes("/series/42?") && call.includes("deleteFiles=true") && call.includes("addImportListExclusion=true"))).toBe(true);
  });

  it("identifies an untagged soundtrack and saves the language without rewriting the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-lid-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const sourcePath = join(dir, "film.mkv");
    writeFileSync(sourcePath, "ORIGINAL");
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      extractLanguageClip: async () => undefined,
      runLanguageLid: async () => JSON.stringify({ language: "en", probability: 0.94 }),
      fetch: (async () => new Response("[]")) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    expect((await created.app.request("/api/library/items/x/detect-language", { method: "POST", body: "{}" })).status).toBe(401);
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    const itemId = `${instanceId}:movie:10`;
    created.store.upsertItem({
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
    created.store.saveInspection(itemId, {
      sourceSig: `${sourcePath}|8`,
      sourceMethod: "ffprobe",
      listingState: "complete",
      durationSec: 7200,
      isoPlaylist: null,
      sizeBytes: 8,
      sizePerHourGb: 1,
      videoCodec: "h264",
      width: 1920,
      height: 1080,
      bitDepth: 8,
      hdr: "none",
      audio: [{ index: 1, language: "und", channels: 6, codec: "dts", title: "", untagged: true, commentary: false }],
      subtitles: [],
      hasChapters: false,
      hasAttachments: false,
    });
    const title = (await (await created.app.request(`/api/library/items/${itemId}`, { headers })).json()) as { languageId?: { available?: boolean } };
    expect(title.languageId?.available).toBe(true);
    const detected = await created.app.request(`/api/library/items/${itemId}/detect-language`, {
      method: "POST",
      headers,
      body: JSON.stringify({ trackIndex: 1 }),
    });
    const detectedBody = (await detected.json()) as { ok?: boolean; language?: string; probability?: number };
    expect(detected.status).toBe(200);
    expect(detectedBody).toMatchObject({ ok: true, language: "eng" });
    expect(created.store.getInspection(itemId)?.audio[0]?.language).toBe("und");
    const applied = await created.app.request(`/api/library/items/${itemId}/apply-language`, {
      method: "POST",
      headers,
      body: JSON.stringify({ trackIndex: 1, language: "eng", probability: detectedBody.probability }),
    });
    expect(applied.status).toBe(200);
    expect(created.store.getInspection(itemId)?.audio[0]).toMatchObject({ language: "eng", untagged: false });
    expect(readFileSync(sourcePath, "utf8")).toBe("ORIGINAL");
  });

  it("identifies untagged tracks on a new import and keeps or drops them by language", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-auto-lid-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const sourcePath = join(dir, "film.mkv");
    writeFileSync(sourcePath, "ORIGINAL");
    const english = `1
00:01:30,000 --> 00:01:40,000
The quick brown fox jumps over the lazy dog. Hello, how are you today? This is a longer sample of English dialogue from a movie scene.
`;
    const audioStarts: number[] = [];
    const subtitleStarts: number[] = [];
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      probe: async () => ({
        format: { duration: "1200" },
        streams: [
          { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "ac3", channels: 6, tags: { language: "und" }, index: 1 },
          { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "spa" }, index: 2 },
          { codec_type: "subtitle", codec_name: "subrip", tags: { language: "und" }, index: 3 },
          { codec_type: "subtitle", codec_name: "dvd_subtitle", tags: { language: "und" }, index: 4 },
        ],
      }),
      extractLanguageClip: async (args) => {
        audioStarts.push(Number(args[args.indexOf("-ss") + 1]));
      },
      runLanguageLid: async () => JSON.stringify({
        language: "en",
        probability: audioStarts.at(-1) === 90 ? 0.2 : 0.96,
      }),
      extractSubtitleSample: async (args) => {
        const start = Number(args[args.indexOf("-ss") + 1]);
        subtitleStarts.push(start);
        return start === 90 ? "1\n00:00:00,000 --> 00:00:01,000\nHi\n" : english;
      },
      fetch: (async () => new Response("[]")) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes), "content-type": "application/json" };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    const itemId = `${instanceId}:movie:12`;
    const item = {
      id: itemId,
      instanceId,
      arrId: 12,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie" as const,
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
      tags: [] as string[],
      posterRemoteUrl: null,
      sizeExempt: true,
    };
    created.store.upsertItem(item);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        suggestionDefaults: { identifyUnknownLanguages: true },
      }),
    });
    await created.inspectPending();
    await vi.waitFor(() => expect(created.store.getInspection(itemId)?.audio.find((track) => track.index === 1)?.language).toBe("eng"));
    expect(audioStarts).toEqual([90, 690]);
    expect(subtitleStarts).toEqual([90, 690]);
    expect(created.store.openSuggestionForItem(itemId)?.keepAudioLanguages).toEqual({ "1": "eng" });

    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ suggestionDefaults: { identifyUnknownLanguages: false } }),
    });
    created.store.deleteInspection(itemId);
    audioStarts.length = 0;
    subtitleStarts.length = 0;
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ suggestionDefaults: { identifyUnknownLanguages: true } }),
    });
    created.store.upsertItem({ ...item, sizeBytes: 9 });
    await created.inspectPending();
    await vi.waitFor(() => expect(created.store.getInspection(itemId)?.audio.find((track) => track.index === 1)?.language).toBe("eng"));
    const saved = created.store.getInspection(itemId);
    expect(saved?.audio.find((track) => track.index === 2)?.language).toBe("spa");
    expect(saved?.subtitles.find((track) => track.index === 3)).toMatchObject({ language: "eng", languagePending: true });
    expect(saved?.subtitles.find((track) => track.index === 4)?.language).toBe("und");
    expect(audioStarts).toEqual([90, 690]);
    expect(subtitleStarts).toEqual([90, 690]);
    const suggestion = created.store.openSuggestionForItem(itemId);
    expect(suggestion?.keepAudio).toEqual([1]);
    expect(suggestion?.stripAudio).toEqual([2]);
    expect(suggestion?.keepSubs).toEqual([3]);
    expect(suggestion?.stripSubs).toEqual([4]);
    expect(suggestion?.keepAudioLanguages).toEqual({ "1": "eng" });
    expect(suggestion?.keepSubsLanguages).toEqual({ "3": "eng" });
    expect(readFileSync(sourcePath, "utf8")).toBe("ORIGINAL");
  });

  it("leaves an older file alone when Suggestions has no work for it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-auto-lid-quiet-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const sourcePath = join(dir, "quiet.mkv");
    writeFileSync(sourcePath, "ORIGINAL");
    const audioStarts: number[] = [];
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      probe: async () => ({
        format: { duration: "1200" },
        streams: [
          { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "und" }, index: 1 },
        ],
      }),
      extractLanguageClip: async () => {
        audioStarts.push(1);
      },
      runLanguageLid: async () => JSON.stringify({ language: "en", probability: 0.96 }),
      fetch: (async () => new Response("[]")) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes), "content-type": "application/json" };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    const itemId = `${instanceId}:movie:13`;
    created.store.upsertItem({
      id: itemId,
      instanceId,
      arrId: 13,
      arrSeriesId: null,
      arrEpisodeFileId: null,
      type: "movie",
      title: "Quiet",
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
      sizeExempt: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        suggestionDefaults: { identifyUnknownLanguages: true },
      }),
    });
    await created.inspectPending();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(created.store.getInspection(itemId)?.audio[0]?.language).toBe("und");
    expect(created.store.openSuggestionForItem(itemId)).toBeUndefined();
    expect(audioStarts).toEqual([]);
    expect(readFileSync(sourcePath, "utf8")).toBe("ORIGINAL");
  });

  it("ignores a language result from a file that Radarr upgraded during detection", async () => {
    const env = loadEnv({ CONFIG_DIR: mkdtempSync(join(tmpdir(), "opt-upgrade-lid-")) });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    let started = false;
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      probe: async (_, size) => ({
        format: { duration: "1200" },
        streams: [
          { codec_type: "video", codec_name: "h264", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: size === 2000 ? "fra" : "und" }, index: 1 },
        ],
      }),
      extractLanguageClip: async () => undefined,
      runLanguageLid: async () => {
        started = true;
        await waiting;
        return JSON.stringify({ language: "en", probability: 0.96 });
      },
    });
    apps.push({ store: created.store, app: created });
    const { store } = created;
    await created.inspectPending();
    store.upsertInstance({ id: "radarr-a", kind: "radarr", name: "Movies", url: "http://radarr", enabled: true });
    const settings = store.getSettings();
    store.saveSettings({
      ...settings, identifyUnknownLanguagesSince: 1,
      suggestionDefaults: { ...settings.suggestionDefaults, identifyUnknownLanguages: true },
    });
    seedSuggestion(created, { id: "film", title: "Film", arrId: 1, savings: 10 });
    await created.inspectPending();
    await vi.waitFor(() => expect(started).toBe(true));
    store.upsertItem({ ...store.getItem("film")!, sizeBytes: 2000 });
    seedSuggestion(created, { id: "next", title: "Next", arrId: 2, savings: 10 });
    await created.inspectPending();
    release();
    await vi.waitFor(() => expect(store.getInspection("next")?.audio[0]?.language).toBe("eng"));
    expect(store.getInspection("film")?.sizeBytes).toBe(2000);
    expect(store.getInspection("film")?.audio[0]?.language).toBe("fra");
  });

  it("writes the identified language into suggested work that is already waiting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-auto-lid-job-"));
    const reviewPath = mkdtempSync(join(tmpdir(), "opt-review-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const sourcePath = join(dir, "film.mkv");
    writeFileSync(sourcePath, "ORIGINAL");
    let releaseLid: () => void = () => undefined;
    const lidGate = new Promise<void>((resolve) => {
      releaseLid = resolve;
    });
    let lidStarted = false;
    const created = createApp({
      env,
      clock: () => Date.UTC(2026, 5, 15, 16, 0, 0),
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      probe: async () => ({
        format: { duration: "1200" },
        streams: [
          { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "ac3", channels: 6, tags: { language: "und" }, index: 1 },
          { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "spa" }, index: 2 },
        ],
      }),
      extractLanguageClip: async () => undefined,
      runLanguageLid: async () => {
        lidStarted = true;
        await lidGate;
        return JSON.stringify({ language: "en", probability: 0.96 });
      },
      fetch: (async () => new Response("[]")) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes), "content-type": "application/json" };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    const itemId = `${instanceId}:movie:14`;
    created.store.upsertItem({
      id: itemId,
      instanceId,
      arrId: 14,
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
      sizeExempt: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await created.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        languageConfirmed: true,
        preferredLanguage: "eng",
        reviewPath,
        offPeakEnabled: true,
        offPeakStart: "01:00",
        offPeakEnd: "01:01",
        suggestionDefaults: { identifyUnknownLanguages: true },
      }),
    });
    await created.inspectPending();
    await vi.waitFor(() => expect(lidStarted).toBe(true));
    const queued = await created.app.request("/api/queue", {
      method: "POST",
      headers,
      body: JSON.stringify({ itemId }),
    });
    expect(queued.status).toBe(200);
    const waiting = created.store.listJobs().find((job) => job.itemId === itemId);
    expect(waiting?.status).toBe("held");
    created.jobs.stop();
    releaseLid();
    await vi.waitFor(() => {
      const job = created.store.listJobs().find((row) => row.itemId === itemId);
      const audio = job && "audio" in job.plan ? job.plan.audio : [];
      expect(audio).toEqual(expect.arrayContaining([expect.objectContaining({ op: "keep", index: 1, language: "eng" })]));
    });
    expect(created.store.listJobs().find((job) => job.itemId === itemId)?.status).toBe("held");
    expect(readFileSync(sourcePath, "utf8")).toBe("ORIGINAL");
  });

  it("identifies an untagged text subtitle without rewriting the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-sub-lid-"));
    const env = loadEnv({ CONFIG_DIR: dir, PORT: "7373" });
    const sourcePath = join(dir, "film.mkv");
    writeFileSync(sourcePath, "ORIGINAL");
    const sample = `1
00:01:30,000 --> 00:01:40,000
The quick brown fox jumps over the lazy dog. Hello, how are you today? This is a longer sample of English dialogue from a movie scene.
`;
    const created = createApp({
      env,
      hardware: async () => ({ backend: "cuda", cuda: true, vaapi: false, av1: false, reason: null }),
      readable: async () => true,
      extractSubtitleSample: async () => sample,
      fetch: (async () => new Response("[]")) as typeof fetch,
    });
    apps.push({ store: created.store, app: created });
    expect((await created.app.request("/api/library/items/x/detect-subtitle-language", { method: "POST", body: "{}" })).status).toBe(401);
    const setupRes = await created.app.request("/api/auth/setup", { method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }) });
    const headers = { cookie: cookie(setupRes) };
    await created.app.request("/api/integrations", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "radarr", name: "Radarr", url: "http://radarr:7878", apiKey: "k", enabled: true }),
    });
    const instanceId = created.store.listInstances()[0]?.id ?? "";
    const itemId = `${instanceId}:movie:11`;
    created.store.upsertItem({
      id: itemId,
      instanceId,
      arrId: 11,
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
    created.store.saveInspection(itemId, {
      sourceSig: `${sourcePath}|8`,
      sourceMethod: "ffprobe",
      listingState: "complete",
      durationSec: 7200,
      isoPlaylist: null,
      sizeBytes: 8,
      sizePerHourGb: 1,
      videoCodec: "h264",
      width: 1920,
      height: 1080,
      bitDepth: 8,
      hdr: "none",
      audio: [],
      subtitles: [{ index: 2, language: "und", codec: "subrip", title: "", untagged: true, forced: false, sdh: false }],
      hasChapters: false,
      hasAttachments: false,
    });
    const detected = await created.app.request(`/api/library/items/${itemId}/detect-subtitle-language`, {
      method: "POST",
      headers,
      body: JSON.stringify({ trackIndex: 2 }),
    });
    const detectedBody = (await detected.json()) as { ok?: boolean; language?: string; probability?: number };
    expect(detected.status).toBe(200);
    expect(detectedBody).toMatchObject({ ok: true, language: "eng" });
    expect(created.store.getInspection(itemId)?.subtitles[0]?.language).toBe("und");
    const applied = await created.app.request(`/api/library/items/${itemId}/apply-subtitle-language`, {
      method: "POST",
      headers,
      body: JSON.stringify({ trackIndex: 2, language: "eng", probability: detectedBody.probability }),
    });
    expect(applied.status).toBe(200);
    expect(created.store.getInspection(itemId)?.subtitles[0]).toMatchObject({ language: "eng", untagged: false });
    expect(readFileSync(sourcePath, "utf8")).toBe("ORIGINAL");
  });
});
