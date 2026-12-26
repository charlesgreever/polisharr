import type {
  AudioMix,
  InspectionReport,
  LibraryItem,
  Settings,
  SizeCategory,
  Suggestion,
  SuggestionAction,
  VideoTarget,
} from "./types.ts";
import { isUntaggedLanguage, normalizeLang } from "./inspect.ts";
import {
  audioFillsSizeCap,
  copiedAudioBitrateBps,
  copiedSubtitleBitrateBps,
  exceedsSizeCap,
  raisedTargetBytes,
  remainingSizeAfterTrackPlan,
  typicalAudioBitrateBps,
} from "./size-budget.ts";
import { soleNonPreferredAudio } from "./arr-search.ts";
import { isDolbyVisionProfile5 } from "./inspect.ts";

export type SuggestInput = {
  item: LibraryItem;
  report: InspectionReport;
  settings: Settings;
  sizeExempt: boolean;
  excluded: boolean;
  forceTranscode?: boolean;
  forceStereo?: boolean;
  videoTarget: VideoTarget;
  av1Available: boolean;
  hardwareAvailable?: boolean;
  audioMix?: AudioMix | null;
};

export function sizeCategory(item: LibraryItem, report: InspectionReport): SizeCategory {
  const isTv = item.type === "episode";
  const fourK = is4k(item, report);
  const hdr = report.hdr !== "none" || /hdr|dolby|dv/i.test(`${item.quality} ${item.resolution}`);
  if (isTv) {
    if (!fourK) return "tv1080p";
    return hdr ? "tv4kHdr" : "tv4k";
  }
  if (fourK) return hdr ? "movie4kHdr" : "movie4kSdr";
  return "movie1080p";
}

export function is4k(item: LibraryItem, report: InspectionReport): boolean {
  const label = `${item.quality} ${item.resolution}`.toLowerCase();
  if (/\b(2160p|4k|uhd)\b/.test(label)) return true;
  return report.height >= 2160 || report.width >= 3840;
}

export function buildSuggestion(input: SuggestInput): Suggestion | null {
  if (input.excluded) return null;
  if (input.report.listingState === "iso_unlisted" && !input.settings.suggestionDefaults.convertIsoToMkv) return null;
  const { item, report, settings } = input;
  const category = sizeCategory(item, report);
  const cap = settings.sizeCaps[category];
  const languages = [...new Set([settings.preferredLanguage, ...(settings.additionalLanguages ?? [])].map(normalizeLang))];
  const onlyWrongLanguage = soleNonPreferredAudio(report.audio, languages);
  const { keepAudio, stripAudio, stereoSources, commentaryCount, languageStripCount } = planAudio(input, languages);
  const keepSubs = settings.suggestionDefaults.removeNonPreferredSubtitles
    ? report.subtitles.filter((t) => languages.includes(normalizeLang(t.language)) || (t.untagged && report.subtitles.length === 1))
    : report.subtitles;
  const stripSubs = report.subtitles.filter((t) => !keepSubs.includes(t));
  const extraTracks = stripAudio.length + stripSubs.length > 0;
  const addStereo = stereoSources.length > 0;
  const extraAudioBitrateBps = stereoSources.length * typicalAudioBitrateBps({ codec: "aac", channels: 2 });
  const hours = report.durationSec > 0 ? report.durationSec / 3600 : 0;
  const scoredBytes = hours > 0 && report.sizePerHourGb > 0
    ? Math.round(report.sizePerHourGb * hours * 1024 ** 3)
    : report.sizeBytes;
  const remaining = remainingSizeAfterTrackPlan({
    sizeBytes: scoredBytes,
    durationSec: report.durationSec,
    stripAudio,
    stripSubs,
    extraAudioBitrateBps,
  });
  const remainingGbPerHour = stripAudio.length === 0 && stripSubs.length === 0 && extraAudioBitrateBps === 0
    ? report.sizePerHourGb
    : remaining.remainingSizePerHourGb;
  const overCap = exceedsSizeCap(remainingGbPerHour, cap);
  const keptAudioBps = copiedAudioBitrateBps(keepAudio, report.durationSec)
    + copiedSubtitleBitrateBps(keepSubs, report.durationSec) + extraAudioBitrateBps;
  const capBytes = Math.round(cap * hours * 1024 ** 3);
  const audioBound = audioFillsSizeCap({
    targetBytes: capBytes,
    durationSec: report.durationSec,
    audioBitrateBps: keptAudioBps,
  });
  const codec = report.videoCodec.toLowerCase();
  const alreadyAv1 = codec.includes("av1");
  const belowHevc = !codecIsAtLeastHevc(report.videoCodec);
  const target = input.videoTarget;
  const transcodeForCap = settings.suggestionDefaults.transcodeToSizeCap && overCap && !audioBound && (belowHevc || /hevc|h265/.test(codec));
  const transcodeForCodec = settings.suggestionDefaults.transcodeBelowHevc && codecIsBelowEncodeTarget(report.videoCodec, target);
  const wantTranscode =
    !alreadyAv1 &&
    !input.sizeExempt &&
    (input.forceTranscode || transcodeForCap || transcodeForCodec);
  const skipDvP5 = isDolbyVisionProfile5(report);
  const transcode = wantTranscode && !skipDvP5;
  const remux = (settings.suggestionDefaults.convertMp4ToMkv && /\.mp4$/i.test(item.path))
    || (settings.suggestionDefaults.convertIsoToMkv && /\.iso$/i.test(item.path));

  const actions: SuggestionAction[] = [];
  if (transcode) actions.push("transcode");
  if (remux) actions.push("remux");
  const pendingLanguage = [...keepAudio, ...keepSubs].some((track) => track.languagePending && !isUntaggedLanguage(track.language));
  if (extraTracks || pendingLanguage) actions.push("tracks");
  if (addStereo) actions.push("add_stereo");
  const searchLanguage = settings.suggestionDefaults.searchPreferredLanguage && onlyWrongLanguage;
  if (searchLanguage && actions.length === 0) actions.push("search_language");
  if (skipDvP5 && !actions.includes("search_release")) actions.push("search_release");
  if (actions.length === 0) return null;

  const reasons: string[] = [];
  if (transcode && transcodeForCap) {
    reasons.push(
      languageStripCount || stripSubs.length
        ? `Over the size cap after dropping extra languages: ${remainingGbPerHour.toFixed(2)} GB/hr left, ${cap.toFixed(2)} GB/hr allowed.`
        : `Over the size cap: ${remainingGbPerHour.toFixed(2)} GB/hr now, ${cap.toFixed(2)} GB/hr allowed.`,
    );
  }
  if (transcode && transcodeForCodec) {
    reasons.push(`This video is ${codecLabel(report.videoCodec)}. Re-encode to ${target.toUpperCase()}.`);
  } else if (transcode && input.forceTranscode && !transcodeForCap) {
    reasons.push(`Re-encode to ${target.toUpperCase()} because you asked to force this title.`);
  }
  if (remux && /\.iso$/i.test(item.path)) reasons.push("Convert the disc image to MKV.");
  else if (remux) reasons.push("Convert the MP4 container to MKV before any video encode.");
  const preference = languages.length > 1 ? "your preferred languages" : "your preferred language";
  if (languageStripCount) reasons.push(`Drop audio tracks that are not in ${preference}.`);
  if (stripSubs.length) reasons.push(`Drop subtitle tracks that are not in ${preference}.`);
  if (pendingLanguage) reasons.push("Write the identified language onto the file.");
  if (commentaryCount) reasons.push("Remove commentary tracks.");
  if (input.audioMix === "stereo" && addStereo) {
    reasons.push("Replace surround audio with AAC stereo so a TV can play dialogue.");
  } else if (stereoSources.length > 1) {
    reasons.push(`Add AAC stereo in ${stereoSources.length} languages and keep the surround tracks.`);
  } else if (addStereo) {
    reasons.push("Add an AAC stereo track so a TV can play dialogue without surround.");
  }
  if (searchLanguage) reasons.push(`The only audio track is not in ${preference}.`);

  const warnings: string[] = [];
  if (transcode && target === "av1" && !input.av1Available) {
    warnings.push("Waiting for an AV1 encoder. Enable a compatible node or wait for one to reconnect.");
  } else if (transcode && input.hardwareAvailable === false) {
    warnings.push("Hardware encode is unavailable. Polisharr will wait for an HEVC encoder.");
  }
  if (skipDvP5) {
    warnings.push("This file is Dolby Vision Profile 5. Re-encoding it as ordinary HDR makes the picture look yellow.");
    reasons.push("Ask Radarr or Sonarr to search for an HDR10 or Dolby Vision Profile 8 release.");
  } else if (transcode && (report.hdr === "dolby_vision" || report.hdr === "hdr10plus")) {
    warnings.push("Dolby Vision or HDR10+ metadata may be lost when this file is re-encoded.");
  }
  if (audioBound && (overCap || transcode)) {
    warnings.push(
      `The soundtrack you keep already uses the ${cap.toFixed(2)} GB/hr size cap, so Polisharr will not re-encode just to meet that cap.`,
    );
  }
  const warning = warnings.length > 0 ? warnings.join(" ") : null;

  const afterCodec = transcode ? target.toUpperCase() : report.videoCodec;
  let encodeGbPerHour: number | null = null;
  let afterBytes: number | null = null;
  let estimated: number | null = null;
  if (transcode && transcodeForCap) {
    encodeGbPerHour = cap;
    afterBytes = capBytes;
    estimated = Math.max(0, report.sizeBytes - capBytes);
  } else if (transcode && audioBound) {
    const raised = raisedTargetBytes({
      capBytes,
      durationSec: report.durationSec,
      audioBitrateBps: keptAudioBps,
    });
    afterBytes = Math.min(raised, report.sizeBytes);
    encodeGbPerHour = hours > 0 ? afterBytes / 1024 ** 3 / hours : cap;
    estimated = Math.max(0, report.sizeBytes - afterBytes);
  } else if (transcode) {
    encodeGbPerHour = Math.min(remainingGbPerHour, cap);
  }

  return {
    id: "",
    itemId: item.id,
    actions,
    reasons,
    warning,
    category,
    estimatedSavingsBytes: estimated,
    now: {
      codec: report.videoCodec,
      quality: item.quality || null,
      sizeBytes: report.sizeBytes,
      sizePerHourGb: report.sizePerHourGb,
    },
    after: {
      codec: afterCodec,
      quality: null,
      sizeBytes: afterBytes,
      sizePerHourGb: encodeGbPerHour,
    },
    dismissed: false,
    keepAudio: keepAudio.map((t) => t.index),
    keepAudioLanguages: Object.fromEntries(keepAudio.filter((t) => t.languagePending && t.language !== "und").map((t) => [String(t.index), t.language])),
    stripAudio: stripAudio.map((t) => t.index),
    keepSubs: keepSubs.map((t) => t.index),
    keepSubsLanguages: Object.fromEntries(keepSubs.filter((t) => t.languagePending && !isUntaggedLanguage(t.language)).map((t) => [String(t.index), t.language])),
    stripSubs: stripSubs.map((t) => t.index),
    stereoSource: stereoSources[0],
    ...(stereoSources.length > 1 ? { stereoSources } : {}),
    mustEncode: transcode ? Boolean(input.forceTranscode || transcodeForCodec) : undefined,
  };
}

// Warnings, display labels and estimates can change without changing what the operator declined.
export function suggestionWorkKey(plan: Suggestion): string {
  return JSON.stringify([
    [...plan.actions].sort(), plan.after.codec, plan.after.sizeBytes, plan.after.sizePerHourGb,
    plan.mustEncode, plan.stereoSources ?? plan.stereoSource, plan.keepAudio, plan.stripAudio, plan.keepAudioLanguages ?? {},
    plan.keepSubs, plan.stripSubs, plan.keepSubsLanguages ?? {},
  ]);
}

function planAudio(input: SuggestInput, languages: string[]) {
  const { audio } = input.report;
  const defaults = input.settings.suggestionDefaults;
  const program = audio.filter((t) => !t.commentary && t.channels > 0);
  const fallback = program[0] ?? audio.find((t) => t.channels > 0);
  const selected = audio.filter((t) =>
    !(defaults.removeCommentary && t.commentary && program.length > 0) &&
    (!defaults.removeNonPreferredAudio || languages.includes(normalizeLang(t.language)) || (t.untagged && audio.length === 1)));
  // A matching commentary track must never leave the viewer without the film's dialogue.
  if (fallback && !selected.includes(fallback) && !program.some((t) => selected.includes(t))) selected.push(fallback);
  const removed = audio.filter((t) => !selected.includes(t));
  const commentaryCount = defaults.removeCommentary && program.length ? removed.filter((t) => t.commentary).length : 0;
  const keptProgram = program.filter((t) => selected.includes(t));
  const groups = languages.map((lang) => keptProgram.filter((t) => normalizeLang(t.language) === lang));
  if (!groups.some((group) => group.length)) groups.push(keptProgram);
  const replace = input.audioMix === "stereo";
  const stereoSources: number[] = [];
  const replaced = new Set<string>();
  if (replace || input.forceStereo || (defaults.addStereo && input.audioMix !== "surround")) {
    for (const group of groups) {
      if (!replace && group.some((t) => t.channels <= 2)) continue;
      const surround = group.filter((t) => t.channels > 2);
      const source = surround.find((t) => t.default)
        ?? surround.sort((a, b) => b.channels - a.channels || a.index - b.index)[0];
      if (!source) continue;
      stereoSources.push(source.index);
      if (replace) replaced.add(normalizeLang(source.language));
    }
  }
  const keepAudio = audio.filter((t) => selected.includes(t) && !replaced.has(normalizeLang(t.language)));
  return {
    keepAudio, stripAudio: audio.filter((t) => !keepAudio.includes(t)), stereoSources,
    commentaryCount, languageStripCount: removed.length - commentaryCount,
  };
}

export function codecIsAtLeastHevc(codec: string): boolean {
  return /hevc|h265|av1/i.test(codec);
}

export function codecIsBelowEncodeTarget(codec: string, target: VideoTarget): boolean {
  const value = codec.toLowerCase();
  if (value.includes("av1")) return false;
  if (target === "hevc") return !/hevc|h265/.test(value);
  return true;
}

export function codecLabel(codec: string): string {
  const value = codec.toLowerCase();
  if (/h264|avc/.test(value)) return "H.264";
  if (/hevc|h265/.test(value)) return "HEVC";
  if (/av1/.test(value)) return "AV1";
  if (/mpeg2/.test(value)) return "MPEG-2";
  if (/vc1|wmv3/.test(value)) return "VC-1";
  if (/mpeg4|xvid|divx/.test(value)) return "MPEG-4";
  if (/vp8/.test(value)) return "VP8";
  if (/vp9/.test(value)) return "VP9";
  return codec || "unknown video";
}
