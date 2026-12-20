import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync, type Stats } from "node:fs";
import type { PlaybackFileRevision } from "./types.ts";

const SAMPLE_SLICE_BYTES = 64 * 1024;

export function canonicalFilePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  const slashes = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  return slashes || "/";
}

export function filePathsEqual(left: string, right: string): boolean {
  const a = canonicalFilePath(left);
  const b = canonicalFilePath(right);
  if (!a || !b) return false;
  if (process.platform === "win32" || process.platform === "darwin") return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

export function revisionFromStat(path: string, info: Stats, contentHash?: string | null): PlaybackFileRevision {
  return {
    canonicalPath: canonicalFilePath(path),
    sizeBytes: info.size,
    mtimeMs: info.mtimeMs,
    birthtimeMs: info.birthtimeMs,
    fileId: `${info.dev}:${info.ino}`,
    ...(contentHash ? { contentHash } : {}),
  };
}

export function readContentFingerprint(path: string, knownSize?: number): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const size = knownSize ?? statSync(path).size;
    if (!Number.isSafeInteger(size) || size < 0) return null;
    const hash = createHash("sha256");
    hash.update(String(size));
    hash.update("\0");
    if (size === 0) return hash.digest("hex");
    if (size <= SAMPLE_SLICE_BYTES * 3) {
      const buf = Buffer.allocUnsafe(size);
      const read = readRange(fd, buf, 0, size);
      if (read !== size) return null;
      hash.update(buf);
      return hash.digest("hex");
    }
    const offsets = [0, Math.floor((size - SAMPLE_SLICE_BYTES) / 2), size - SAMPLE_SLICE_BYTES];
    const buf = Buffer.allocUnsafe(SAMPLE_SLICE_BYTES);
    for (const offset of offsets) {
      const read = readRange(fd, buf, offset, SAMPLE_SLICE_BYTES);
      if (read !== SAMPLE_SLICE_BYTES) return null;
      hash.update(buf);
    }
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after read completion or failure.
      }
    }
  }
}

function readRange(fd: number, buf: Buffer, offset: number, length: number): number {
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total;
}

export function readFileRevision(path: string): PlaybackFileRevision {
  const canonicalPath = canonicalFilePath(path);
  try {
    const info = statSync(path);
    if (!info.isFile()) return { canonicalPath, sizeBytes: null, mtimeMs: null, fileId: null };
    return revisionFromStat(path, info);
  } catch {
    return { canonicalPath, sizeBytes: null, mtimeMs: null, fileId: null };
  }
}

export function readVerifiedFileRevision(path: string): PlaybackFileRevision {
  const revision = readFileRevision(path);
  if (!isTrustedRevision(revision) || revision.sizeBytes == null) return revision;
  const contentHash = readContentFingerprint(path, revision.sizeBytes);
  return contentHash ? { ...revision, contentHash } : revision;
}

export function parseFileRevision(value: unknown): PlaybackFileRevision | null {
  if (value == null) return null;
  let raw: unknown = value;
  if (typeof value === "string") {
    try {
      raw = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const canonicalPath = typeof row.canonicalPath === "string" ? row.canonicalPath : "";
  if (!canonicalPath) return null;
  return {
    canonicalPath,
    sizeBytes: typeof row.sizeBytes === "number" && Number.isFinite(row.sizeBytes) ? row.sizeBytes : null,
    mtimeMs: typeof row.mtimeMs === "number" && Number.isFinite(row.mtimeMs) ? row.mtimeMs : null,
    ...(typeof row.birthtimeMs === "number" ? { birthtimeMs: row.birthtimeMs } : {}),
    fileId: typeof row.fileId === "string" && row.fileId ? row.fileId : null,
    ...(typeof row.contentHash === "string" && row.contentHash ? { contentHash: row.contentHash } : {}),
  };
}

export function isTrustedRevision(revision: PlaybackFileRevision | null | undefined): revision is PlaybackFileRevision {
  return Boolean(revision?.canonicalPath) && revision?.sizeBytes != null && revision.mtimeMs != null;
}

export function revisionsMatch(
  left: PlaybackFileRevision | null | undefined,
  right: PlaybackFileRevision | null | undefined,
): boolean {
  if (!isTrustedRevision(left) || !isTrustedRevision(right) || !left || !right) return false;
  if (!filePathsEqual(left.canonicalPath, right.canonicalPath)) return false;
  if (left.sizeBytes !== right.sizeBytes) return false;
  if (left.mtimeMs !== right.mtimeMs) return false;
  if (left.fileId && right.fileId && left.fileId !== right.fileId) return false;
  return true;
}

/**
 * Matches when stat metadata is identical, or when path and size match and a sampled
 * SHA-256 fingerprint proves the bytes are unchanged despite NAS mtime or inode drift.
 */
export function revisionsMatchContent(
  expected: PlaybackFileRevision | null | undefined,
  current: PlaybackFileRevision | null | undefined,
  currentPath?: string,
): boolean {
  if (revisionsMatch(expected, current)) return true;
  if (!isTrustedRevision(expected) || !isTrustedRevision(current) || !expected || !current) return false;
  if (!filePathsEqual(expected.canonicalPath, current.canonicalPath)) return false;
  if (expected.sizeBytes !== current.sizeBytes || current.sizeBytes == null) return false;
  if (!expected.contentHash) return false;
  const currentHash = current.contentHash ?? (currentPath ? readContentFingerprint(currentPath, current.sizeBytes) : null);
  return Boolean(currentHash && currentHash === expected.contentHash);
}
