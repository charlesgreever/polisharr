import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { filePathsEqual, isTrustedRevision, readFileRevision, readVerifiedFileRevision, revisionsMatchContent } from "./file-revision.ts";
import type { PlaybackFileRevision } from "./types.ts";

// Both nodes can derive the assigned filename after a restart without exposing the lease token on disk.
export function remoteOutputPath(reviewDir: string, source: string, leaseToken: string): string {
  const attempt = createHash("sha256").update(leaseToken).digest("hex").slice(0, 32);
  return join(reviewDir, `${basename(source).replace(/\.[^.]+$/, "")}-${attempt}.mkv`);
}

export const CHANGED_COPY = "The finished copy changed before replacement. Discard it or run the job again.";
export const UNSAFE_COPY = "Polisharr could not verify the finished copy in the Review folder. Check the file and folder paths.";

export function reviewFileRevision(
  reviewDir: string,
  sourcePath: string,
  path: string,
): PlaybackFileRevision | null {
  if (!reviewDir || !filePathsEqual(resolve(dirname(path)), resolve(reviewDir))) throw new Error(UNSAFE_COPY);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || !filePathsEqual(dirname(realpathSync(path)), realpathSync(reviewDir))) {
    throw new Error(UNSAFE_COPY);
  }
  const output = readVerifiedFileRevision(path);
  if (!isTrustedRevision(output) || output.fileId === readFileRevision(sourcePath).fileId) throw new Error(UNSAFE_COPY);
  return output;
}

export function verifiedCopy(
  reviewDir: string,
  sourcePath: string,
  path: string,
  size: number | null,
  expected?: PlaybackFileRevision | null,
): PlaybackFileRevision {
  const current = reviewFileRevision(reviewDir, sourcePath, path);
  if (!current || !size || current.sizeBytes !== size || (expected && !revisionsMatchContent(expected, current, path))) {
    throw new Error(CHANGED_COPY);
  }
  return current;
}
