import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseFfprobe } from "./inspect.ts";
import { ffmpegOptimizer } from "./optimize.ts";
import type { ExecutablePlan } from "./types.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const durationSec = 8039.574;
const targetBytes = Math.round(2.5 * 1024 ** 3 * durationSec / 3600);
const packet = (index: number, size: number) => `packet|stream_index=${index}|size=${size}\n`;
const dts = { index: 1, codec_type: "audio", codec_name: "dts", profile: "DTS-HD MA", channels: 8 };
const video = { index: 0, codec_type: "video", codec_name: "h264", width: 1920, height: 804 };

async function fixture(packets: string, metadata: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "polisharr-audio-"));
  roots.push(root);
  const sourcePath = join(root, "movie.mkv");
  const ffprobe = join(root, "probe.cjs");
  const ffmpeg = join(root, "encode.cjs");
  const format = { duration: String(durationSec) };
  const input = { format, streams: [video, { ...dts, ...metadata }, { ...dts, index: 3 }] };
  const output = { format, streams: [{ ...video, codec_name: "av1" }, dts] };
  await writeFile(sourcePath, "original");
  await writeFile(ffprobe, `#!/usr/bin/env node
if (process.argv.includes("-show_packets")) {
  const packets = ${JSON.stringify(packets)};
  process.stdout.write(packets.slice(0, 18));
  setTimeout(() => process.stdout.write(packets.slice(18)), 5);
} else {
  const result = ${JSON.stringify(output)};
  if (require("node:fs").readFileSync(process.argv.at(-1), "utf8").includes("both")) result.streams.push({ ...result.streams[1], index: 2 });
  console.log(JSON.stringify(process.argv.at(-1) === ${JSON.stringify(sourcePath)} ? ${JSON.stringify(input)} : result));
}`, { mode: 0o755 });
  await writeFile(ffmpeg, `#!/usr/bin/env node
const bitrate = process.argv[process.argv.indexOf("-b:v") + 1];
const both = process.argv.includes("0:a?") || process.argv.includes("0:3");
require("node:fs").writeFileSync(process.argv.at(-1), bitrate + (both ? " both" : ""));
`, { mode: 0o755 });
  const plan: ExecutablePlan = {
    origin: "bulk", category: "movie1080p", writeMode: "sidecar", container: "mkv",
    reasons: [], warning: null, estimatedOutputBytes: targetBytes,
    video: { kind: "size", codec: "av1", bitDepth: 8, targetBytes, downscale1080p: false, mustEncode: true },
    audio: [{ op: "keep", index: 1 }, { op: "remove", index: 3 }], subtitles: [],
  };
  const run = () => ffmpegOptimizer({ capacity: async () => 80 * 1024 ** 3 })({
    sourcePath, reviewDir: join(root, "review"), target: "av1", backend: "cuda",
    report: parseFfprobe(sourcePath, 20928909499, input), plan, conservative: false,
    ffmpeg, ffprobe, mkvmerge: join(root, "no-remux"),
  });
  return { run, sourcePath, plan };
}

describe("size-targeted encoding with copied audio", () => {
  it("reserves the measured 5,035,122,908 DTS-HD bytes from Deadpool 2 and excludes removed streams", async () => {
    const { run } = await fixture(packet(1, 2000000000) + packet(3, 700000000) + packet(1, 2000000000) + packet(1, 1035122908));
    const result = await run();
    expect(await readFile(result.sidecarPath, "utf8")).toBe("946934");
    expect(result.stageMs?.audioScan).toBeGreaterThanOrEqual(0);
    expect(result.stageMs?.mux).toBeUndefined();
  });

  it("prefers whole-track bytes over a conflicting stream rate", async () => {
    const { run } = await fixture("", { bit_rate: "3000000", tags: { NUMBER_OF_BYTES: "5035122908" } });
    const result = await run();
    expect(await readFile(result.sidecarPath, "utf8")).toBe("946934");
    expect(result.stageMs?.audioScan).toBeUndefined();
  });

  it("measures the full DTS-HD stream when ffprobe reports only the core rate", async () => {
    const { run } = await fixture(packet(1, 5035122908), { bit_rate: "1536000" });
    const result = await run();
    expect(await readFile(result.sidecarPath, "utf8")).toBe("946934");
  });

  it("budgets multiple retained streams from the same scan", async () => {
    const { run, plan } = await fixture(packet(1, 4035122908) + packet(3, 1000000000));
    plan.audio[1] = { op: "keep", index: 3 };
    const result = await run();
    expect(await readFile(result.sidecarPath, "utf8")).toBe("946934 both");
  });

  it("skips the scan for constant-quality video", async () => {
    const { run, plan } = await fixture("");
    plan.video = { kind: "quality", quality: 24, codec: "av1", bitDepth: 8, downscale1080p: false };
    expect((await run()).stageMs?.audioScan).toBeUndefined();
  });

  it.each([
    { bit_rate: "1536000", tags: { "NUMBER_OF_BYTES-eng": "5035122908" } },
    { bit_rate: "1536000", tags: { BPS: "5010338" } },
    { bit_rate: "5010338" },
  ])("uses reliable metadata without scanning the file %j", async (metadata) => {
    const { run } = await fixture("", metadata);
    const result = await run();
    expect(await readFile(result.sidecarPath, "utf8")).toBe("946934");
    expect(result.stageMs?.audioScan).toBeUndefined();
  });

  it.each(["", packet(3, 100), packet(1, 400) + "packet|stream_index=1|size=N/A"])(
    "preserves the source when the retained track cannot be measured (%s)", async (packets) => {
      const { run, sourcePath } = await fixture(packets);
      await expect(run()).rejects.toThrow(/audio/i);
      expect(await readFile(sourcePath, "utf8")).toBe("original");
    },
  );
});
