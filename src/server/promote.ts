import { access, rename, unlink } from "node:fs/promises";
import { extname } from "node:path";
import { notifyPlayers } from "./notify.ts";
import { placeFile, placeNewFile, type PlaceMethod } from "./fs-copy.ts";
import { deleteMediaFile, removeAppleDouble } from "./optimize.ts";
import { readFileRevision, readVerifiedFileRevision, revisionsMatchContent } from "./file-revision.ts";
import { SOURCE_CHANGED } from "./review-recovery.ts";
import { CHANGED_COPY } from "./review-files.ts";
import type { ArrKind, ExecutablePlan, LibraryItem, PlaybackFileRevision, PlayerKind } from "./types.ts";

export type PromoteInput = {
  item: LibraryItem;
  outputPath: string;
  sourceSize: number;
  outputSize: number;
  recordCopy?: (revision: PlaybackFileRevision) => void;
  plan?: ExecutablePlan;
  decrypt: (packed: string) => string;
  fetch: typeof fetch;
  instance?: { kind: ArrKind | PlayerKind | string; url: string; secret: string | null } | null;
  players: Array<{ kind: "plex" | "jellyfin"; url: string; token: string }>;
};

export type PromoteResult = {
  replaced: boolean;
  destPath: string;
  savedBytes: number;
  warning: string | null;
  error: string | null;
  placeMethod?: PlaceMethod | null;
};

export function stagedNewPath(destPath: string): string {
  return `${destPath}.opt-new`;
}

export function stagedBackupPath(destPath: string): string {
  return `${destPath}.opt-old`;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function recoverStagedReplace(destPath: string, source?: PlaybackFileRevision | null): Promise<void> {
  const backup = stagedBackupPath(destPath);
  if (await pathExists(backup)) {
    const original = readFileRevision(backup);
    if (source && !revisionsMatchContent({ ...source, canonicalPath: backup }, original, backup)) throw new Error(SOURCE_CHANGED);
    // An import can take the library path while Polisharr is offline or during recovery.
    await placeNewFile(backup, destPath);
    if (revisionsMatchContent(original, readFileRevision(backup), backup)) await unlink(backup);
  }
  await unlink(stagedNewPath(destPath)).catch(() => undefined);
}

export async function clearStagedBackup(destPath: string, source?: PlaybackFileRevision | null): Promise<void> {
  if (!(await pathExists(destPath))) return;
  const backup = stagedBackupPath(destPath);
  if (source && !revisionsMatchContent({ ...source, canonicalPath: backup }, readFileRevision(backup), backup)) return;
  await unlink(backup).catch(() => undefined);
}

async function cleanupPlacedFile(path: string, expected: PlaybackFileRevision): Promise<string | null> {
  const current = readFileRevision(path);
  if (!revisionsMatchContent(expected, current, path)) {
    return "Keep left a changed file in place at " + path + ".";
  }
  try {
    await deleteMediaFile(path);
    return null;
  } catch {
    return "Keep saved the new file but could not remove " + path + ".";
  }
}

export async function replaceLibraryFile(
  outputPath: string,
  destPath: string,
  originalPath = destPath,
  recordCopy?: PromoteInput["recordCopy"],
): Promise<{ method: PlaceMethod; warning: string | null }> {
  const source = readVerifiedFileRevision(originalPath);
  const output = readVerifiedFileRevision(outputPath);
  const backup = stagedBackupPath(destPath);
  if (await pathExists(backup)) {
    throw new Error("A previous Keep is still being recovered for this library file.");
  }
  if (!revisionsMatchContent(source, readFileRevision(originalPath), originalPath)) throw new Error(SOURCE_CHANGED);
  if (!revisionsMatchContent(output, readFileRevision(outputPath), outputPath)) throw new Error(CHANGED_COPY);
  if (originalPath !== destPath) {
    const method = await placeNewFile(outputPath, destPath, recordCopy);
    const originalWarning = await cleanupPlacedFile(originalPath, source);
    const reviewWarning = await cleanupPlacedFile(outputPath, output);
    return { method, warning: [originalWarning, reviewWarning].filter(Boolean).join(" ") || null };
  }
  // A series refresh may import a staged sibling, so place the finished copy directly at its final path.
  await rename(destPath, backup);
  let method: PlaceMethod = "copy";
  try {
    method = (await placeFile(outputPath, destPath, { recordCopy })).method;
  } catch (error) {
    try {
      await recoverStagedReplace(destPath, source);
    } catch {
      throw new Error(`Polisharr could not restore the original. Check ${backup} and ${destPath} before trying Keep again.`);
    }
    throw error;
  }
  const backupWarning = await cleanupPlacedFile(backup, { ...source, canonicalPath: backup });
  await unlink(stagedNewPath(destPath)).catch(() => undefined);
  if (method === "rename") await removeAppleDouble(outputPath);
  const reviewWarning = method === "rename" ? null : await cleanupPlacedFile(outputPath, output);
  return { method, warning: [backupWarning, reviewWarning].filter(Boolean).join(" ") || null };
}

export function promotedPath(sourcePath: string, plan?: ExecutablePlan): string {
  if (!plan || plan.container !== "mkv") return sourcePath;
  if (extname(sourcePath).toLowerCase() === ".mkv") return sourcePath;
  return sourcePath.replace(/\.[^.]+$/, ".mkv");
}

export async function promote(input: PromoteInput): Promise<PromoteResult> {
  const destPath = promotedPath(input.item.path, input.plan);
  let placement;
  try {
    placement = await replaceLibraryFile(input.outputPath, destPath, input.item.path, input.recordCopy);
  } catch (error) {
    return {
      replaced: false,
      destPath,
      savedBytes: 0,
      warning: null,
      error: error instanceof Error ? error.message : "Keep could not replace the library file.",
      placeMethod: null,
    };
  }
  const playerErrors = await notifyPlayers(input.players, input.fetch);
  const warning = [placement.warning, ...playerErrors].filter(Boolean).join(" ") || null;
  return {
    replaced: true,
    destPath,
    savedBytes: input.sourceSize - input.outputSize,
    warning,
    error: null,
    placeMethod: placement.method,
  };
}
