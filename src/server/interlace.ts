import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { InspectionReport, LibraryItem } from "./types.ts";
import type { InterlaceResult } from "../restoration.ts";

type Track = Pick<InspectionReport, "durationSec" | "videoIndex">;
export type InterlaceProbe = (path: string, report: Track) => Promise<InterlaceResult>;

async function sample(ffmpeg: string, args: string[]) {
  const { stderr } = await promisify(execFile)(ffmpeg, args, {
    timeout: 30000, maxBuffer: 512 * 1024, env: { ...process.env, LC_ALL: "C" },
  });
  return stderr;
}

export async function scanInterlace(ffmpeg: string, path: string, report: Track, run = sample): Promise<InterlaceResult> {
  const stream = report.videoIndex == null ? "0:V:0" : "0:" + report.videoIndex;
  const positions = report.durationSec >= 20 ? [0.15, 0.5, 0.85] : [0];
  let combed = 0;
  let progressive = 0;
  let total = 0;
  let flagged = 0;
  for (const fraction of positions) {
    const start = fraction ? Math.floor(report.durationSec * fraction) : 0;
    const log = await run(ffmpeg, [
      "-hide_banner", "-nostdin", "-nostats", "-threads", "2", "-ss", String(start), "-i", path,
      "-map", stream, "-an", "-sn", "-dn", "-filter_threads", "2", "-vf", "showinfo=checksum=0,idet=intl_thres=1.15",
      "-frames:v", "96", "-f", "null", "-",
    ]);
    // Count field flags before idet modifies them. They help when motion is too sparse to classify.
    flagged += log.match(/\bi:[TB]\s/g)?.length ?? 0;
    // Single-frame counts avoid treating an entire static scene as interlaced after one noisy frame.
    const counts = /Single frame detection:\s*TFF:\s*(\d+)\s+BFF:\s*(\d+)\s+Progressive:\s*(\d+)\s+Undetermined:\s*(\d+)/gi;
    for (const match of log.matchAll(counts)) {
      const [, top, bottom, clean, unknown] = match.map(Number);
      combed += top + bottom;
      progressive += clean;
      total += top + bottom + clean + unknown;
    }
  }
  if (total < 24) return "inconclusive";
  if (flagged >= total * 0.8 && progressive < total * 0.2) return "interlaced";
  if (combed >= 12 && combed >= total * 0.2) return "interlaced";
  if (progressive >= total * 0.5 && combed < total * 0.05) return "progressive";
  return "inconclusive";
}

// Share scans across preview, confirmation and both presets. Limit NAS reads across concurrent requests.
export function createInterlaceScanner(probe: InterlaceProbe) {
  const cache = new Map<string, { key: string; result: InterlaceResult; at: number }>();
  const pending = new Map<string, Promise<InterlaceResult>>();
  const lanes = [Promise.resolve(), Promise.resolve()];
  let next = 0;
  function key(item: LibraryItem, report: InspectionReport) {
    return JSON.stringify([report.sourceSig, item.fileChangedAt, report.videoIndex, report.durationSec]);
  }
  function lookup(item: LibraryItem, report: InspectionReport) {
    const hit = cache.get(item.path);
    if (!hit || hit.key !== key(item, report)) return undefined;
    if (hit.result === "failed" && Date.now() - hit.at > 60_000) return undefined;
    return hit.result;
  }
  function scan(item: LibraryItem, report: InspectionReport): Promise<InterlaceResult> {
    const hit = lookup(item, report);
    if (hit) return Promise.resolve(hit);
    const id = key(item, report);
    const running = pending.get(id);
    if (running) return running;
    const lane = next++ % lanes.length;
    const task = lanes[lane].then(() => probe(item.path, report))
      .catch(() => "failed" as const)
      .then((result) => {
        cache.set(item.path, { key: id, result, at: Date.now() });
        pending.delete(id);
        return result;
      });
    pending.set(id, task);
    lanes[lane] = task.then(() => {});
    return task;
  }
  return { lookup, scan };
}
