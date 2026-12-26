import { filePathsEqual, isTrustedRevision, readFileRevision, readVerifiedFileRevision, revisionsMatchContent } from "./file-revision.ts";
import type { ExecutablePlan, InspectionReport, LibraryItem } from "./types.ts";

export const PLAN_INPUT_CHANGED = "The library file or its tracks changed. Inspect the title and approve a new plan.";

function trackSelectionSource(report: InspectionReport | undefined): string | null {
  if (!report) return null;
  return JSON.stringify([
    report.audio.map((t) => [t.index, t.language, t.codec, t.title, t.channels, t.commentary]),
    report.subtitles.map((t) => [t.index, t.language, t.codec, t.title, t.forced, t.sdh]),
  ]);
}

export function bindPlanInput(plan: ExecutablePlan, item: LibraryItem, report?: InspectionReport): ExecutablePlan {
  return {
    ...plan,
    approvedInput: {
      revision: readVerifiedFileRevision(item.path),
      listedBytes: item.sizeBytes,
      tracks: trackSelectionSource(report),
    },
  };
}

export function planInputMatches(plan: ExecutablePlan, item: LibraryItem, report?: InspectionReport): boolean {
  const input = plan.approvedInput;
  const selectsTracks = plan.audio.length > 0 || plan.subtitles.length > 0;
  if (!input) return !selectsTracks;
  if (!filePathsEqual(input.revision.canonicalPath, item.path) || input.listedBytes !== item.sizeBytes) return false;
  const current = readFileRevision(item.path);
  if (isTrustedRevision(input.revision) && !revisionsMatchContent(input.revision, current, item.path)) return false;
  if (!selectsTracks) return true;
  if (!report || !isTrustedRevision(input.revision) || input.revision.sizeBytes !== item.sizeBytes) return false;
  if (report.sizeBytes !== item.sizeBytes || report.sourceSig !== `${item.path}|${item.sizeBytes}`) return false;
  if (input.tracks === null || input.tracks !== trackSelectionSource(report)) return false;
  // Legacy inspections saved before inspectedRevision existed still match path, size, tracks, and approved contentHash.
  if (report.inspectedRevision == null) return true;
  if (revisionsMatchContent(report.inspectedRevision, current, item.path)) return true;
  // Legacy inspections saved before contentHash existed still tolerate same-inode mtime drift.
  return (
    !report.inspectedRevision.contentHash &&
    isTrustedRevision(report.inspectedRevision) &&
    filePathsEqual(report.inspectedRevision.canonicalPath, current.canonicalPath) &&
    report.inspectedRevision.sizeBytes === current.sizeBytes &&
    Boolean(report.inspectedRevision.fileId && current.fileId && report.inspectedRevision.fileId === current.fileId)
  );
}
