import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { promote, replaceLibraryFile } from "./promote.ts";

describe("promotion", () => {
  it("keeps all three files when a different movie already occupies the MKV path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "polisharr-collision-"));
    const files = ["film.mp4", "film.mkv", "review.mkv"].map((name) => join(dir, name));
    files.forEach((file) => writeFileSync(file, file));
    await expect(replaceLibraryFile(files[2]!, files[1]!, files[0]!)).rejects.toThrow();
    expect(files.map((file) => readFileSync(file, "utf8"))).toEqual(files);
  });

  it("renames a sidecar from a sibling folder on the same volume", async () => {
    const root = mkdtempSync(join(tmpdir(), "opt-promote-vol-"));
    const library = join(root, "Movies");
    const review = join(root, "review-path");
    mkdirSync(library);
    mkdirSync(review);
    const original = join(library, "movie.mkv");
    const output = join(review, "movie-job.mkv");
    writeFileSync(original, "ORIGINAL-BYTES");
    writeFileSync(output, "NEW-SIDECAR-BYTES");
    const { method } = await replaceLibraryFile(output, original);
    expect(method).toBe("rename");
    expect(readFileSync(original, "utf8")).toBe("NEW-SIDECAR-BYTES");
    expect(existsSync(output)).toBe(false);
    expect(existsSync(`${original}.opt-new`)).toBe(false);
    expect(existsSync(`${original}.opt-old`)).toBe(false);
  });

  it("deletes the macOS AppleDouble fork next to a sidecar after Keep rename", async () => {
    const root = mkdtempSync(join(tmpdir(), "opt-promote-fork-"));
    const library = join(root, "Movies");
    const review = join(root, "review-path");
    mkdirSync(library);
    mkdirSync(review);
    const original = join(library, "movie.mkv");
    const output = join(review, "movie-job.mkv");
    const fork = join(review, "._movie-job.mkv");
    writeFileSync(original, "ORIGINAL-BYTES");
    writeFileSync(output, "NEW-SIDECAR-BYTES");
    writeFileSync(fork, "APPLEDOUBLE");
    await replaceLibraryFile(output, original);
    expect(existsSync(output)).toBe(false);
    expect(existsSync(fork)).toBe(false);
    expect(readFileSync(original, "utf8")).toBe("NEW-SIDECAR-BYTES");
  });

  it("does not overwrite the original until the new file is ready", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-promote-"));
    const original = join(dir, "movie.mkv");
    const output = join(dir, "sidecar.mkv");
    writeFileSync(original, "ORIGINAL-BYTES");
    writeFileSync(output, "NEW-SIDECAR-BYTES");
    await replaceLibraryFile(output, original);
    expect(readFileSync(original, "utf8")).toBe("NEW-SIDECAR-BYTES");
    expect(existsSync(`${original}.opt-new`)).toBe(false);
    expect(existsSync(`${original}.opt-old`)).toBe(false);
  });

  it("replaces a library file whose name contains an ampersand without leaving a sibling staging file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-promote-amp-"));
    const original = join(dir, "Paw Patrol - S12E10 - Search & Rescue - kitties [WEBDL-1080p EAC3 5.1 AtotIK].mkv");
    const output = join(dir, "sidecar.mkv");
    writeFileSync(original, "ORIGINAL-BYTES");
    writeFileSync(output, "NEW-SIDECAR-BYTES");
    await replaceLibraryFile(output, original);
    expect(readFileSync(original, "utf8")).toBe("NEW-SIDECAR-BYTES");
    expect(existsSync(`${original}.opt-new`)).toBe(false);
  });

  it("keeps the original when the staged copy cannot be created", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-promote-fail-"));
    const original = join(dir, "movie.mkv");
    writeFileSync(original, "ORIGINAL-BYTES");
    await expect(replaceLibraryFile(join(dir, "missing.mkv"), original)).rejects.toThrow();
    expect(readFileSync(original, "utf8")).toBe("ORIGINAL-BYTES");
  });

  it("writes an ISO Keep as MKV and removes the original disc image", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-promote-iso-"));
    const iso = join(dir, "movie.iso");
    const sidecar = join(dir, "sidecar.mkv");
    writeFileSync(iso, "ISO-BYTES");
    writeFileSync(sidecar, "MKV-BYTES");
    const commands: Array<{ url: string; method?: string }> = [];
    const result = await promote({
      item: {
        id: "m1",
        instanceId: "radarr",
        instanceName: "Radarr",
        arrId: 10,
        arrSeriesId: null,
        arrEpisodeFileId: null,
        type: "movie",
        title: "Film",
        showTitle: null,
        season: null,
        episode: null,
        episodeTitle: null,
        path: iso,
        sizeBytes: 9,
        quality: "Bluray-2160p",
        resolution: "2160",
        profile: "HD",
        tags: [],
        posterRemoteUrl: null,
        hasPoster: false,
        sizeExempt: false,
      },
      outputPath: sidecar,
      sourceSize: 9,
      outputSize: 4,
      plan: {
        origin: "custom",
        video: { kind: "copy" },
        audio: [],
        subtitles: [],
        container: "mkv",
        writeMode: "sidecar",
        warning: null,
        reasons: ["Remux"],
        estimatedOutputBytes: 4,
        category: "movie4kHdr",
      },
      decrypt: () => "key",
      fetch: (async (url, init) => {
        commands.push({ url: String(url), method: init?.method });
        return new Response("{}", { status: 201 });
      }) as typeof fetch,
      instance: { kind: "radarr", url: "http://radarr:7878", secret: "enc" },
      players: [{ kind: "jellyfin", url: "http://jellyfin:8096", token: "t" }],
    });
    expect(result.replaced).toBe(true);
    expect(result.destPath).toBe(join(dir, "movie.mkv"));
    expect(readFileSync(result.destPath, "utf8")).toBe("MKV-BYTES");
    expect(iso).not.toBe(result.destPath);
    expect(existsSync(iso)).toBe(false);
    expect(commands.some((c) => c.url.includes("/api/v3/command"))).toBe(false);
    expect(commands.some((c) => c.url.includes("/Library/Refresh") && c.method === "POST")).toBe(true);
  });

  it("counts a successful replace even when Arr HTTP would fail", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-promote-arr-"));
    const original = join(dir, "movie.mkv");
    const output = join(dir, "sidecar.mkv");
    writeFileSync(original, "OLD");
    writeFileSync(output, "NEW");
    const result = await promote({
      item: {
        id: "m1",
        instanceId: "radarr",
        instanceName: "Radarr",
        arrId: 10,
        arrSeriesId: null,
        arrEpisodeFileId: null,
        type: "movie",
        title: "Film",
        showTitle: null,
        season: null,
        episode: null,
        episodeTitle: null,
        path: original,
        sizeBytes: 3,
        quality: "HD",
        resolution: "1080",
        profile: "HD",
        tags: [],
        posterRemoteUrl: null,
        hasPoster: false,
        sizeExempt: false,
      },
      outputPath: output,
      sourceSize: 10,
      outputSize: 4,
      decrypt: () => "key",
      fetch: (async () => new Response("nope", { status: 500 })) as typeof fetch,
      instance: { kind: "radarr", url: "http://radarr", secret: "enc" },
      players: [],
    });
    expect(result.replaced).toBe(true);
    expect(result.savedBytes).toBe(6);
    expect(result.warning).toBeNull();
    expect(readFileSync(original, "utf8")).toBe("NEW");
  });

  it("sends a Plex token in a header instead of the refresh URL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opt-promote-plex-"));
    const original = join(dir, "movie.mkv");
    const output = join(dir, "sidecar.mkv");
    writeFileSync(original, "OLD");
    writeFileSync(output, "NEW");
    const requests: Array<{ url: string; token: string | null }> = [];
    await promote({
      item: {
        id: "m1", instanceId: "radarr", instanceName: "Radarr", arrId: 10, arrSeriesId: null,
        arrEpisodeFileId: null, type: "movie", title: "Film", showTitle: null, season: null, episode: null,
        episodeTitle: null, path: original, sizeBytes: 3, quality: "HD", resolution: "1080", profile: "HD",
        tags: [], posterRemoteUrl: null, hasPoster: false, sizeExempt: false,
      },
      outputPath: output,
      sourceSize: 3,
      outputSize: 2,
      decrypt: () => "arr-key",
      fetch: (async (input, init) => {
        requests.push({ url: String(input), token: new Headers(init?.headers).get("X-Plex-Token") });
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
      instance: { kind: "radarr", url: "http://radarr", secret: "enc" },
      players: [{ kind: "plex", url: "http://plex:32400", token: "plex-secret" }],
    });

    const plex = requests.find((request) => request.url.includes("plex"));
    expect(plex).toEqual({ url: "http://plex:32400/library/sections/all/refresh", token: "plex-secret" });
  });
});

it("preserves both library editions when an MP4 conversion would overwrite an existing MKV", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polisharr-editions-"));
  const mp4 = join(dir, "Film.mp4");
  const mkv = join(dir, "Film.mkv");
  const finished = join(dir, "finished.mkv");
  writeFileSync(mp4, "ORIGINAL");
  writeFileSync(mkv, "OTHER EDITION");
  writeFileSync(finished, "CONVERTED");

  const result = await replaceLibraryFile(finished, mkv, mp4).then(() => "replaced", () => "refused");
  expect(readFileSync(mkv, "utf8")).toBe("OTHER EDITION");
  expect(readFileSync(mp4, "utf8")).toBe("ORIGINAL");
  expect(readFileSync(finished, "utf8")).toBe("CONVERTED");
  expect(result).toBe("refused");
});

it("leaves an upgraded MP4 alone if it changes while Keep checks the destination", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polisharr-upgrade-"));
  const mp4 = join(dir, "Film.mp4");
  const mkv = join(dir, "Film.mkv");
  const finished = join(dir, "finished.mkv");
  writeFileSync(mp4, "ORIGINAL");
  writeFileSync(finished, "CONVERTED");
  const pending = replaceLibraryFile(finished, mkv, mp4);
  writeFileSync(mp4, "NEW EDITION");
  await expect(pending).rejects.toThrow(/changed/i);
  expect(readFileSync(mp4, "utf8")).toBe("NEW EDITION");
  expect(readFileSync(finished, "utf8")).toBe("CONVERTED");
  expect(existsSync(mkv)).toBe(false);
});
