import {
  applyLanguageToReport,
  detectLanguageClip,
  languageSampleStarts,
  LID_CLIP_SEC,
  untaggedAudioTrack,
  type LanguageDetectFail,
} from "./language-id.ts";
import {
  applySubtitleLanguageToReport,
  detectSubtitleLanguageSample,
  SUB_SAMPLE_SEC,
  untaggedPgsSubtitle,
  untaggedTextSubtitle,
} from "./subtitle-language-id.ts";
import type { InspectionReport, SuggestionAction } from "./types.ts";

const FILE_CHANGING_ACTIONS = new Set<SuggestionAction>(["transcode", "remux", "tracks", "add_stereo"]);

export type AutoLanguageIdTools = {
  whisperAvailable: boolean;
  pgsOcrAvailable: boolean;
  input: string[];
  extractAudio: (args: string[]) => Promise<void>;
  runLid: (clipPath: string) => Promise<string>;
  extractSubtitle: (args: string[]) => Promise<string>;
  extractSup: (args: string[]) => Promise<void>;
  ocrPgs: (supPath: string) => Promise<string>;
};

export function reportNeedsAutoLanguageId(
  report: InspectionReport,
  tools: Pick<AutoLanguageIdTools, "whisperAvailable" | "pgsOcrAvailable">,
): boolean {
  if (tools.whisperAvailable && report.audio.some((track) => untaggedAudioTrack(report, track.index))) return true;
  if (report.subtitles.some((track) => untaggedTextSubtitle(report, track.index))) return true;
  if (tools.pgsOcrAvailable && report.subtitles.some((track) => untaggedPgsSubtitle(report, track.index))) return true;
  return false;
}

export function suggestionRewritesFile(actions: readonly SuggestionAction[]): boolean {
  return actions.some((action) => FILE_CHANGING_ACTIONS.has(action));
}

export function languageIdAttemptKey(tools: { whisperAvailable: boolean; pgsOcrAvailable: boolean }): string {
  return `whisper:${tools.whisperAvailable ? "on" : "off"},pgs:${tools.pgsOcrAvailable ? "on" : "off"}`;
}

export function autoLanguageIdEligible(input: {
  enabled: boolean;
  enabledSince: number;
  fileChangedAt: number;
  hasSuggestedWork: boolean;
  report: InspectionReport;
  whisperAvailable: boolean;
  pgsOcrAvailable: boolean;
}): boolean {
  if (!input.enabled) return false;
  const fresh = input.enabledSince > 0 && input.fileChangedAt >= input.enabledSince;
  if (!fresh && !input.hasSuggestedWork) return false;
  if (input.report.autoLanguageIdKey === languageIdAttemptKey(input)) return false;
  return reportNeedsAutoLanguageId(input.report, input);
}

export async function identifyUnknownLanguages(
  report: InspectionReport,
  tools: AutoLanguageIdTools,
): Promise<InspectionReport> {
  let current = report;
  if (tools.whisperAvailable) {
    for (const track of report.audio) {
      if (!untaggedAudioTrack(current, track.index)) continue;
      const before = current;
      current = await walkSamples(before, languageSampleStarts(before.durationSec, LID_CLIP_SEC), async (startSec) => {
        const result = await detectLanguageClip({
          report: before,
          trackIndex: track.index,
          startSec,
          input: tools.input,
          whisperAvailable: true,
          extract: tools.extractAudio,
          runLid: tools.runLid,
        });
        if (!result.ok) return result;
        return identifiedReport(applyLanguageToReport(before, track.index, result.language));
      });
    }
  }
  for (const track of report.subtitles) {
    const text = untaggedTextSubtitle(current, track.index);
    const pgs = untaggedPgsSubtitle(current, track.index);
    if (!text && !(pgs && tools.pgsOcrAvailable)) continue;
    const before = current;
    current = await walkSamples(before, languageSampleStarts(before.durationSec, SUB_SAMPLE_SEC), async (startSec) => {
      const result = await detectSubtitleLanguageSample({
        report: before,
        trackIndex: track.index,
        startSec,
        input: tools.input,
        extract: tools.extractSubtitle,
        extractSup: tools.extractSup,
        ocrPgs: tools.ocrPgs,
        pgsOcrAvailable: tools.pgsOcrAvailable,
      });
      if (!result.ok) return result;
      return identifiedReport(applySubtitleLanguageToReport(before, track.index, result.language));
    });
  }
  return current;
}

async function walkSamples(
  report: InspectionReport,
  starts: number[],
  sample: (startSec: number) => Promise<InspectionReport | LanguageDetectFail>,
): Promise<InspectionReport> {
  for (const startSec of starts) {
    const result = await sample(startSec);
    if (!("ok" in result)) return result;
    if (result.status === 501) return report;
  }
  return report;
}

function identifiedReport(next: InspectionReport | { error: string }): InspectionReport | LanguageDetectFail {
  if ("error" in next) return { ok: false, reason: next.error, status: 400 };
  return next;
}
