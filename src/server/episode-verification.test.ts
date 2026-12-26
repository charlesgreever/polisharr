import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "./app.ts";
import { loadEnv } from "./env.ts";
import { encryptSecret } from "./secrets.ts";
import { cookie } from "./fixtures/http.ts";

const apps: ReturnType<typeof createApp>[] = [];
afterEach(async () => {
  for (const ctx of apps.splice(0)) {
    ctx.stopNodePresence();
    ctx.stopImportQueues();
    ctx.jobs.stop();
    ctx.previews.stop();
    ctx.alerts.stop();
    await ctx.playbackMonitor.stop();
    ctx.store.close();
  }
});

async function setup(output: string, guide: unknown[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "polish-verify-"));
  const verifier = join(dir, "verify");
  writeFileSync(verifier, "#!/usr/bin/env node\nprocess.stdin.resume(); process.stdin.on('end', () => { " + output + " });", { mode: 0o755 });
  const ctx = createApp({
    env: loadEnv({ CONFIG_DIR: dir, EPISODE_VERIFIER: verifier }),
    hardware: async () => ({ backend: "none", cuda: false, vaapi: false, av1: false, reason: null }),
    fetch: async (url) => Response.json(String(url).endsWith("/api/v3/episode?seriesId=4") ? guide : []),
  });
  apps.push(ctx);
  const login = await ctx.app.request("/api/auth/setup", {
    method: "POST", body: JSON.stringify({ username: "ada", password: "secret12" }),
  });
  const headers = { cookie: cookie(login) };
  const instanceId = ctx.store.upsertInstance({ kind: "sonarr", name: "Sonarr", url: "http://sonarr", enabled: true, secret: encryptSecret(ctx.secret, "test-only") });
  for (const episode of [1, 2]) {
    const path = join(dir, episode + ".mkv");
    writeFileSync(path, "MEDIA");
    ctx.store.upsertItem({
      id: "ep" + episode, instanceId, arrId: episode, arrSeriesId: 4, arrEpisodeFileId: episode,
      type: "episode", title: "Show", showTitle: "Show", season: 1, episode,
      episodeTitle: episode === 1 ? "Bubble Duckies" : "Train Race", path, sizeBytes: 5,
      quality: "HD", resolution: "1080", profile: "HD", tags: [], posterRemoteUrl: null, sizeExempt: false,
    });
  }
  const url = `/api/library/series/${instanceId}/4/verification`;
  const request = (method = "GET", suffix = "") => ctx.app.request(url + suffix, { method, headers });
  return { ctx, url, request, dir };
}

it("reports likely mislabels and matching audio without disclosing paths or touching the files", async () => {
  const { ctx, url, request, dir } = await setup(`console.log(JSON.stringify({ results: [
    {matches:{metadata:1},peers:[1],unavailable:[]},
    {matches:{subtitles:1,speech:1,ocr:1},peers:[0],unavailable:["metadata"]}
  ] }))`);
  expect((await ctx.app.request(url, { method: "POST" })).status).toBe(401);
  expect((await request("POST")).status).toBe(202);
  await vi.waitFor(async () => {
    const result = await (await request("GET", "?limit=1")).json();
    expect(result).toMatchObject({ status: "complete", total: 2, flagged: 2, nextOffset: 1 });
    expect(JSON.stringify(result)).not.toContain(dir);
  });
  const result = await (await request()).json();
  expect(result.items).toContainEqual(expect.objectContaining({
    id: "ep2", status: "mismatch", likely: "S01E01 · Bubble Duckies", confidence: "high",
    duplicates: ["S01E01 · Bubble Duckies"], unavailable: ["metadata"],
  }));
  expect(readFileSync(join(dir, "2.mkv"), "utf8")).toBe("MEDIA");
  expect(ctx.store.listJobs()).toHaveLength(0);
});

it("keeps conflicting clues visible and discards results after a same-size replacement", async () => {
  const { ctx, request } = await setup(`console.log(JSON.stringify({ results: [
    {matches:{metadata:1,subtitles:2},peers:[],unavailable:[]},
    {matches:{},peers:[],unavailable:["speech","subtitles","ocr"]}
  ] }))`);
  await request("POST");
  await vi.waitFor(async () => {
    expect(await (await request()).json()).toMatchObject({
      status: "complete", items: [{ status: "conflict", likely: null }, { status: "uncertain", likely: null }],
    });
  });
  expect(await (await request("GET", "?flagged=1")).json()).toMatchObject({ items: [{ id: "ep1" }] });
  ctx.store.upsertItem({ ...ctx.store.getItem("ep1")!, arrEpisodeFileId: 111 });
  expect(await (await request()).json()).toMatchObject({ status: "stale", items: [] });
});

it("cancels an active scan and prevents overlapping scans", async () => {
  const { request } = await setup("setTimeout(() => {}, 30000)");
  expect((await request("POST")).status).toBe(202);
  expect((await request("POST")).status).toBe(409);
  expect(await (await request("DELETE")).json()).toEqual({ ok: true });
  await vi.waitFor(async () => expect(await (await request()).json()).toMatchObject({ status: "cancelled" }));
});

it("rejects partial output and preserves the source when the helper fails", async () => {
  const { request, dir } = await setup('console.log(JSON.stringify({ results: [] }))');
  await request("POST");
  await vi.waitFor(async () => expect(await (await request()).json()).toMatchObject({ status: "failed", items: [] }));
  expect(readFileSync(join(dir, "1.mkv"), "utf8")).toBe("MEDIA");
});

it("checks a two-part file once and shows both episode labels without a duplicate warning", async () => {
  const { ctx, request } = await setup(`console.log(JSON.stringify({results: [
    {matches:{metadata:1},unavailable:[],peers:[]}
  ]}))`);
  const first = ctx.store.getItem("ep1")!;
  ctx.store.upsertItem({ ...ctx.store.getItem("ep2")!, path: first.path, arrEpisodeFileId: first.arrEpisodeFileId });
  expect(await (await request("POST")).json()).toMatchObject({ total: 1 });
  await vi.waitFor(async () => {
    expect(await (await request()).json()).toMatchObject({
      status: "complete", total: 2, items: [{ status: "shared", duplicates: [] }, { status: "shared", duplicates: [] }],
    });
  });
});

it("includes missing titles from the correct Sonarr series in the search", async () => {
  const { request } = await setup(`console.log(JSON.stringify({ results: [
    {matches:{metadata:99},peers:[],unavailable:[]}, {matches:{},peers:[],unavailable:[]}
  ] }))`, [
    { seriesId: 4, id: 99, title: "Snow Day", episodeNumber: 3, seasonNumber: 1 },
    { seriesId: 7, id: 99, title: "Wrong Show", episodeNumber: 2, seasonNumber: 1 },
  ]);
  await request("POST");
  await vi.waitFor(async () => {
    const result = await (await request("GET", "?flagged=1")).json();
    expect(result.items).toMatchObject([{ likely: "S01E03 · Snow Day", status: "mismatch" }]);
  });
});
