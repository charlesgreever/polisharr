import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createInterlaceScanner, scanInterlace } from "./interlace.ts";

describe("interlace scan", () => {
  it.skipIf(spawnSync("ffmpeg", ["-version"]).status !== 0)("distinguishes progressive motion from interlaced HD and UHD frames", async () => {
    const dir = mkdtempSync(join(tmpdir(), "polisharr-idet-"));
    try {
      for (const [size, filter, expected] of [
        ["1920x1080", "null", "progressive"],
        ["1920x1080", "tinterlace=interleave_top", "interlaced"],
        ["3840x2160", "tinterlace=interleave_bottom", "interlaced"],
      ]) {
        const path = join(dir, filter + ".mkv");
        execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=50`,
          "-vf", filter, "-t", "1.2", "-c:v", "ffv1", path]);
        expect(await scanInterlace("ffmpeg", path, { durationSec: 1.2 })).toBe(expected);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it("checks three scenes on the selected video track and separates combing from uncertain motion", async () => {
    const positions: string[] = [];
    const scan = (counts: string) => scanInterlace("ffmpeg", "/show/video.mkv", { durationSec: 120, videoIndex: 2 },
      async (_bin, args) => {
        expect(args[args.indexOf("-map") + 1]).toBe("0:2");
        positions.push(args[args.indexOf("-ss") + 1]);
        return "Single frame detection: TFF: 0 BFF: 0 Progressive: 0 Undetermined: 0\nSingle frame detection: " + counts;
      });
    expect(await scan("TFF: 0 BFF: 41 Progressive: 28 Undetermined: 31")).toBe("interlaced");
    expect(new Set(positions).size).toBe(3);
    expect(await scan("TFF: 1 BFF: 1 Progressive: 95 Undetermined: 3")).toBe("progressive");
    expect(await scan("TFF: 0 BFF: 0 Progressive: 0 Undetermined: 100")).toBe("inconclusive");
  });

  it.each([
    { combed: 20, frames: 100, expected: "interlaced" },
    { combed: 12, frames: 60, expected: "interlaced" },
    { combed: 11, frames: 40, expected: "progressive" },
    { combed: 19, frames: 100, expected: "progressive" },
  ])("classifies a single deep-scan scene with $combed combed frames out of $frames as $expected", async ({ combed, frames, expected }) => {
    const positions: number[] = [];
    const result = await scanInterlace("ffmpeg", "/show/video.mkv", { durationSec: 1000 },
      async (_bin, args) => {
        const start = Number(args[args.indexOf("-ss") + 1]);
        positions.push(start);
        if (start === 700) {
          return `Single frame detection: TFF: ${combed} BFF: 0 Progressive: ${frames - combed} Undetermined: 0`;
        }
        return "Single frame detection: TFF: 0 BFF: 0 Progressive: 96 Undetermined: 0";
      }, "deep");
    expect(result).toBe(expected);
    expect(new Set(positions).size).toBe(17);
    expect(positions).toEqual(expect.arrayContaining([150, 500, 850]));
  });
});

describe("interlace scan cache", () => {
  const item = { path: "/show/video.mkv", fileChangedAt: 1000 };
  const report = { sourceSig: "/show/video.mkv|42", durationSec: 120 };

  it("keeps quick and deep results for the same file and invalidates both after it changes", async () => {
    const scanner = createInterlaceScanner(async (_path, _report, depth) => depth === "deep" ? "interlaced" : "progressive");
    expect(await scanner.scan(item, report)).toBe("progressive");
    expect(scanner.lookup(item, report, "deep")).toBeUndefined();
    expect(await scanner.scan(item, report, "deep")).toBe("interlaced");
    expect(scanner.lookup(item, report)).toBe("progressive");
    expect(scanner.lookup(item, report, "deep")).toBe("interlaced");
    const replaced = { ...item, fileChangedAt: 2000 };
    expect(scanner.lookup(replaced, report)).toBeUndefined();
    expect(scanner.lookup(replaced, report, "deep")).toBeUndefined();
  });

  it("keeps failures visible during long previews and retries after a fresh preview starts", async () => {
    vi.useFakeTimers();
    try {
      let available = false;
      const scanner = createInterlaceScanner(async () => {
        if (!available) throw new Error("File unavailable");
        return "progressive";
      });
      expect(await scanner.scan(item, report, "deep")).toBe("failed");
      scanner.retryFailures([item], "deep");
      expect(scanner.lookup(item, report, "deep")).toBe("failed");
      vi.advanceTimersByTime(61_000);
      expect(scanner.lookup(item, report, "deep")).toBe("failed");
      scanner.retryFailures([item], "quick");
      expect(scanner.lookup(item, report, "deep")).toBe("failed");
      scanner.retryFailures([item], "deep");
      expect(scanner.lookup(item, report, "deep")).toBeUndefined();
      available = true;
      expect(await scanner.scan(item, report, "deep")).toBe("progressive");
    } finally {
      vi.useRealTimers();
    }
  });
});
