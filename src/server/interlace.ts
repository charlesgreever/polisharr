import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { InspectionReport, LibraryItem } from "./types.ts";
import type { InterlaceResult, ScanDepth } from "../restoration.ts";

type Track = Pick<InspectionReport, "durationSec" | "videoIndex">;
type Source = Pick<InspectionReport, "sourceSig"> & Track;
type SourceFile = Pick<LibraryItem, "path" | "fileChangedAt">;
export type InterlaceProbe = (path: string, report: Track, depth: ScanDepth) => Promise<InterlaceResult>;

const scanPositions = {
  quick: [15, 50, 85],
  deep: Array.from({ length: 17 }, (_, index) => 10 + index * 5),
};

function countScene(log: string) {
  // Field flags help when motion is too sparse for idet to classify the scene.
  const flagged = log.match(/\bi:[TB]\s/g)?.length ?? 0;
  // Single-frame counts keep one noisy frame from affecting the rest of the scene.
  const counts = /Single frame detection:\s*TFF:\s*(\d+)\s+BFF:\s*(\d+)\s+Progressive:\s*(\d+)\s+Undetermined:\s*(\d+)/gi;
  let combed = 0;
  let progressive = 0;
  let total = 0;
  for (const match of log.matchAll(counts)) {
    const [, top, bottom, clean, unknown] = match.map(Number);
    combed += top + bottom;
    progressive += clean;
    total += top + bottom + clean + unknown;
  }
  return { flagged, combed, progressive, total };
}

async function sample(ffmpeg: string, args: string[]) {
  const { stderr } = await promisify(execFile)(ffmpeg, args, {
    timeout: 30000, maxBuffer: 512 * 1024, env: { ...process.env, LC_ALL: "C" },
  });
  return stderr;
}

export async function scanInterlace(
  ffmpeg: string,
  path: string,
  report: Track,
  run = sample,
  depth: ScanDepth = "quick",
): Promise<InterlaceResult> {
  const stream = report.videoIndex == null ? "0:V:0" : "0:" + report.videoIndex;
  const positions = report.durationSec >= 20 ? scanPositions[depth] : [0];
  let combed = 0;
  let progressive = 0;
  let total = 0;
  let flagged = 0;
  let combedScene = false;
  for (const percent of positions) {
    const start = percent ? Math.floor(report.durationSec * percent / 100) : 0;
    const log = await run(ffmpeg, [
      "-hide_banner", "-nostdin", "-nostats", "-threads", "2", "-ss", String(start), "-i", path,
      "-map", stream, "-an", "-sn", "-dn", "-filter_threads", "2", "-vf", "showinfo=checksum=0,idet=intl_thres=1.15",
      "-frames:v", "96", "-f", "null", "-",
    ]);
    const scene = countScene(log);
    flagged += scene.flagged;
    combed += scene.combed;
    progressive += scene.progressive;
    total += scene.total;
    combedScene ||= scene.combed >= 12 && scene.combed >= scene.total * 0.2;
  }
  if (total < 24) return "inconclusive";
  if (flagged >= total * 0.8 && progressive < total * 0.2) return "interlaced";
  if (combedScene || (combed >= 12 && combed >= total * 0.2)) return "interlaced";
  if (progressive >= total * 0.5 && combed < total * 0.05) return "progressive";
  return "inconclusive";
}

// Share scans across preview, confirmation and both presets. Limit NAS reads across concurrent requests.
export function createInterlaceScanner(probe: InterlaceProbe) {
  const cache = new Map<string, { key: string; result: InterlaceResult; at: number }>();
  const pending = new Map<string, Promise<InterlaceResult>>();
  const lanes = [Promise.resolve(), Promise.resolve()];
  let next = 0;
  function cacheKey({ path }: Pick<SourceFile, "path">, depth: ScanDepth) {
    return JSON.stringify([path, depth]);
  }
  function sourceKey(item: SourceFile, report: Source) {
    return JSON.stringify([report.sourceSig, item.fileChangedAt, report.videoIndex, report.durationSec]);
  }
  function lookup(item: SourceFile, report: Source, depth: ScanDepth = "quick") {
    const hit = cache.get(cacheKey(item, depth));
    return hit?.key === sourceKey(item, report) ? hit.result : undefined;
  }
  // Keep failures visible throughout a series preview, even if the preview takes more than a minute.
  function retryFailures(items: ReadonlyArray<Pick<SourceFile, "path">>, depth: ScanDepth) {
    const now = Date.now();
    for (const item of items) {
      const slot = cacheKey(item, depth);
      const hit = cache.get(slot);
      if (hit?.result === "failed" && now - hit.at > 60_000) cache.delete(slot);
    }
  }
  function scan(item: SourceFile, report: Source, depth: ScanDepth = "quick"): Promise<InterlaceResult> {
    retryFailures([item], depth);
    const hit = lookup(item, report, depth);
    if (hit) return Promise.resolve(hit);
    const slot = cacheKey(item, depth);
    const key = sourceKey(item, report);
    const id = JSON.stringify([slot, key]);
    const running = pending.get(id);
    if (running) return running;
    const lane = next++ % lanes.length;
    const task = lanes[lane].then(() => probe(item.path, report, depth))
      .catch(() => "failed" as const)
      .then((result) => {
        cache.set(slot, { key, result, at: Date.now() });
        pending.delete(id);
        return result;
      });
    pending.set(id, task);
    lanes[lane] = task.then(() => {});
    return task;
  }
  return { lookup, retryFailures, scan };
}
