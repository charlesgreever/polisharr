import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanInterlace } from "./interlace.ts";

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
});
