import { copyFile, link, lstat, open, rename, stat, unlink } from "node:fs/promises";
import { constants, createReadStream } from "node:fs";
import { dirname } from "node:path";
import { filePathsEqual, readFileRevision, revisionFromStat, revisionsMatch } from "./file-revision.ts";
import type { PlaybackFileRevision } from "./types.ts";

export type PlaceMethod = "link" | "rename" | "clone" | "copy";

export type PlaceResult = {
  method: PlaceMethod;
};

export type PlaceDeps = {
  recordCopy?: (revision: PlaybackFileRevision) => void;
  volumeId?: (path: string) => Promise<number | null>;
  rename?: (source: string, dest: string) => Promise<void>;
  clone?: (source: string, dest: string) => Promise<void>;
  copy?: (source: string, dest: string) => Promise<void>;
};

export const KEEP_RENAME_NOTE = "Keep can rename on this volume.";
export const KEEP_COPY_NOTE = "Keep will copy. Put the review folder on the same share as the library.";

export function placeMethodSentence(method: PlaceMethod): string {
  if (method === "link") return "Polisharr linked the finished file in the library.";
  if (method === "rename") return "Renamed on the same volume.";
  if (method === "clone") return "Cloned on the volume.";
  return "Copied.";
}

export async function volumeId(path: string): Promise<number | null> {
  try {
    return (await stat(path)).dev;
  } catch {
    try {
      return (await stat(dirname(path))).dev;
    } catch {
      return null;
    }
  }
}

export async function sameVolume(left: string, right: string, id: (path: string) => Promise<number | null> = volumeId): Promise<boolean> {
  const a = await id(left);
  const b = await id(right);
  return a != null && b != null && a === b;
}

export async function describePlacement(
  reviewPath: string,
  libraryRoots: string[],
  id: (path: string) => Promise<number | null> = volumeId,
): Promise<{ sameVolume: boolean; note: string }> {
  if (!reviewPath.trim() || libraryRoots.length === 0) {
    return { sameVolume: false, note: KEEP_COPY_NOTE };
  }
  const review = await id(reviewPath);
  if (review == null) return { sameVolume: false, note: KEEP_COPY_NOTE };
  for (const root of libraryRoots) {
    const device = await id(root);
    if (device == null || device !== review) return { sameVolume: false, note: KEEP_COPY_NOTE };
  }
  return { sameVolume: true, note: KEEP_RENAME_NOTE };
}

// An extension change can put the result next to another edition. Each fallback must create a new file.
export async function placeNewFile(
  source: string,
  dest: string,
  recordCopy?: (revision: PlaybackFileRevision) => void,
): Promise<PlaceMethod> {
  const expected = readFileRevision(source);
  const conflict = "A file already exists at the new library path. Both files are unchanged.";
  try {
    await link(source, dest);
  } catch (error) {
    if (errorCode(error) === "EEXIST") throw new Error(conflict);
    try {
      // A silent byte-copy fallback would bypass the recovery record for an unfinished copy.
      await copyFile(source, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
    } catch (cloneError) {
      if (errorCode(cloneError) === "EEXIST") throw new Error(conflict);
      if (isNoSpace(cloneError)) throw cloneError;
      await copyNewFile(source, dest, recordCopy, expected);
      return "copy";
    }
    const cloned = readFileRevision(dest);
    verifyCopy(source, expected, cloned);
    recordCopy?.(cloned);
    return "clone";
  }
  if (!revisionsMatch({ ...expected, canonicalPath: dest }, readFileRevision(dest))) {
    throw new Error("The finished file changed while Keep linked it to the library.");
  }
  return "link";
}

function verifyCopy(source: string, expected: PlaybackFileRevision, completed: PlaybackFileRevision): void {
  if (completed.sizeBytes !== expected.sizeBytes || !revisionsMatch(expected, readFileRevision(source))) {
    throw new Error("The finished copy changed during Keep. The original file is unchanged.");
  }
}

// Record the open file identity before streaming. A full-sized file alone cannot prove a copy finished.
export async function copyNewFile(
  source: string,
  dest: string,
  recordCopy?: (revision: PlaybackFileRevision) => void,
  expected = readFileRevision(source),
): Promise<void> {
  const target = await open(dest, "wx");
  let reserved: PlaybackFileRevision | undefined;
  try {
    reserved = revisionFromStat(dest, await target.stat());
    recordCopy?.(reserved);
    await target.writeFile(createReadStream(source));
    await target.sync();
    const completed = revisionFromStat(dest, await target.stat());
    verifyCopy(source, expected, completed);
    if (!revisionsMatch(completed, readFileRevision(dest))) throw new Error("The new library file changed during Keep.");
    recordCopy?.(completed);
  } catch (error) {
    if (reserved) await removeUnfinishedCopy(dest, reserved);
    throw error;
  } finally {
    await target.close();
  }
}

export async function removeUnfinishedCopy(dest: string, reserved: PlaybackFileRevision): Promise<void> {
  if (reserved.sizeBytes !== 0 || !reserved.fileId || !reserved.birthtimeMs || !filePathsEqual(dest, reserved.canonicalPath)) return;
  const info = await lstat(dest).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (!info?.isFile() || info.birthtimeMs !== reserved.birthtimeMs) return;
  if (revisionFromStat(dest, info).fileId === reserved.fileId) await unlink(dest);
}

export async function placeFile(source: string, dest: string, deps: PlaceDeps = {}): Promise<PlaceResult> {
  if (source === dest) return { method: "rename" };
  const id = deps.volumeId ?? volumeId;
  const move = deps.rename ?? rename;
  const clone = deps.clone ?? cloneFile;
  const copy = deps.copy ?? copyBytes;
  if (await sameVolume(source, dest, id)) {
    try {
      await move(source, dest);
      return { method: "rename" };
    } catch (error) {
      if (!isExdev(error)) throw error;
    }
  }
  if (deps.recordCopy) return { method: await placeNewFile(source, dest, deps.recordCopy) };
  try {
    await clone(source, dest);
    return { method: "clone" };
  } catch (error) {
    await unlink(dest).catch(() => undefined);
    if (isNoSpace(error)) throw error;
  }
  await copy(source, dest);
  return { method: "copy" };
}

async function cloneFile(source: string, dest: string): Promise<void> {
  await copyFile(source, dest, constants.COPYFILE_FICLONE_FORCE);
}

async function copyBytes(source: string, dest: string): Promise<void> {
  await copyFile(source, dest);
}

function isExdev(error: unknown): boolean {
  return errorCode(error) === "EXDEV";
}

function isNoSpace(error: unknown): boolean {
  return errorCode(error) === "ENOSPC";
}

function errorCode(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}
