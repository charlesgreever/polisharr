import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readFileRevision, readVerifiedFileRevision } from "./file-revision.ts";
import { bindPlanInput, planInputMatches } from "./plan-input.ts";
import type { ExecutablePlan, InspectionReport, LibraryItem } from "./types.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "opt-plan-input-"));
  dirs.push(dir);
  const path = join(dir, "Parks - S01E05.mkv");
  writeFileSync(path, Buffer.from("0123456789abcdef"));
  const sizeBytes = 16;
  const item: LibraryItem = {
    id: "sonarr:episode:1",
    instanceId: "sonarr",
    instanceName: "Sonarr",
    arrId: 1,
    arrSeriesId: 10,
    arrEpisodeFileId: 100,
    type: "episode",
    title: "Parks and Recreation",
    showTitle: "Parks and Recreation",
    season: 1,
    episode: 5,
    episodeTitle: "The Banquet",
    path,
    sizeBytes,
    quality: "Bluray-1080p",
    resolution: "1080p",
    profile: "HD",
    tags: [],
    posterRemoteUrl: null,
    hasPoster: false,
    sizeExempt: false,
  };
  const report: InspectionReport = {
    sourceSig: `${path}|${sizeBytes}`,
    sourceMethod: "ffprobe",
    listingState: "complete",
    durationSec: 1320,
    isoPlaylist: null,
    sizeBytes,
    sizePerHourGb: 2,
    videoCodec: "hevc",
    width: 1920,
    height: 1080,
    bitDepth: 8,
    hdr: "none",
    audio: [{ index: 1, codec: "dts", channels: 6, language: "eng", title: "", untagged: false, bitrateBps: 1_500_000, default: true, commentary: false }],
    subtitles: [{ index: 2, codec: "subrip", language: "eng", title: "", untagged: false, default: false, forced: false, sdh: false }],
    hasChapters: true,
    hasAttachments: false,
  };
  const plan: ExecutablePlan = {
    origin: "custom",
    video: { kind: "copy" },
    audio: [{ op: "keep", index: 1 }, { op: "add_downmix", index: 1, channels: 2 }],
    subtitles: [{ op: "keep", index: 2 }],
    container: "mkv",
    writeMode: "sidecar",
    warning: null,
    reasons: ["Add stereo"],
    estimatedOutputBytes: null,
    category: "tv1080p",
  };
  return { dir, path, item, report, plan };
}

describe("planInputMatches", () => {
  it("accepts a legacy inspection without inspectedRevision when the approved file and tracks still match", () => {
    const { path, item, report, plan } = fixture();
    const legacyReport: InspectionReport = { ...report, inspectedRevision: null };
    const bound = bindPlanInput(plan, item, legacyReport);
    expect(planInputMatches(bound, item, legacyReport)).toBe(true);

    // Same-size byte modification after approval must still fail closed.
    writeFileSync(path, Buffer.from("fedcba9876543210"));
    expect(planInputMatches(bound, item, legacyReport)).toBe(false);
  });

  it("accepts a pre-contentHash inspection when only mtime drifted on the same inode, and rejects a new inode", () => {
    const { path, item, report, plan } = fixture();
    const preHashRevision = readFileRevision(path);
    expect(preHashRevision.contentHash).toBeUndefined();
    const preHashReport: InspectionReport = { ...report, inspectedRevision: preHashRevision };

    utimesSync(path, new Date(Date.now() - 30_000), new Date(Date.now() - 30_000));
    const bound = bindPlanInput(plan, item, preHashReport);
    expect(planInputMatches(bound, item, preHashReport)).toBe(true);

    // Different inode (fileId) without contentHash must fail closed.
    const differentInodeReport: InspectionReport = {
      ...report,
      inspectedRevision: { ...preHashRevision, fileId: "999:999" },
    };
    expect(planInputMatches(bound, item, differentInodeReport)).toBe(false);
  });

  it("fails closed when inspectedRevision was recorded as unreadable", () => {
    const { path, item, report, plan } = fixture();
    const unreadableReport: InspectionReport = {
      ...report,
      inspectedRevision: { canonicalPath: path, sizeBytes: null, mtimeMs: null, fileId: null },
    };
    const bound = bindPlanInput(plan, item, unreadableReport);
    expect(planInputMatches(bound, item, unreadableReport)).toBe(false);
  });

  it("validates modern contentHash inspections on mtime drift and rejects byte changes", () => {
    const { path, item, report, plan } = fixture();
    const modernReport: InspectionReport = { ...report, inspectedRevision: readVerifiedFileRevision(path) };
    const bound = bindPlanInput(plan, item, modernReport);

    utimesSync(path, new Date(Date.now() - 15_000), new Date(Date.now() - 15_000));
    expect(planInputMatches(bound, item, modernReport)).toBe(true);

    writeFileSync(path, Buffer.from("XXXXXXXXXXXXXXXX"));
    expect(planInputMatches(bound, item, modernReport)).toBe(false);
  });
});
