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
  return isTrustedRevision(input.revision) && input.revision.sizeBytes === item.sizeBytes &&
    revisionsMatchContent(report?.inspectedRevision, current, item.path) && report?.sizeBytes === item.sizeBytes && report.sourceSig === `${item.path}|${item.sizeBytes}` &&
    input.tracks !== null && input.tracks === trackSelectionSource(report);
}
