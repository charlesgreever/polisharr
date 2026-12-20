import { isTrustedRevision, readFileRevision, readVerifiedFileRevision, revisionsMatch, revisionsMatchContent } from "./file-revision.ts";
import { access, stat } from "node:fs/promises";
import type { Store } from "./store.ts";
import type { InspectionReport, LibraryItem } from "./types.ts";
import { isMediaFilePath, isIsoPath, isoInspectionLooksStale, isoListingLooksUsable, parseFfmpegListing, parseFfprobe, referenceDurationSec, shouldConfirmMediaEnd, truncatedSourceReason, unlistedIsoReport } from "./inspect.ts";
import { isoInputAttempts, toolLocaleEnv } from "./optimize.ts";

export type InspectionRunnerOptions = {
  store: Store;
  ffmpeg: string;
  ffprobe: string;
  readable?: (path: string) => Promise<boolean>;
  probe?: (path: string, size: number) => Promise<Record<string, unknown>>;
  probeEnd?: (path: string) => Promise<number | null>;
  listIso?: (path: string, size: number) => Promise<string>;
  recomputeSuggestion: (itemId: string) => unknown;
};

export type ReinspectionResult =
  | { ok: true; report: InspectionReport }
  | { ok: false; warning: string; report?: undefined };

export function createInspectionRunner(opts: InspectionRunnerOptions) {
  let requestedVersion = 0;
  let completedVersion = 0;
  let walkPromise: Promise<void> | null = null;
  const priority = new Set<string>();

  function inspectPending(): Promise<void> {
    requestedVersion += 1;
    if (!walkPromise) walkPromise = drainWalks();
    return walkPromise;
  }

  async function drainWalks(): Promise<void> {
    try {
      while (completedVersion < requestedVersion) {
        const targetVersion = requestedVersion;
        await runInspectWalk();
        completedVersion = targetVersion;
      }
    } finally {
      walkPromise = null;
    }
  }

  async function runInspectWalk(): Promise<void> {
    try {
      await walkPending();
    } catch (error) {
      if (error instanceof Error && /not open/i.test(error.message)) return;
      throw error;
    }
  }

  async function walkPending(): Promise<void> {
    const pending = opts.store.pendingInspectionIds();
    if (priority.size) pending.sort((a, b) => Number(priority.has(b)) - Number(priority.has(a)));
    const counts = opts.store.inspectionCounts();
    if (!pending.length) {
      publishInspect(false, 0, counts);
      return;
    }
    const concurrency = Math.max(1, Math.min(opts.store.getSettings().inspectConcurrency, pending.length));
    let cursor = 0;
    let remaining = pending.length;
    const inFlightPaths = new Map<string, Promise<ReinspectionResult>>();

    async function inspectDeduplicated(item: LibraryItem): Promise<ReinspectionResult> {
      const key = item.path ? `${item.instanceId}|${item.path}|${item.sizeBytes}` : "";
      const active = key ? inFlightPaths.get(key) : undefined;
      if (active) {
        await active;
        if (!inspectStillOpen(item)) {
          const existing = opts.store.getInspection(item.id);
          return existing ? { ok: true, report: existing } : { ok: false, warning: opts.store.fileErrorReason(item.path) ?? "Inspection failed." };
        }
      }
      const task = inspectItem(item).finally(() => {
        if (key && inFlightPaths.get(key) === task) inFlightPaths.delete(key);
      });
      if (key) inFlightPaths.set(key, task);
      return task;
    }

    async function worker(): Promise<void> {
      while (cursor < pending.length) {
        const id = pending[cursor++];
        if (!id) break;
        publishInspect(true, --remaining, counts);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const item = opts.store.getItem(id);
        // An earlier episode may have supplied this file's report while it waited.
        if (item && inspectStillOpen(item)) {
          const result = await inspectDeduplicated(item);
          if (!result.ok && opts.store.fileErrorReason(item.path)) counts.failed += 1;
        }
        priority.delete(id);
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    publishInspect(false, leftoverCount(), opts.store.inspectionCounts());
  }

  function applyReport(item: LibraryItem, report: InspectionReport): void {
    opts.store.saveInspection(item.id, report);
    opts.store.clearFileErrorsForItem(item.id);
    opts.store.clearFileError(item.path);
    opts.recomputeSuggestion(item.id);
  }

  function siblingInspection(item: LibraryItem): InspectionReport | undefined {
    const sourceSig = `${item.path}|${item.sizeBytes}`;
    for (const sibling of opts.store.itemsForPath(item.path, item.instanceId)) {
      if (sibling.id === item.id || sibling.sizeBytes !== item.sizeBytes) continue;
      const report = opts.store.getInspection(sibling.id);
      if (report?.sourceSig !== sourceSig) continue;
      const current = readFileRevision(item.path);
      if (!isTrustedRevision(current) || revisionsMatch(report.inspectedRevision, current)) return report;
    }
    return undefined;
  }

  function applyReportToPathSiblings(item: LibraryItem, report: InspectionReport): void {
    for (const sibling of opts.store.itemsForPath(item.path, item.instanceId)) {
      if (sibling.id === item.id || sibling.sizeBytes !== item.sizeBytes) continue;
      applyReport(sibling, report);
    }
  }

  async function inspectItem(item: LibraryItem): Promise<ReinspectionResult> {
    if (!item.path) return { ok: false, warning: "This title has no file path to inspect." };
    // A sibling's cached report cannot tell us whether a file error has cleared.
    const copied = siblingInspection(item);
    if (copied && !opts.store.fileErrorReason(item.path)) {
      applyReport(item, copied);
      return { ok: true, report: copied };
    }
    let access: "ok" | "missing" | "denied";
    try {
      access = opts.readable
        ? (await opts.readable(item.path) ? "ok" : "denied")
        : await pathAccess(item.path);
      if (access === "missing" && item.sizeBytes > 0 && isMediaFilePath(item.path)) {
        // An import may briefly disappear during the final rename.
        await new Promise<void>((resolve) => setImmediate(resolve));
        access = await pathAccess(item.path);
      }
    } catch (error) {
      const warning = error instanceof Error ? error.message : "The file path could not be checked.";
      if (opts.store.fileStillCurrent(item) && !isIsoPath(item.path)) opts.store.setFileError(item.path, item.id, warning);
      return { ok: false, warning };
    }
    if (!opts.store.fileStillCurrent(item)) return { ok: false, warning: "The library file changed during inspection." };
    if (access === "missing") {
      if (item.sizeBytes > 0 && isMediaFilePath(item.path)) {
        const warning = "The library lists this file, but Polisharr cannot find it. Check the volume mount or refresh the library.";
        opts.store.setFileError(item.path, item.id, warning);
        return { ok: false, warning };
      }
      return { ok: false, warning: "This title has no file yet." };
    }
    if (access === "denied") {
      const warning = "This path is not readable inside the container. Check the volume mount.";
      opts.store.setFileError(item.path, item.id, warning);
      return { ok: false, warning };
    }
    try {
      const inspectedRevision = readVerifiedFileRevision(item.path);
      const probed = isIsoPath(item.path) ? null : (
        opts.probe
          ? await opts.probe(item.path, item.sizeBytes)
          : await defaultProbe(opts.ffprobe, item.path)
      );
      const report = probed
        ? parseFfprobe(item.path, item.sizeBytes, probed)
        : parseFfmpegListing(
            item.path,
            item.sizeBytes,
            opts.listIso
              ? await opts.listIso(item.path, item.sizeBytes)
              : await defaultIsoListing(opts.ffmpeg, item.path),
          );
      const reason = probed ? await truncatedCopyReason(opts, item.path, item.sizeBytes, probed) : null;
      if (!opts.store.fileStillCurrent(item)) return { ok: false, warning: "The library file changed during inspection." };
      if (isTrustedRevision(inspectedRevision) && !revisionsMatchContent(inspectedRevision, readFileRevision(item.path), item.path)) {
        return { ok: false, warning: "The library file changed during inspection." };
      }
      report.inspectedRevision = inspectedRevision;
      applyReport(item, report);
      applyReportToPathSiblings(item, report);
      if (reason) {
        opts.store.setFileError(item.path, item.id, reason);
        opts.store.saveSuggestion(item.id, null);
        for (const sibling of opts.store.itemsForPath(item.path, item.instanceId)) {
          if (sibling.id !== item.id) opts.store.saveSuggestion(sibling.id, null);
        }
      }
      return { ok: true, report };
    } catch (error) {
      if (!opts.store.fileStillCurrent(item)) return { ok: false, warning: "The library file changed during inspection." };
      if (isIsoPath(item.path)) {
        const report = unlistedIsoReport(item.path, item.sizeBytes);
        applyReport(item, report);
        applyReportToPathSiblings(item, report);
        return { ok: true, report };
      }
      const warning = error instanceof Error ? error.message : "ffprobe failed.";
      opts.store.setFileError(item.path, item.id, warning);
      return { ok: false, warning };
    }
  }

  async function reinspectChangedItem(itemId: string, oldPath: string): Promise<ReinspectionResult> {
    const item = opts.store.getItem(itemId);
    if (!item) return { ok: false, warning: "The promoted title is no longer in the library." };
    opts.store.deleteInspection(itemId);
    opts.store.saveSuggestion(itemId, null);
    opts.store.clearFileError(oldPath);
    opts.store.clearFileError(item.path);
    priority.add(itemId);
    try {
      await inspectPending();
    } catch (error) {
      const warning = error instanceof Error ? error.message : "The promoted file could not be inspected.";
      opts.store.setFileError(item.path, item.id, warning);
      return { ok: false, warning };
    }
    const report = opts.store.getInspection(itemId);
    if (report?.sourceSig === `${item.path}|${item.sizeBytes}`) return { ok: true, report };
    return { ok: false, warning: opts.store.fileErrorReason(item.path) ?? "The promoted file could not be inspected." };
  }

  function inspectStillOpen(item: LibraryItem): boolean {
    if (!item.path) return false;
    if (isIsoPath(item.path) && isoInspectionLooksStale(opts.store.getInspection(item.id), item.path)) return true;
    if (opts.store.getInspectionSig(item.id) === `${item.path}|${item.sizeBytes}`) return false;
    return opts.store.fileErrorReason(item.path) === null;
  }

  function leftoverCount(): number {
    return opts.store.countInspectLeftovers();
  }

  function publishInspect(walking: boolean, pending: number, { total, failed }: { total: number; failed: number }): void {
    opts.store.setInspectState({
      walking,
      pending,
      inspected: Math.max(0, total - pending - failed),
      failed,
    });
  }

  async function inspectOne(itemId: string): Promise<ReinspectionResult> {
    const item = opts.store.getItem(itemId);
    if (!item) return { ok: false, warning: "The title is no longer in the library." };
    return inspectItem(item);
  }

  return { inspectPending, inspectOne, reinspectChangedItem, leftoverCount };
}

async function pathAccess(path: string): Promise<"ok" | "missing" | "denied"> {
  try {
    const info = await stat(path);
    if (info.isDirectory()) return "missing";
    await access(path);
    return "ok";
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") return "missing";
    return "denied";
  }
}

async function truncatedCopyReason(
  opts: InspectionRunnerOptions,
  path: string,
  sizeBytes: number,
  probe: Record<string, unknown>,
): Promise<string | null> {
  if (!shouldConfirmMediaEnd(probe, sizeBytes)) return null;
  const playableSec = opts.probeEnd
    ? await opts.probeEnd(path)
    : await defaultPlayableEnd(opts.ffprobe, path);
  if (playableSec == null) return null;
  return truncatedSourceReason(referenceDurationSec(probe), playableSec);
}

async function defaultPlayableEnd(ffprobe: string, path: string): Promise<number | null> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  try {
    const { stdout } = await run(ffprobe, [
      "-v", "error",
      "-read_intervals", "999999%+#1",
      "-select_streams", "v:0",
      "-show_entries", "packet=pts_time",
      "-of", "csv=p=0",
      path,
    ], { timeout: 20_000, maxBuffer: 64 * 1024, env: toolLocaleEnv() });
    const line = String(stdout).trim().split("\n").filter(Boolean).at(-1) ?? "";
    const pts = Number(line.split(",")[0]);
    return Number.isFinite(pts) && pts > 0 ? pts : null;
  } catch {
    // A seek that times out is not proof the file is whole. The encode still refuses a short source.
    return null;
  }
}

async function defaultProbe(ffprobe: string, path: string): Promise<Record<string, unknown>> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const args = ["-v", "quiet", "-print_format", "json", "-show_error", "-show_format", "-show_streams", path];
  try {
    const { stdout } = await run(ffprobe, args, {
      maxBuffer: 1024 * 512,
      env: toolLocaleEnv(),
    });
    return JSON.parse(stdout) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error("Polisharr could not find ffprobe.");
    }
    const reason = probeFailure(error);
    if (reason) throw new Error(`ffprobe reported “${reason}”`);
    throw error;
  }
}

// ffprobe writes its structured error to stdout even when it exits with a failure.
function probeFailure(error: unknown): string | null {
  if (!(error instanceof Error) || !("stdout" in error) || typeof error.stdout !== "string") return null;
  try {
    const report: unknown = JSON.parse(error.stdout);
    if (!report || typeof report !== "object" || !("error" in report)) return null;
    const detail = report.error;
    if (!detail || typeof detail !== "object" || !("string" in detail)) return null;
    return typeof detail.string === "string" ? detail.string.trim() : null;
  } catch {
    // An incomplete JSON response leaves the original process failure as the only evidence.
    return null;
  }
}

async function defaultIsoListing(ffmpeg: string, path: string): Promise<string> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  let usable = "";
  for (const input of isoInputAttempts(path)) {
    const args = ["-hide_banner", "-threads", "1", "-analyzeduration", "20M", "-probesize", "20M", ...input];
    try {
      const { stdout, stderr } = await run(ffmpeg, args, { timeout: 12_000, maxBuffer: 1024 * 512, env: toolLocaleEnv() });
      const text = `${stderr}\n${stdout}`;
      if (isoListingLooksUsable(text)) {
        usable = text;
        break;
      }
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string };
      const text = `${err.stderr ?? ""}\n${err.stdout ?? ""}`;
      if (isoListingLooksUsable(text)) {
        usable = text;
        break;
      }
    }
  }
  if (usable) return usable;
  throw new Error("ffmpeg could not list streams on this disc image.");
}
