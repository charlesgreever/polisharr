import { DEFAULT_SIZE_CAPS, type ExecutablePlan, type InspectionReport } from "./types.ts";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function index(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function videoIntent(value: unknown): boolean {
  if (!record(value)) return false;
  if (value.kind === "copy") return true;
  if (value.codec !== "av1" && value.codec !== "hevc") return false;
  if (!index(value.bitDepth) || typeof value.downscale1080p !== "boolean") return false;
  if (value.kind === "size") {
    return nonnegative(value.targetBytes) && value.targetBytes > 0 &&
      (value.mustEncode === undefined || typeof value.mustEncode === "boolean");
  }
  return value.kind === "quality" && nonnegative(value.quality) && value.quality >= 1 && value.quality <= 51;
}

function trackOperation(value: unknown, audio: boolean): boolean {
  if (!record(value) || !index(value.index)) return false;
  if (value.op === "keep") return value.language === undefined || typeof value.language === "string";
  if (value.op === "remove") return true;
  if (!audio) return false;
  if (value.op === "replace_aac") return true;
  return (value.op === "add_downmix" || value.op === "replace_downmix") &&
    index(value.channels) && value.channels > 0;
}

export function isExecutablePlan(value: unknown): value is ExecutablePlan {
  return record(value) && (value.origin === "bulk" || value.origin === "custom") &&
    videoIntent(value.video) && value.container === "mkv" &&
    Array.isArray(value.audio) && value.audio.every((op) => trackOperation(op, true)) &&
    Array.isArray(value.subtitles) && value.subtitles.every((op) => trackOperation(op, false)) &&
    (value.remuxInput === undefined || typeof value.remuxInput === "boolean") &&
    (value.writeModeLocked === undefined || typeof value.writeModeLocked === "boolean") &&
    (value.writeMode === "sidecar" || value.writeMode === "direct") &&
    (value.warning === null || typeof value.warning === "string") &&
    Array.isArray(value.reasons) && value.reasons.every((reason) => typeof reason === "string") &&
    (value.estimatedOutputBytes === null || nonnegative(value.estimatedOutputBytes)) &&
    typeof value.category === "string" && Object.hasOwn(DEFAULT_SIZE_CAPS, value.category);
}

function inspectedTrack(value: unknown, audio: boolean): boolean {
  if (!record(value) || !index(value.index) || typeof value.language !== "string" ||
    typeof value.codec !== "string" || typeof value.title !== "string" || typeof value.untagged !== "boolean") return false;
  if (value.bitrateBps != null && !nonnegative(value.bitrateBps)) return false;
  if (value.sizeBytes != null && !nonnegative(value.sizeBytes)) return false;
  return audio
    ? index(value.channels) && typeof value.commentary === "boolean"
    : typeof value.forced === "boolean" && typeof value.sdh === "boolean";
}

export function isInspectionReport(value: unknown): value is InspectionReport {
  return record(value) && typeof value.sourceSig === "string" &&
    (value.sourceMethod === "ffprobe" || value.sourceMethod === "iso_ffmpeg") &&
    (value.listingState === "complete" || value.listingState === "iso_unlisted") &&
    nonnegative(value.durationSec) && index(value.sizeBytes) && nonnegative(value.sizePerHourGb) &&
    (value.isoPlaylist == null || index(value.isoPlaylist)) &&
    (value.videoIndex === undefined || index(value.videoIndex)) &&
    typeof value.videoCodec === "string" && index(value.width) && index(value.height) && index(value.bitDepth) &&
    (value.hdr === "none" || value.hdr === "hdr10" || value.hdr === "hdr10plus" || value.hdr === "dolby_vision") &&
    Array.isArray(value.audio) && value.audio.every((track) => inspectedTrack(track, true)) &&
    Array.isArray(value.subtitles) && value.subtitles.every((track) => inspectedTrack(track, false)) &&
    typeof value.hasChapters === "boolean" && typeof value.hasAttachments === "boolean";
}
