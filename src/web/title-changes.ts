import type { AudioOp, CustomAudioChoice, CustomPlanDraft, SubtitleOp, VideoIntent } from "../server/types";
import { convertsToSubRip } from "../subtitle-output";
import { formatSize, type ExecutablePlan, type InspectionReport, type LibraryRow } from "./api";
import { codecName } from "./components/FileComparison";
import { channelLabel, fileNameFromPath } from "./title-display";
import { isUntaggedTrack } from "./title-plan";

export type TitleDraft = Required<CustomPlanDraft>;
export type Track = InspectionReport["audio"][number] | InspectionReport["subtitles"][number];
export type TrackResult = { kind: "keep" | "remove" | "replace" | "add" | "edit"; label: string; note?: string };

const languages = new Intl.DisplayNames("en", { type: "language", fallback: "none" });
export function languageName(code: string) {
  if (isUntaggedTrack({ language: code })) return "Untagged";
  return /^[a-z]{2,3}$/i.test(code) ? (languages.of(code) ?? code.toUpperCase()) : code;
}

export function containerName(path: string) {
  const ext = fileNameFromPath(path).match(/\.([a-z0-9]{2,5})$/i)?.[1];
  return ext?.toUpperCase() || "Unknown";
}

export function trackCodec(codec: string) {
  const names: Record<string, string> = {
    subrip: "SRT",
    hdmv_pgs_subtitle: "PGS",
    mov_text: "Timed text",
    dvd_subtitle: "VobSub",
    truehd: "TrueHD",
    eac3: "E-AC-3",
    ac3: "AC-3",
    webvtt: "WebVTT",
  };
  return names[codec.toLowerCase()] || codec.toUpperCase() || "Unknown format";
}

export function audioChoice(index: number, action: CustomAudioChoice["action"], channels = 2): CustomAudioChoice {
  return action === "add_downmix" || action === "replace_downmix" ? { index, action, channels } : { index, action };
}

function audioOperation(ops: AudioOp[], index: number) {
  return ops.find((op) => op.index === index && op.op !== "keep") ?? ops.find((op) => op.index === index);
}

export function titleDraft(item: LibraryRow, initial?: CustomPlanDraft): TitleDraft {
  return {
    remuxToMkv: /\.iso$/i.test(item.path),
    writeMode: initial?.writeMode ?? "default",
    video: initial?.video ?? { mode: "copy" },
    audio: (item.report?.audio ?? []).map(({ index }) => {
      const choice = initial?.audio?.find((row) => row.index === index);
      return audioChoice(index, choice?.action ?? "keep", choice?.channels);
    }),
    subtitles: (item.report?.subtitles ?? []).map(({ index }) => ({
      index,
      action: initial?.subtitles?.find((row) => row.index === index)?.action ?? "keep",
    })),
  };
}

export function draftFromSuggestion(item: LibraryRow, plan: ExecutablePlan): TitleDraft {
  const { video } = plan;
  return titleDraft(item, {
    video:
      video.kind === "copy"
        ? { mode: "copy" }
        : video.kind === "size"
          ? { mode: "size", codec: video.codec, targetBytes: video.targetBytes, downscale1080p: video.downscale1080p }
          : { mode: "quality", codec: video.codec, quality: video.quality, downscale1080p: video.downscale1080p },
    audio: (item.report?.audio ?? []).map(({ index }) => {
      const op = audioOperation(plan.audio, index);
      return audioChoice(index, op?.op ?? "keep", op && "channels" in op ? op.channels : undefined);
    }),
    subtitles: plan.subtitles.map(({ index, op }) => ({ index, action: op })),
  });
}

export function copyVideoOnly(item: LibraryRow) {
  const r = item.report;
  return r?.doviProfile === 5 || (r?.hdr === "dolby_vision" && r.doviCompatId === 0);
}

function tagChange(op: AudioOp | SubtitleOp | undefined) {
  return op?.op === "keep" && op.language && op.language !== "und" ? `Tag as ${languageName(op.language)}` : undefined;
}

export function trackResult(track: Track, plan: ExecutablePlan): TrackResult {
  const audio = "channels" in track;
  const op = audio ? audioOperation(plan.audio, track.index) : plan.subtitles.find((entry) => entry.index === track.index);
  const tag =
    audio && op?.op === "add_downmix"
      ? tagChange(plan.audio.find((entry) => entry.op === "keep" && entry.index === track.index))
      : tagChange(op);
  if (op?.op === "remove") return { kind: "remove", label: "Remove" };
  const pending = track.languagePending ? `Tag as ${languageName(track.language)}` : undefined;
  if (op?.op === "replace_aac" && audio)
    return { kind: "replace", label: `Replace with AAC ${channelLabel(track.channels)}`, note: pending ?? "Keep channel layout" };
  if (op?.op === "replace_downmix") return { kind: "replace", label: `Replace with AAC ${channelLabel(op.channels)}`, note: pending };
  if (op?.op === "add_downmix")
    return { kind: "add", label: `Add AAC ${channelLabel(op.channels)}`, note: tag ? `Keep original · ${tag}` : "Keep original" };
  if (!audio && convertsToSubRip(track.codec)) return { kind: "edit", label: "Convert to SRT", note: tag };
  return tag ? { kind: "edit", label: tag } : { kind: "keep", label: "Keep" };
}

export function trackCounts(tracks: Track[], plan: ExecutablePlan) {
  const outcomes = tracks.map((t) => trackResult(t, plan));
  const removed = outcomes.filter((x) => x.kind === "remove").length;
  const added = outcomes.filter((x) => x.kind === "add").length;
  const replaced = outcomes.filter((x) => x.kind === "replace").length;
  const edited = outcomes.filter((x) => x.kind === "edit").length;
  const changes = [
    added && `${added} added`,
    replaced && `${replaced} replaced`,
    removed && `${removed} removed`,
    edited && `${edited} updated`,
  ].filter(Boolean);
  return { total: tracks.length + added - removed, changed: added + removed + replaced + edited, summary: changes.join(" · ") };
}

export function conditionalEncode(video: VideoIntent) {
  return video.kind === "size" && video.mustEncode === false;
}

export function videoResult(video: VideoIntent) {
  if (video.kind === "copy") return "Copy video";
  return `${codecName(video.codec)}${video.downscale1080p ? " · 1080p" : ""}${conditionalEncode(video) ? " if needed" : ""}`;
}

export function sizePreview(plan: ExecutablePlan) {
  if (plan.video.kind === "size") return { label: "Target size", bytes: plan.video.targetBytes };
  if (plan.video.kind === "quality") return { label: "Estimated size", bytes: plan.estimatedOutputBytes };
  return { label: "Output size", bytes: null };
}

export function videoDescription(video: VideoIntent) {
  if (video.kind === "copy") return "Keep the original picture without re-encoding.";
  if (conditionalEncode(video))
    return "Polisharr checks the size after track changes. It can skip encoding if the file meets the cap or the audio alone fills it.";
  if (video.kind === "quality") return `Encode at quality ${video.quality}. The final size depends on the picture.`;
  return `Encode toward ${formatSize(video.targetBytes)}. The final size may vary.`;
}
