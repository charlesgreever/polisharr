import { copyFileSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseFileRevision,
  readFileRevision,
  readVerifiedFileRevision,
  revisionsMatch,
  revisionsMatchContent,
} from "./file-revision.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "polisharr-rev-"));
  dirs.push(dir);
  return dir;
}

describe("content-verified file revisions", () => {
  it("matches unchanged bytes after mtime drift or inode replacement (Mover / SMB cache eviction)", () => {
    const dir = makeDir();
    const media = join(dir, "SpongeBob.S01E01.mkv");
    const payload = Buffer.alloc(300_000, 0x41);
    payload.write("HEADER", 0);
    payload.write("MIDDLE", 150_000);
    payload.write("TRAILER", 299_990);
    writeFileSync(media, payload);

    const before = readVerifiedFileRevision(media);
    expect(before.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(parseFileRevision(JSON.stringify(before))).toEqual(before);

    // Simulate timestamp update without modifying bytes (Sonarr air-date / NAS flush).
    utimesSync(media, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    const afterMtime = readFileRevision(media);
    expect(revisionsMatch(before, afterMtime)).toBe(false);
    expect(revisionsMatchContent(before, afterMtime, media)).toBe(true);

    // Simulate Mover/rebalance creating a new inode with identical bytes at the same path.
    const moved = join(dir, "SpongeBob.S01E01.mkv.moved");
    copyFileSync(media, moved);
    renameSync(moved, media);
    utimesSync(media, new Date(1_700_000_100_000), new Date(1_700_000_100_000));
    const afterInode = readFileRevision(media);
    expect(revisionsMatch(before, afterInode)).toBe(false);
    expect(revisionsMatchContent(before, afterInode, media)).toBe(true);
  });

  it("fails closed when bytes change even if file size stays identical", () => {
    const dir = makeDir();
    const media = join(dir, "SpongeBob.S01E01.mkv");
    const payload = Buffer.alloc(300_000, 0x41);
    writeFileSync(media, payload);
    const before = readVerifiedFileRevision(media);

    // Same size, altered bytes in middle slice.
    payload.write("UPGRADED", 150_000);
    writeFileSync(media, payload);
    utimesSync(media, new Date(1_700_000_200_000), new Date(1_700_000_200_000));
    const after = readFileRevision(media);
    expect(revisionsMatchContent(before, after, media)).toBe(false);
  });
});
