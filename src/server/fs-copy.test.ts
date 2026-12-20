import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  KEEP_COPY_NOTE,
  KEEP_RENAME_NOTE,
  copyNewFile,
  describePlacement,
  placeFile,
  placeMethodSentence,
  sameVolume,
} from "./fs-copy.ts";

it("copies to a new file exclusively and reports its identity before writing and after completion", async () => {
  const root = mkdtempSync(join(tmpdir(), "opt-cross-volume-"));
  const source = join(root, "finished.mkv");
  const dest = join(root, "movie.mkv");
  writeFileSync(source, "FINISHED");
  const sizes: Array<number | null> = [];
  await copyNewFile(source, dest, (revision) => sizes.push(revision.sizeBytes));
  expect(sizes).toEqual([0, 8]);
  expect(readFileSync(dest, "utf8")).toBe("FINISHED");
  writeFileSync(source, "SOMETHING ELSE");
  await expect(copyNewFile(source, dest)).rejects.toMatchObject({ code: "EEXIST" });
  expect(readFileSync(dest, "utf8")).toBe("FINISHED");
});

it("removes the partial destination if the finished copy changes while copying", async () => {
  const dir = mkdtempSync(join(tmpdir(), "opt-copy-change-"));
  const source = join(dir, "result.mkv");
  const dest = join(dir, "movie.mkv");
  writeFileSync(source, "FINISHED");
  await expect(copyNewFile(source, dest, () => writeFileSync(source, "CHANGED"))).rejects.toThrow(/changed/i);
  expect(() => readFileSync(dest)).toThrow(/ENOENT/);
  expect(readFileSync(source, "utf8")).toBe("CHANGED");
});

describe("volume probe", () => {
  it("treats two folders in the same temp tree as one volume", async () => {
    const root = mkdtempSync(join(tmpdir(), "opt-vol-"));
    const review = join(root, "review");
    const movies = join(root, "Movies");
    mkdirSync(review);
    mkdirSync(movies);
    expect(await sameVolume(review, movies)).toBe(true);
    expect(await describePlacement(review, [movies])).toEqual({ sameVolume: true, note: KEEP_RENAME_NOTE });
  });

  it("does not claim rename when a library root is on another device", async () => {
    const ids = new Map<string, number>([
      ["/mnt/nas/review-path", 10],
      ["/mnt/nas/Movies", 10],
      ["/mnt/usb", 99],
    ]);
    const id = async (path: string) => ids.get(path) ?? null;
    expect(await describePlacement("/mnt/nas/review-path", ["/mnt/nas/Movies"], id)).toEqual({
      sameVolume: true,
      note: KEEP_RENAME_NOTE,
    });
    expect(await describePlacement("/mnt/nas/review-path", ["/mnt/nas/Movies", "/mnt/usb"], id)).toEqual({
      sameVolume: false,
      note: KEEP_COPY_NOTE,
    });
    expect(await describePlacement("/mnt/nas/review-path", [], id)).toEqual({
      sameVolume: false,
      note: KEEP_COPY_NOTE,
    });
  });
});

describe("placeFile ladder", () => {
  it("keeps a new library import when a cross-volume Keep finds its destination occupied", async () => {
    const root = mkdtempSync(join(tmpdir(), "opt-import-"));
    const review = join(root, "review.mkv");
    const dest = join(root, "movie.mkv");
    writeFileSync(review, "ENCODE");
    writeFileSync(dest, "UPGRADE");
    await expect(placeFile(review, dest, {
      volumeId: async (path) => path === review ? 1 : 2,
      recordCopy: () => undefined,
    })).rejects.toThrow("already exists");
    expect(readFileSync(dest, "utf8")).toBe("UPGRADE");
    expect(readFileSync(review, "utf8")).toBe("ENCODE");
  });

  it("renames on the same volume instead of copying bytes", async () => {
    const root = mkdtempSync(join(tmpdir(), "opt-place-"));
    const review = join(root, "review");
    const library = join(root, "Movies");
    mkdirSync(review);
    mkdirSync(library);
    const sidecar = join(review, "title.mkv");
    const dest = join(library, "title.mkv");
    writeFileSync(sidecar, "SIDECAR");
    writeFileSync(dest, "ORIGINAL");
    const copy = vi.fn(async () => {
      throw new Error("copy should not run on the same volume");
    });
    const result = await placeFile(sidecar, dest, { copy, clone: copy });
    expect(result.method).toBe("rename");
    expect(readFileSync(dest, "utf8")).toBe("SIDECAR");
    expect(copy).not.toHaveBeenCalled();
  });

  it("falls back to copy when rename is a cross-device move", async () => {
    const root = mkdtempSync(join(tmpdir(), "opt-exdev-"));
    const sidecar = join(root, "sidecar.mkv");
    const dest = join(root, "dest.mkv");
    writeFileSync(sidecar, "SIDECAR");
    const clone = vi.fn(async () => {
      const error = new Error("no clone") as NodeJS.ErrnoException;
      error.code = "ENOTSUP";
      throw error;
    });
    const copy = vi.fn(async (source: string, target: string) => {
      writeFileSync(target, readFileSync(source));
    });
    const result = await placeFile(sidecar, dest, {
      volumeId: async (path) => (path.includes("sidecar") ? 1 : 2),
      rename: async () => {
        const error = new Error("cross device") as NodeJS.ErrnoException;
        error.code = "EXDEV";
        throw error;
      },
      clone,
      copy,
    });
    expect(result.method).toBe("copy");
    expect(copy).toHaveBeenCalledOnce();
    expect(placeMethodSentence("copy")).toBe("Copied.");
    expect(placeMethodSentence("rename")).toBe("Renamed on the same volume.");
    expect(placeMethodSentence("clone")).toBe("Cloned on the volume.");
  });

  it("records clone when the forced reflink succeeds", async () => {
    const clone = vi.fn(async () => undefined);
    const copy = vi.fn(async () => {
      throw new Error("copy should not run after clone");
    });
    const result = await placeFile("/review/a.mkv", "/lib/a.mkv", {
      volumeId: async () => 1,
      rename: async () => {
        const error = new Error("cross device") as NodeJS.ErrnoException;
        error.code = "EXDEV";
        throw error;
      },
      clone,
      copy,
    });
    expect(result.method).toBe("clone");
    expect(clone).toHaveBeenCalledOnce();
    expect(copy).not.toHaveBeenCalled();
  });
});
