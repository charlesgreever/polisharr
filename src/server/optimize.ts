import { AudioPacketSizes } from "./audio-packets.ts";
import { StageTimer, type StageTimes } from "./stage-timing.ts";
import { convertsToSubRip } from "../subtitle-output.ts";
import { isExecutablePlan } from "./execution-input.ts";
export { isExecutablePlan } from "./execution-input.ts";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, readdir, rm, rmdir, stat, statfs, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { isDolbyVisionProfile5, isIsoPath, MAX_FEATURE_SEC, parseFfprobe, truncatedSourceReason } from "./inspect.ts";
import type { ExecutablePlan, InspectionReport, Suggestion, WriteMode } from "./types.ts";
import { keepWritesLanguage, planHasVideoTranscode, RETIRED_PRESET, usesRetiredPreset } from "./types.ts";
import {
  audioFillsSizeCap,
  copiedAudioBitrateBps,
  copiedSubtitleBitrateBps,
  exceedsSizeCap,
  raisedTargetBytes,
  videoBitrateForTarget,
} from "./size-budget.ts";
import { placeFile, placeMethodSentence } from "./fs-copy.ts";

const execFileAsync = promisify(execFile);

export function toolLocaleEnv(): NodeJS.ProcessEnv {
  // COPYFILE_DISABLE stops macOS from writing AppleDouble `._*` forks next to ffmpeg/mkvmerge output on SMB.
  return { ...process.env, LANG: "C.UTF-8", LC_ALL: "C.UTF-8", COPYFILE_DISABLE: "1" };
}

export function appleDoublePath(filePath: string): string | null {
  const name = basename(filePath);
  if (!name || name.startsWith("._")) return null;
  return join(dirname(filePath), `._${name}`);
}

export async function deleteMediaFile(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  await removeAppleDouble(path);
}

export async function removeReviewArtifact(path: string): Promise<void> {
  await tryUnlink(path);
  await removeAppleDouble(path);
}

export async function removeAppleDouble(path: string): Promise<void> {
  const fork = appleDoublePath(path);
  if (fork) await tryUnlink(fork);
}

export const LIBRARY_FILE_NOT_A_SIDECAR =
  "This plan would only move the library file into Review. Polisharr left the original in place. Exempt this title or drop extra lossless tracks.";

export const WORK_DIR_GUARD = ".in-progress";
export const PREVIEW_DIR_NAME = ".previews";
export const PREVIEW_PUBLISHED_MARKER = ".published";
export const PREVIEW_ORIGINAL_FILE = "original.mp4";
export const PREVIEW_FINISHED_FILE = "finished.mp4";

export function previewRoot(reviewDir: string): string {
  return join(reviewDir, PREVIEW_DIR_NAME);
}

export function previewPairDir(reviewDir: string, pairId: string): string {
  return join(previewRoot(reviewDir), pairId);
}

export async function claimOptimizerWorkDir(workDir: string): Promise<void> {
  // Write the guard before any encode output so a sibling leftover sweep cannot rmdir this empty folder.
  await mkdir(workDir, { recursive: true });
  await writeFile(join(workDir, WORK_DIR_GUARD), "");
}

export async function removeEmptyDir(path: string): Promise<void> {
  await sweepOrphanAppleDoubles(path);
  let names: string[] = [];
  try {
    names = await readdir(path);
  } catch {
    return;
  }
  if (names.includes(WORK_DIR_GUARD)) return;
  try {
    await rmdir(path);
  } catch {
    // Still in use, not empty, or already gone.
  }
  const fork = appleDoublePath(path);
  if (fork) await tryUnlink(fork);
}

export async function cleanReviewLeftovers(reviewDir: string): Promise<void> {
  // macOS SMB hides AppleDouble `._*` from the worker. The Linux master can see and delete them.
  if (!reviewDir) return;
  await sweepOrphanAppleDoubles(reviewDir);
  await cleanWorkTree(join(reviewDir, ".work"));
  await cleanPreviewTree(previewRoot(reviewDir));
}

export async function removePreviewPairDir(dir: string): Promise<boolean> {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    // Pair directory may already be gone or still locked.
  }
  const fork = appleDoublePath(dir);
  if (fork) await tryUnlink(fork);
  return !existsSync(dir);
}

export function previewDirBytes(dir: string): number {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let total = 0;
  for (const name of names) {
    try {
      const info = statSync(join(dir, name));
      if (info.isFile()) total += info.size;
    } catch {
      // File may have been removed while we counted.
    }
  }
  return total;
}

export async function sweepUnownedPreviewDirs(root: string, ownedIds: ReadonlySet<string>): Promise<string[]> {
  let entries: Array<{ name: string; isDirectory: () => boolean }>;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const leftover: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (ownedIds.has(entry.name)) continue;
    const dir = join(root, entry.name);
    const gone = await removePreviewPairDir(dir);
    if (!gone) leftover.push(entry.name);
  }
  return leftover;
}

async function cleanPreviewTree(root: string): Promise<void> {
  let entries: Array<{ name: string; isDirectory: () => boolean }>;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  await sweepOrphanAppleDoubles(root);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    let names: string[] = [];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    // In-progress renders keep WORK_DIR_GUARD. Published pairs keep the marker.
    if (names.includes(WORK_DIR_GUARD) || names.includes(PREVIEW_PUBLISHED_MARKER)) continue;
    await removePreviewPairDir(dir);
  }
  await removeEmptyDir(root);
}

async function sweepOrphanAppleDoubles(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  await Promise.all(
    names
      .filter((name) => name.startsWith("._"))
      .map(async (name) => {
        const companion = join(dir, name.slice(2));
        try {
          await stat(companion);
        } catch {
          await tryUnlink(join(dir, name));
        }
      }),
  );
}

async function cleanWorkTree(dir: string): Promise<void> {
  let entries: Array<{ name: string; isDirectory: () => boolean }>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) await cleanWorkTree(join(dir, entry.name));
  }
  await removeEmptyDir(dir);
}

async function tryUnlink(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // The file may never have been created.
  }
}

export type OptimizeRequest = {
  sourcePath: string;
  reviewDir: string;
  suggestion?: Suggestion;
  plan?: ExecutablePlan;
  report: InspectionReport;
  target: "hevc" | "av1";
  backend: "cuda" | "vaapi" | "videotoolbox" | "none";
  vaapiDevice?: string | null;
  /** Intel Quick Sync path under the VAAPI backend. AMD VAAPI nodes leave this unset. */
  qsv?: boolean;
  ffmpeg: string;
  ffprobe: string;
  mkvmerge: string;
  conservative: boolean;
  onPhase?: (phase: "muxing" | "creating_stereo" | "transcoding" | "finishing", progress: number) => void;
  onLog?: (text: string) => void;
  isCancelled?: () => boolean;
  jobId?: string;
  outputPath?: string;
  nodeId?: string;
  mapSelectedTracks?: boolean;
  otherNodeBytes?: number;
};

export function optimizerWorkDir(reviewDir: string, nodeId?: string, jobId?: string): string {
  return nodeId ? join(reviewDir, ".work", nodeId, jobId ?? "job") : join(reviewDir, ".work", jobId ?? "");
}

export type OptimizeResult = {
  stageMs?: StageTimes;
  videoEncoded?: boolean;
  sidecarPath: string;
  output: InspectionReport;
};

export type Optimizer = (req: OptimizeRequest) => Promise<OptimizeResult>;

export function planFromSuggestion(suggestion: Suggestion, writeMode: WriteMode = "sidecar"): ExecutablePlan {
  const transcode = suggestion.actions.includes("transcode");
  const hours = Math.max(suggestion.now.sizePerHourGb && suggestion.now.sizeBytes
    ? suggestion.now.sizeBytes / (suggestion.now.sizePerHourGb * 1024 ** 3)
    : 1, 0.1);
  const nowBytes = suggestion.now.sizeBytes ?? 0;
  const afterBytes = suggestion.after.sizeBytes;
  const plannedBytes = afterBytes != null && afterBytes > 0
    ? afterBytes
    : Math.round((suggestion.after.sizePerHourGb ?? 2.5) * hours * 1024 ** 3);
  const currentBytes = nowBytes > 0 ? nowBytes : plannedBytes;
  const targetBytes = Math.min(plannedBytes, currentBytes);
  const codec = suggestion.after.codec?.toLowerCase() === "av1" ? "av1" : "hevc";
  const addStereo = suggestion.actions.includes("add_stereo");
  const stereoSource = suggestion.stereoSource ?? suggestion.keepAudio[0] ?? suggestion.stripAudio[0] ?? 0;
  const replaceSource = addStereo && suggestion.stripAudio.includes(stereoSource) ? stereoSource : null;
  return {
    origin: "bulk",
    video: transcode
      ? { kind: "size", codec, targetBytes, downscale1080p: false, bitDepth: 8, mustEncode: suggestion.mustEncode !== false }
      : { kind: "copy" },
    audio: [
      ...suggestion.keepAudio.map((index) => ({ op: "keep" as const, index, language: suggestion.keepAudioLanguages?.[String(index)] })),
      ...suggestion.stripAudio.filter((index) => index !== replaceSource).map((index) => ({ op: "remove" as const, index })),
      ...(replaceSource != null
        ? [{ op: "replace_downmix" as const, index: replaceSource, channels: 2 }]
        : addStereo
          ? [{ op: "add_downmix" as const, index: stereoSource, channels: 2 }]
          : []),
    ],
    subtitles: [
      ...suggestion.keepSubs.map((index) => {
        const language = suggestion.keepSubsLanguages?.[String(index)];
        return language ? { op: "keep" as const, index, language } : { op: "keep" as const, index };
      }),
      ...suggestion.stripSubs.map((index) => ({ op: "remove" as const, index })),
    ],
    container: "mkv",
    remuxInput: suggestion.actions.includes("remux"),
    writeMode,
    warning: suggestion.warning,
    reasons: [...suggestion.reasons],
    estimatedOutputBytes: suggestion.after.sizeBytes,
    category: suggestion.category,
  };
}

export function resolvePlan(value: Suggestion | ExecutablePlan | undefined, writeMode: WriteMode = "sidecar"): ExecutablePlan {
  if (isExecutablePlan(value)) return value;
  if (!value) throw new Error("The job has no executable plan.");
  return planFromSuggestion(value, writeMode);
}

function copiedTrackBitrate(report: InspectionReport, durationSec: number): number {
  return copiedAudioBitrateBps(report.audio, durationSec) + copiedSubtitleBitrateBps(report.subtitles, durationSec);
}

function withinSizeTarget(plan: ExecutablePlan, working: InspectionReport): boolean {
  if (plan.video.kind !== "size" || plan.video.mustEncode !== false) return false;
  const hours = Math.max(working.durationSec, 1) / 3600;
  return !exceedsSizeCap(working.sizePerHourGb, plan.video.targetBytes / 1024 ** 3 / hours);
}

async function measureMissingAudio(
  req: OptimizeRequest, path: string, plan: ExecutablePlan, report: InspectionReport, timer: StageTimer,
): Promise<InspectionReport> {
  if (plan.video.kind !== "size" || withinSizeTarget(plan, report)) return report;
  const missing = report.audio.filter((track) => !(track.sizeBytes || track.bitrateBps));
  if (missing.length === 0) return report;
  timer.next("audioScan");
  req.onLog?.("Polisharr is measuring the audio tracks that have no reliable bitrate.");
  const packets = new AudioPacketSizes(missing);
  await run(req.ffprobe, [
    "-v", "error", "-select_streams", "a", "-show_packets",
    "-show_entries", "packet=stream_index,size:packet_side_data=", "-of", "compact=p=1:nk=0", path,
  ], {
    onPacketData: (chunk) => packets.append(chunk),
    isCancelled: req.isCancelled,
  });
  return { ...report, audio: packets.measured(report.audio) };
}

export function shouldSkipSizeEncode(plan: ExecutablePlan, working: InspectionReport): boolean {
  if (plan.video.kind !== "size") return false;
  if (plan.video.mustEncode !== false) return false;
  const durationSec = Math.max(working.durationSec, 1);
  if (withinSizeTarget(plan, working)) return true;
  return audioFillsSizeCap({
    targetBytes: plan.video.targetBytes,
    durationSec,
    audioBitrateBps: copiedTrackBitrate(working, durationSec),
  });
}

function sizePlanForWorkingFile(plan: ExecutablePlan, working: InspectionReport): ExecutablePlan {
  if (plan.video.kind !== "size") return plan;
  const durationSec = Math.max(working.durationSec, 1);
  const audioBitrateBps = copiedTrackBitrate(working, durationSec);
  if (!audioFillsSizeCap({ targetBytes: plan.video.targetBytes, durationSec, audioBitrateBps })) return plan;
  if (plan.origin === "custom") return plan;
  return {
    ...plan,
    video: {
      ...plan.video,
      targetBytes: raisedTargetBytes({ capBytes: plan.video.targetBytes, durationSec, audioBitrateBps }),
    },
  };
}

export type CapacityProbe = (path: string) => Promise<number>;

const reservations = new Map<number, number>();

export async function reserveReviewSpace(reviewDir: string, bytes: number, capacity?: CapacityProbe, otherNodeBytes = 0): Promise<() => void> {
  const volume = (await stat(reviewDir)).dev;
  const total = (reservations.get(volume) ?? 0) + bytes;
  reservations.set(volume, total);
  const release = () => {
    const left = (reservations.get(volume) ?? 0) - bytes;
    if (left > 0) reservations.set(volume, left);
    else reservations.delete(volume);
  };
  try {
    await assertReviewCapacity(reviewDir, total + otherNodeBytes, capacity);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export function peakReviewBytes(steps: ReturnType<typeof optimizeSteps>, plan: ExecutablePlan, report: InspectionReport): number {
  const source = report.sizeBytes;
  const expected = plan.video.kind === "size" ? plan.video.targetBytes : plan.estimatedOutputBytes ?? source;
  const copiedBytes = Math.ceil(copiedTrackBitrate(report, report.durationSec) * report.durationSec / 8);
  const output = plan.video.kind === "size" && plan.origin !== "custom" && plan.video.mustEncode !== false
    && audioFillsSizeCap({ targetBytes: expected, durationSec: report.durationSec, audioBitrateBps: copiedTrackBitrate(report, report.durationSec) })
    ? expected + copiedBytes : expected;
  const extracted = steps.includes("iso_remux") ? source : 0;
  const audio = plan.audio.filter((op) => op.op !== "remove" && op.op !== "keep").length;
  const extras = Math.ceil(audio * 160_000 * report.durationSec / 8)
    + Math.ceil(copiedSubtitleBitrateBps(report.subtitles, report.durationSec) * report.durationSec / 8);
  const muxed = steps.includes("mux") ? source + extras : 0;
  const encoding = steps.includes("encode") ? (muxed || extracted) + output : 0;
  return Math.max(extracted + muxed + (muxed ? extras : 0), encoding, output) + 256 * 1024 ** 2;
}

export function ffmpegOptimizer(options: { capacity?: CapacityProbe } = {}): Optimizer {
  return async (req) => {
    const timer = new StageTimer("prepare");
    const plan = resolvePlan(req.plan ?? req.suggestion, req.plan?.writeMode ?? "sidecar");
    if (usesRetiredPreset(plan.video)) throw new Error(RETIRED_PRESET);
    await mkdir(req.reviewDir, { recursive: true });
    const peak = peakReviewBytes(optimizeSteps(req.sourcePath, plan), plan, req.report);
    const release = await reserveReviewSpace(req.reviewDir, peak, options.capacity, req.otherNodeBytes);
    try {
      return await convert(req, plan, timer);
    } finally {
      release();
    }
  };
}

async function convert(req: OptimizeRequest, plan: ExecutablePlan, timer: StageTimer): Promise<OptimizeResult> {
  const attempt = randomUUID();
  const workDir = optimizerWorkDir(req.reviewDir, req.nodeId, attempt);
  await claimOptimizerWorkDir(workDir);
  const suffix = req.jobId ? `-${attempt}` : "";
  const sidecarPath = req.outputPath ?? join(req.reviewDir, `${basename(req.sourcePath).replace(/\.[^.]+$/, "")}${suffix}.mkv`);
  const temps: string[] = [];
  try {
    let current = req.sourcePath;
    let videoEncoded = false;
    const emit = progressEmitter(req.onPhase);
    if (isIsoPath(req.sourcePath)) {
      timer.next("disc");
      emit("muxing", 0.02);
      const remuxed = join(workDir, `${Date.now()}-iso.mkv`);
      temps.push(remuxed);
      await remuxIso(req.ffmpeg, req.ffprobe, current, remuxed, req.report, {
        onTime: (sec) => emit("muxing", scaleProgress(0.02, 0.28, sec / Math.max(req.report.durationSec, 1))),
        onLog: req.onLog,
        isCancelled: req.isCancelled,
      });
      current = remuxed;
    }
    const sourceRead: SourceRead = { sec: 0, ended: false };
    const direct = directSelection(req.sourcePath, plan);
    const mux = !direct && needsMux(plan, req.sourcePath);
    const { extras, subtitleExtras, args } = direct
      ? { extras: [], subtitleExtras: [], args: [] }
      : extraTrackArgs(req, plan, workDir, current, mux);
    if (extras.length || subtitleExtras.length) {
      temps.push(...extras.map((track) => track.path), ...subtitleExtras.map((track) => track.path));
      timer.next("tracks");
      await extractTracks(req, args, sourceRead, extras.length > 0);
    }
    if (mux || extras.length || subtitleExtras.length) {
      timer.next("mux");
      emit("muxing", 0.3);
      const muxed = join(workDir, `${Date.now()}-mux.mkv`);
      temps.push(muxed);
      const muxPlan = planWithoutExtractedSubtitles(plan, subtitleExtras);
      const trackIds = needsTrackSelection(muxPlan)
        ? await identifyMkvmergeTrackIds(req.mkvmerge, current, req.report)
        : undefined;
      await run(req.mkvmerge, muxPlanArgs(current, muxed, muxPlan, extras, trackIds, subtitleExtras), {
        successfulExitCodes: [0, 1],
        onLog: req.onLog,
        onChunk: (text) => {
          const ratio = parseMkvmergeProgress(text);
          if (ratio != null) emit("muxing", scaleProgress(0.3, 0.42, ratio));
        },
        isCancelled: req.isCancelled,
      });
      current = muxed;
      await Promise.all(temps.filter((path) => path !== current).map(removeReviewArtifact));
    }
    if (planHasVideoTranscode(plan)) {
      if (req.isCancelled?.()) throw new CancelledError();
      timer.next("probe");
      const probed = await probeOutput(req.ffprobe, current);
      const encodeReport = direct ? selectedReport(probed, plan, req.conservative) : probed;
      const working = encodeReport.durationSec > 1
        ? encodeReport
        : { ...encodeReport, durationSec: req.report.durationSec };
      const budgetReport = await measureMissingAudio(req, current, plan, working, timer);
      if (!shouldSkipSizeEncode(plan, budgetReport)) {
        if (isDolbyVisionProfile5(req.report)) {
          throw new Error("This file is Dolby Vision Profile 5. Re-encoding it as ordinary HDR makes the picture look yellow. Keep the original video.");
        }
        if (req.backend === "none") {
          throw new Error("Hardware encode is unavailable. Polisharr will not fall back to a software encode.");
        }
        timer.next("encode");
        emit("transcoding", 0.45);
        const encoded = join(workDir, `${Date.now()}-enc.mkv`);
        temps.push(encoded);
        const encodePlan = sizePlanForWorkingFile(
          plan.video.kind === "copy"
            ? plan
            : { ...plan, video: { ...plan.video, bitDepth: encodeReport.bitDepth || plan.video.bitDepth } },
          budgetReport,
        );
        const durationSec = Math.max(budgetReport.durationSec, 1);
        await run(req.ffmpeg, encodeArgs(current, encoded, { ...req, plan: encodePlan, report: budgetReport, mapSelectedTracks: direct }), {
          onLog: (text) => {
            noteSourceRead(sourceRead, text);
            req.onLog?.(text);
          },
          onChunk: (text) => {
            noteSourceRead(sourceRead, text);
            const sec = parseFfmpegProgress(text);
            if (sec != null) emit("transcoding", scaleProgress(0.45, 0.92, sec / durationSec));
          },
          isCancelled: req.isCancelled,
        });
        throwIfSourceEndedEarly(sourceRead, req.report.durationSec);
        videoEncoded = true;
        current = encoded;
      }
    }
    timer.next("save");
    emit("finishing", 0.95);
    // Same-volume placeFile renames. A skipped encode with no mux still points at the library file.
    if (current === req.sourcePath) {
      throw new Error(LIBRARY_FILE_NOT_A_SIDECAR);
    }
    if (current !== sidecarPath) {
      const placed = await placeFile(current, sidecarPath);
      req.onLog?.(placeMethodSentence(placed.method));
    }
    timer.next("validate");
    const output = await probeOutput(req.ffprobe, sidecarPath);
    throwIfSourceEndedEarly(sourceRead, req.report.durationSec);
    assertOutputIntegrity(plan, output, req.report, req.sourcePath, videoEncoded);
    return { sidecarPath, output, videoEncoded, stageMs: timer.finish() };
  } catch (error) {
    await removeReviewArtifact(sidecarPath);
    throw error;
  } finally {
    await Promise.all(temps.map(removeReviewArtifact));
    await tryUnlink(join(workDir, WORK_DIR_GUARD));
    await removeEmptyDir(workDir);
    await cleanReviewLeftovers(req.reviewDir);
  }
}

export function assertOutputIntegrity(
  plan: ExecutablePlan | undefined,
  output: InspectionReport,
  source: Pick<InspectionReport, "durationSec" | "videoCodec">,
  sourcePath: string,
  encoded = true,
): void {
  if (output.durationSec <= 0 || (source.durationSec > 0 && output.durationSec < source.durationSec * 0.9)) {
    const srcMin = Math.round(source.durationSec / 60);
    const outMin = Math.round(output.durationSec / 60);
    throw new Error(
      isIsoPath(sourcePath)
        ? `The remuxed file is ${outMin} minutes; the disc listing was ${srcMin} minutes. ffmpeg likely copied a short title instead of the feature.`
        : "The finished file is missing duration or is shorter than the original.",
    );
  }
  if (!output.videoCodec || output.videoCodec === "unknown" || output.width <= 0 || output.height <= 0) {
    throw new Error("The finished file has no playable video stream.");
  }
  if (!plan) return;
  if (!encoded && plan.video.kind !== "copy") {
    if (plan.video.kind !== "size" || plan.video.mustEncode !== false) {
      throw new Error("The worker skipped a required video encode.");
    }
    if (output.videoCodec.toLowerCase() !== source.videoCodec.toLowerCase()) {
      throw new Error("The video codec changed while Polisharr copied the video.");
    }
  }
  if (encoded && plan.video.kind !== "copy" && !new RegExp(plan.video.codec === "av1" ? "av1" : "hevc|h265", "i").test(output.videoCodec)) {
    throw new Error(`The finished file has ${output.videoCodec} video; the plan requested ${plan.video.codec.toUpperCase()}.`);
  }
  const expectedAudio = plan.audio.filter((op) => op.op !== "remove").length;
  const expectedSubtitles = plan.subtitles.filter((op) => op.op === "keep").length;
  if (output.audio.length < expectedAudio) {
    throw new Error("The finished file is missing one or more planned audio tracks.");
  }
  if (output.subtitles.length < expectedSubtitles) {
    throw new Error("The finished file is missing one or more planned subtitle tracks.");
  }
  if (expectedAudio > 0 && output.audio.every((track) => track.channels <= 0)) {
    throw new Error("The finished file has no usable audio tracks.");
  }
}

type SourceRead = { sec: number; ended: boolean };

function noteSourceRead(read: SourceRead, text: string): void {
  if (/File ended prematurely/i.test(text)) read.ended = true;
  const sec = parseFfmpegProgress(text);
  if (sec != null) read.sec = Math.max(read.sec, sec);
}

function throwIfSourceEndedEarly(read: SourceRead, metadataSec: number): void {
  if (!read.ended) return;
  const reason = truncatedSourceReason(metadataSec, read.sec);
  if (reason) throw new Error(reason);
}

export function extraTrackArgs(req: OptimizeRequest, plan: ExecutablePlan, workDir: string, source: string, mux: boolean) {
  const extras: AudioExtra[] = [];
  const subtitleExtras: SubtitleExtra[] = [];
  const args = extractionInput(source);
  for (const op of plan.audio) {
    if (op.op === "remove" || op.op === "keep") continue;
    const track = req.report.audio.find((t) => t.index === op.index);
    const channels = op.op === "replace_aac" ? track?.channels ?? 2 : op.channels;
    const language = track?.language || "und";
    const path = join(workDir, `audio-${extras.length}.aac`);
    extras.push({ path, language });
    args.push(...aacOutput(path, op.index, channels, req.conservative ? "128k" : "160k", language));
  }
  for (const op of plan.subtitles) {
    if (!mux || op.op !== "keep") continue;
    const track = req.report.subtitles.find((item) => item.index === op.index);
    if (!track || !convertsToSubRip(track.codec)) continue;
    const path = join(workDir, `subtitle-${subtitleExtras.length}.srt`);
    args.push("-map", `0:${op.index}`, "-c:s", "srt", path);
    subtitleExtras.push({ path, language: op.language || track.language || "und", index: op.index });
  }
  return { extras, subtitleExtras, args };
}

async function extractTracks(req: OptimizeRequest, args: string[], sourceRead: SourceRead, audio: boolean): Promise<void> {
  const phase = audio ? "creating_stereo" : "muxing";
  req.onPhase?.(phase, 0.12);
  await run(req.ffmpeg, args, {
    onLog: (text) => {
      noteSourceRead(sourceRead, text);
      req.onLog?.(text);
    },
    onChunk: (text) => {
      noteSourceRead(sourceRead, text);
      const sec = parseFfmpegProgress(text);
      if (sec != null) req.onPhase?.(phase, scaleProgress(0.12, 0.28, sec / Math.max(req.report.durationSec, 1)));
    },
    isCancelled: req.isCancelled,
  });
  throwIfSourceEndedEarly(sourceRead, req.report.durationSec);
}

function directSelection(source: string, plan: ExecutablePlan): boolean {
  if (isIsoPath(source) || plan.remuxInput || plan.video.kind === "copy" || (plan.video.kind === "size" && plan.video.mustEncode === false)) return false;
  return needsMux(plan, source);
}

function selectedReport(report: InspectionReport, plan: ExecutablePlan, conservative = false): InspectionReport {
  const select = <T extends { index: number }>(tracks: T[], ops: { index: number; op: string }[]) => {
    if (ops.length === 0) return tracks;
    const opIndexes = new Set(ops.map((op) => op.index));
    if (tracks.length !== opIndexes.size || !tracks.every((track) => opIndexes.has(track.index))) {
      throw new Error("The tracks changed since inspection. Inspect this file again.");
    }
    return tracks;
  };
  const allAudio = select(report.audio, plan.audio);
  const allSubtitles = select(report.subtitles, plan.subtitles);
  const replaced = new Set(plan.audio.filter((op) => op.op === "replace_aac" || op.op === "replace_downmix").map((op) => op.index));
  const seenCopy = new Set<number>();
  const copiedAudio = plan.audio.length === 0
    ? allAudio
    : plan.audio
        .filter((op) => {
          if ((op.op !== "keep" && op.op !== "add_downmix") || replaced.has(op.index) || seenCopy.has(op.index)) return false;
          seenCopy.add(op.index);
          return true;
        })
        .map((op) => allAudio.find((track) => track.index === op.index))
        .filter((track): track is NonNullable<typeof track> => Boolean(track));
  const generatedBitrateBps = conservative ? 128_000 : 160_000;
  const generatedAudio = plan.audio
    .filter((op): op is Extract<ExecutablePlan["audio"][number], { op: "add_downmix" | "replace_downmix" | "replace_aac" }> =>
      op.op === "add_downmix" || op.op === "replace_downmix" || op.op === "replace_aac")
    .map((op, i) => {
      const source = allAudio.find((track) => track.index === op.index);
      const channels = op.op === "replace_aac" ? source?.channels ?? 2 : op.channels;
      return {
        index: -(i + 1),
        language: source?.language || "und",
        channels,
        codec: "aac",
        title: "",
        untagged: !source?.language || source.language === "und",
        commentary: false,
        bitrateBps: generatedBitrateBps,
      };
    });
  const keptSubtitles = plan.subtitles.length === 0
    ? allSubtitles
    : plan.subtitles
        .filter((op) => op.op === "keep")
        .map((op) => allSubtitles.find((track) => track.index === op.index))
        .filter((track): track is NonNullable<typeof track> => Boolean(track));
  return { ...report, audio: [...copiedAudio, ...generatedAudio], subtitles: keptSubtitles };
}

function needsMux(plan: ExecutablePlan, source: string): boolean {
  return Boolean(plan.remuxInput && !isIsoPath(source))
    || plan.audio.some((op) => op.op !== "keep" || keepWritesLanguage(op))
    || plan.subtitles.some((op) => op.op !== "keep" || keepWritesLanguage(op));
}

function needsTrackSelection(plan: ExecutablePlan): boolean {
  return plan.audio.some((op) => op.op === "remove" || op.op === "replace_aac" || op.op === "replace_downmix" || keepWritesLanguage(op)) ||
    plan.subtitles.some((op) => op.op === "remove" || keepWritesLanguage(op));
}

export class CancelledError extends Error {
  constructor() {
    super("The job was cancelled.");
    this.name = "CancelledError";
  }
}

export function muxArgs(source: string, dest: string, suggestion: Suggestion, stereo?: string): string[] {
  return muxPlanArgs(source, dest, planFromSuggestion(suggestion), stereo ? [{ path: stereo, language: "und" }] : []);
}

type MkvmergeTrackIds = {
  audio: ReadonlyMap<number, number>;
  subtitles: ReadonlyMap<number, number>;
};

export type AudioExtra = { path: string; language: string };
export type SubtitleExtra = { path: string; language: string; index: number };

export function muxPlanArgs(
  source: string,
  dest: string,
  plan: ExecutablePlan,
  extras: AudioExtra[] = [],
  trackIds?: MkvmergeTrackIds,
  subtitleExtras: SubtitleExtra[] = [],
): string[] {
  const keepAudio = plan.audio.filter((op) => op.op === "keep" || op.op === "add_downmix").map((op) => op.index);
  const replaced = new Set(plan.audio.filter((op) => op.op === "replace_aac" || op.op === "replace_downmix").map((op) => op.index));
  const audio = keepAudio.filter((index) => !replaced.has(index)).map((index) => trackId(trackIds?.audio, index, "audio"));
  const keepSubs = plan.subtitles
    .filter((op) => op.op === "keep")
    .map((op) => trackId(trackIds?.subtitles, op.index, "subtitle"));
  const editsAudio = plan.audio.some((op) => op.op === "remove" || op.op === "replace_aac" || op.op === "replace_downmix");
  const editsSubtitles = plan.subtitles.some((op) => op.op === "remove");
  const args = ["-o", dest];
  if (editsAudio && audio.length) args.push("--audio-tracks", [...new Set(audio)].join(","));
  else if (editsAudio) args.push("--no-audio");
  if (editsSubtitles && keepSubs.length) args.push("--subtitle-tracks", keepSubs.join(","));
  else if (editsSubtitles) args.push("--no-subtitles");
  for (const op of plan.audio) {
    if (op.op === "keep" && keepWritesLanguage(op) && op.language) {
      args.push("--language", `${trackId(trackIds?.audio, op.index, "audio")}:${op.language}`);
    }
  }
  for (const op of plan.subtitles) {
    if (op.op === "keep" && keepWritesLanguage(op) && op.language) {
      args.push("--language", `${trackId(trackIds?.subtitles, op.index, "subtitle")}:${op.language}`);
    }
  }
  args.push(source);
  for (const extra of extras) {
    taggedExtraArgs(args, extra);
  }
  for (const extra of subtitleExtras) {
    taggedExtraArgs(args, extra);
  }
  return args;
}

function taggedExtraArgs(args: string[], extra: { path: string; language: string }): void {
  if (extra.language && extra.language !== "und") args.push("--language", `0:${extra.language}`);
  args.push(extra.path);
}

function planWithoutExtractedSubtitles(plan: ExecutablePlan, extracted: SubtitleExtra[]): ExecutablePlan {
  if (extracted.length === 0) return plan;
  const indexes = new Set(extracted.map((extra) => extra.index));
  return {
    ...plan,
    subtitles: plan.subtitles.map((op) => (indexes.has(op.index) ? { op: "remove" as const, index: op.index } : op)),
  };
}

function trackId(ids: ReadonlyMap<number, number> | undefined, ffprobeIndex: number, kind: "audio" | "subtitle"): number {
  if (!ids) return ffprobeIndex;
  const id = ids.get(ffprobeIndex);
  if (id == null) throw new Error(`mkvmerge could not match the planned ${kind} track.`);
  return id;
}

async function identifyMkvmergeTrackIds(
  mkvmerge: string,
  source: string,
  report: InspectionReport,
): Promise<MkvmergeTrackIds> {
  try {
    const { stdout } = await execFileAsync(mkvmerge, ["-J", source], { maxBuffer: 1024 * 512, env: toolLocaleEnv() });
    const identified = JSON.parse(stdout) as { tracks?: Array<{ id?: unknown; type?: unknown }> };
    const tracks = Array.isArray(identified.tracks) ? identified.tracks : [];
    const ids = (type: "audio" | "subtitles") => tracks
      .filter((track) => track.type === type && Number.isSafeInteger(track.id))
      .map((track) => Number(track.id));
    return {
      audio: trackIdsByOrder(report.audio, ids("audio")),
      subtitles: trackIdsByOrder(report.subtitles, ids("subtitles")),
    };
  } catch (error) {
    const err = error as { message?: string; stderr?: string; stdout?: string };
    if (err.message?.includes("Unexpected end of JSON") || err.message?.includes("Unexpected token")) {
      // Older mkvmerge wrappers can emit no JSON for identify. Fall back to the
      // normal Matroska ordering: video, audio, then subtitles.
      return {
        audio: new Map(report.audio.map((track, index) => [track.index, index + 1] as const)),
        subtitles: new Map(report.subtitles.map((track, index) => [track.index, index + 1 + report.audio.length] as const)),
      };
    }
    throw new Error(formatToolError(mkvmerge, { message: err.message, stderr: err.stderr, stdout: err.stdout }));
  }
}

function trackIdsByOrder(tracks: Array<{ index: number }>, mkvmergeIds: number[]): ReadonlyMap<number, number> {
  return new Map(tracks.flatMap((track, index) => {
    const id = mkvmergeIds[index];
    return id == null ? [] : [[track.index, id] as const];
  }));
}

export async function assertReviewCapacity(
  reviewDir: string,
  requiredBytes: number,
  capacity: CapacityProbe = availableBytes,
): Promise<void> {
  const freeBytes = await capacity(reviewDir);
  if (freeBytes >= requiredBytes) return;
  const needGb = (requiredBytes / 1024 ** 3).toFixed(1);
  const freeGb = (freeBytes / 1024 ** 3).toFixed(1);
  throw new Error(`The review volume has ${freeGb} GB of free space, but this job needs about ${needGb} GB.`);
}

async function availableBytes(path: string): Promise<number> {
  const info = await statfs(path);
  return Number(info.bavail) * Number(info.bsize);
}

export function optimizeSteps(sourcePath: string, plan: ExecutablePlan): Array<"iso_remux" | "mux" | "encode"> {
  const steps: Array<"iso_remux" | "mux" | "encode"> = [];
  if (isIsoPath(sourcePath)) steps.push("iso_remux");
  if (!directSelection(sourcePath, plan) && needsMux(plan, sourcePath)) {
    steps.push("mux");
  }
  if (planHasVideoTranscode(plan)) steps.push("encode");
  return steps;
}

export function isBlurayIso(path: string): boolean {
  return /bdmv|br-disk|bd-disk|bluray|blu-ray/i.test(path);
}

export function isoDemuxArgs(source: string, force?: "bluray" | "plain"): string[] {
  if (force === "plain") return ["-i", source];
  if (force === "bluray" || isBlurayIso(source)) return ["-i", `bluray:${source}`];
  return ["-i", source];
}

export function isoInputAttempts(source: string): string[][] {
  const bluray = ["-i", `bluray:${source}`];
  const blurayFmt = ["-f", "bluray", "-i", source];
  const plain = ["-i", source];
  const playlists = [0, 1].map((n) => ["-playlist", String(n), "-i", `bluray:${source}`]);
  // A raw `-i disc.iso` on BR-DISK is often misread as a lone AC3 stream and has no video to map.
  if (isBlurayIso(source)) return [bluray, ...playlists, blurayFmt];
  return [plain, bluray, ...playlists];
}

export function isoRemuxIsShort(expectedSec: number, actualSec: number): boolean {
  if (!(actualSec > 1)) return true;
  if (actualSec < 60) return true;
  // A raw ISO probe can report millions of seconds of dummy AC3. Do not reject a feature-length remux against that.
  if (!(expectedSec > 120) || expectedSec > MAX_FEATURE_SEC) return false;
  return actualSec < expectedSec * 0.5;
}

export function isoCopyMaps(report?: InspectionReport): string[] {
  const audio = (report?.audio ?? []).filter((track) => track.channels > 0);
  const subs = report?.subtitles ?? [];
  if ((report?.width ?? 0) >= 16 && audio.length > 0) {
    const maps = ["-map", "0:v:0?"];
    for (const track of audio) maps.push("-map", `0:${track.index}?`);
    for (const track of subs) maps.push("-map", `0:${track.index}?`);
    return maps;
  }
  // A raw `-i disc.iso` is often misread as a lone AC3 stream. Optional maps let that attempt
  // fail closed without "0:v:0 matches no streams", then the bluray: input can copy the feature.
  return ["-map", "0:v:0?", "-map", "0:a:0?", "-map", "0:a?"];
}

export function isoRemuxArgs(source: string, dest: string, _plan?: ExecutablePlan, report?: InspectionReport): string[] {
  return isoRemuxArgSets(source, dest, report)[0] ?? [];
}

export function isoRemuxInputs(source: string, report?: InspectionReport): string[][] {
  const preferred = report?.isoPlaylist != null
    ? [["-playlist", String(report.isoPlaylist), "-i", `bluray:${source}`]]
    : [];
  const rest = isoInputAttempts(source).filter((args) => JSON.stringify(args) !== JSON.stringify(preferred[0]));
  return [...preferred, ...rest];
}

export function isoRemuxLanguageArgs(report?: InspectionReport): string[] {
  const args: string[] = [];
  const audio = (report?.audio ?? []).filter((track) => track.channels > 0 && track.language && track.language !== "und");
  const subs = (report?.subtitles ?? []).filter((track) => track.language && track.language !== "und");
  audio.forEach((track, i) => {
    args.push(`-metadata:s:a:${i}`, `language=${track.language}`);
  });
  subs.forEach((track, i) => {
    args.push(`-metadata:s:s:${i}`, `language=${track.language}`);
  });
  return args;
}

export function isoMapVariants(report?: InspectionReport): string[][] {
  return [
    isoCopyMaps(report),
    ["-map", "0:v:0?", "-map", "0:a:0?"],
    ["-map", "0:v:0?", "-map", "0:a?"],
  ];
}

export function isoRemuxArgSets(source: string, dest: string, report?: InspectionReport): string[][] {
  const head = [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-nostats",
    "-progress",
    "pipe:1",
    "-y",
    "-fflags",
    "+genpts+discardcorrupt",
    "-max_error_rate",
    "1",
    "-analyzeduration",
    "100M",
    "-probesize",
    "100M",
  ];
  const sets: string[][] = [];
  for (const input of isoRemuxInputs(source, report)) {
    for (const maps of isoMapVariants(report)) {
      sets.push([...head, ...input, ...maps, ...isoRemuxLanguageArgs(report), "-c", "copy", dest]);
    }
  }
  return sets;
}

async function remuxIso(
  ffmpeg: string,
  ffprobe: string,
  source: string,
  dest: string,
  report: InspectionReport,
  progress?: { onTime?: (sec: number) => void; onLog?: (text: string) => void; isCancelled?: () => boolean },
): Promise<void> {
  let lastError: unknown;
  for (const args of isoRemuxArgSets(source, dest, report)) {
    try {
      await run(ffmpeg, args, {
        onLog: progress?.onLog,
        onChunk: (text) => {
          const sec = parseFfmpegProgress(text);
          if (sec != null) progress?.onTime?.(sec);
        },
        isCancelled: progress?.isCancelled,
      });
      const remuxed = await probeOutput(ffprobe, dest).catch(() => null);
      if (!remuxed || isoRemuxIsShort(report.durationSec, remuxed.durationSec)) {
        await removeReviewArtifact(dest);
        const minutes = Math.max(1, Math.round((remuxed?.durationSec ?? 0) / 60));
        const listed = Math.max(1, Math.round(report.durationSec / 60));
        lastError = new Error(
          `The remuxed file is ${minutes} minutes; the disc listing was ${listed} minutes. ffmpeg likely copied a short title instead of the feature.`,
        );
        continue;
      }
      return;
    } catch (error) {
      lastError = error;
      await removeReviewArtifact(dest);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("ffmpeg could not remux this disc image into a Matroska file.");
}

export function audioAacArgs(
  source: string,
  dest: string,
  index: number,
  channels: number,
  bitrate: string,
  language = "und",
): string[] {
  return [...extractionInput(source), ...aacOutput(dest, index, channels, bitrate, language)];
}

function extractionInput(source: string): string[] {
  return ["-hide_banner", "-nostdin", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-y", "-vn", "-i", source];
}

function aacOutput(dest: string, index: number, channels: number, bitrate: string, language: string): string[] {
  const args = [
    "-map",
    `0:${index}`,
    "-ac",
    String(channels),
    "-c:a",
    "aac",
    "-b:a",
    bitrate,
  ];
  if (language && language !== "und") args.push("-metadata:s:a:0", `language=${language}`);
  args.push(dest);
  return args;
}

const BANNER = /^(ffmpeg version|copyright|built with|configuration:|libav)/i;

export function formatToolError(bin: string, error: { message?: string; stderr?: string | Buffer; stdout?: string | Buffer }): string {
  const output = `${String(error.stderr ?? "")}\n${String(error.stdout ?? "")}`.trim();
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !BANNER.test(line));
  const useful =
    lines.find((line) => /error|cannot|failed|invalid|not found|no nvenc|unknown encoder/i.test(line)) ??
    lines.at(-1) ??
    (error.message && !BANNER.test(error.message) ? error.message : null) ??
    "The tool exited without a useful message.";
  return `${bin} failed. ${useful}`;
}

// NVDEC on Turing+ (including Ada) actually decodes these. MPEG-4 Part 2 and friends stay on the CPU so the encode still runs.
const NVDEC_CODECS = new Set(["av1", "h264", "hevc", "mjpeg", "mpeg1video", "mpeg2video", "vc1", "vp8", "vp9"]);
const VAAPI_DECODE_CODECS = new Set(["av1", "h264", "hevc", "mjpeg", "mpeg1video", "mpeg2video", "vc1", "vp8", "vp9"]);
const VIDEOTOOLBOX_DECODE_CODECS = new Set(["av1", "h264", "hevc", "mpeg2video", "prores", "prores_ks", "vp9"]);

// Quick Sync, VAAPI, NVDEC, and VideoToolbox decode H.264 High, not High 10.
// Quick Sync aborts with "Error querying IO surface: unsupported" and does not fall back.
// VAAPI and NVDEC refuse the profile, then the hardware scale filter fails.
function hardwareDecoderFits(codec: string, bitDepth: number): boolean {
  return codec.toLowerCase() !== "h264" || bitDepth <= 8;
}

function usesNvdec(backend: OptimizeRequest["backend"], codec: string, bitDepth: number): boolean {
  return backend === "cuda" && NVDEC_CODECS.has(codec.toLowerCase()) && hardwareDecoderFits(codec, bitDepth);
}

function usesVaapiDecode(backend: OptimizeRequest["backend"], codec: string, bitDepth: number): boolean {
  return backend === "vaapi" && VAAPI_DECODE_CODECS.has(codec.toLowerCase()) && hardwareDecoderFits(codec, bitDepth);
}

function usesVideotoolboxDecode(backend: OptimizeRequest["backend"], codec: string, bitDepth: number): boolean {
  return backend === "videotoolbox" && VIDEOTOOLBOX_DECODE_CODECS.has(codec.toLowerCase()) && hardwareDecoderFits(codec, bitDepth);
}

function usesQsvDecode(qsv: boolean, codec: string, bitDepth: number): boolean {
  return qsv && VAAPI_DECODE_CODECS.has(codec.toLowerCase()) && hardwareDecoderFits(codec, bitDepth);
}

function cudaVideoFilter(downscale: boolean, tenBit: boolean): string {
  const hw = tenBit ? "p010" : "nv12";
  const sw = tenBit ? "p010le" : "nv12";
  const scale = downscale ? `scale_cuda=w=1920:h=1080:format=${hw}` : `scale_cuda=format=${hw}`;
  // ffmpeg 7 rebuilds the CUDA graph when H.264 VUI color tags arrive after the first frames.
  // hwdownload gives scaler_out a software format; leaving frames on the GPU fails with ENOSYS.
  return `${scale},hwdownload,format=${sw}`;
}

function qsvVideoFilter(downscale: boolean, tenBit: boolean): string {
  const format = tenBit ? "p010le" : "nv12";
  return downscale ? `vpp_qsv=w=1920:h=1080:format=${format}` : `vpp_qsv=format=${format}`;
}

function videoEncoder(backend: OptimizeRequest["backend"], codec: "hevc" | "av1", qsv = false): string {
  if (qsv) return codec === "av1" ? "av1_qsv" : "hevc_qsv";
  if (codec === "av1") {
    if (backend === "vaapi") return "av1_vaapi";
    if (backend === "videotoolbox") return "av1_videotoolbox";
    return "av1_nvenc";
  }
  if (backend === "vaapi") return "hevc_vaapi";
  if (backend === "videotoolbox") return "hevc_videotoolbox";
  return "hevc_nvenc";
}

/** Map NVENC/VAAPI quality (lower is better, ~18-28) to VideoToolbox -q:v (higher is better, 1-100). */
export function videotoolboxQuality(cq: number): number {
  return Math.max(1, Math.min(100, Math.round(100 - cq * 1.5)));
}

export function encodeArgs(source: string, dest: string, req: OptimizeRequest): string[] {
  const plan = req.plan ?? (req.suggestion ? planFromSuggestion(req.suggestion) : undefined);
  const video = plan?.video;
  const codec = video && video.kind !== "copy" ? video.codec : req.target;
  const qsv = Boolean(req.qsv);
  const encoder = videoEncoder(req.backend, codec, qsv);
  const tenBit = (video && video.kind !== "copy" ? video.bitDepth : req.report.bitDepth) >= 10;
  const downscale = video?.kind !== "copy" && Boolean(video?.downscale1080p);
  const sourceBitDepth = req.report.bitDepth;
  const nvdec = usesNvdec(req.backend, req.report.videoCodec, sourceBitDepth);
  const vaapiDecode = !qsv && usesVaapiDecode(req.backend, req.report.videoCodec, sourceBitDepth);
  const qsvDecode = usesQsvDecode(qsv, req.report.videoCodec, sourceBitDepth);
  const videotoolboxDecode = usesVideotoolboxDecode(req.backend, req.report.videoCodec, sourceBitDepth);
  const args = ["-hide_banner", "-nostdin", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-y"];
  if (qsv) {
    const device = req.vaapiDevice || "/dev/dri/renderD128";
    args.push("-qsv_device", device);
    if (qsvDecode) {
      args.push("-hwaccel", "qsv", "-hwaccel_output_format", "qsv");
    }
  } else if (req.backend === "vaapi") {
    const device = req.vaapiDevice || "/dev/dri/renderD128";
    args.push("-init_hw_device", `vaapi=va:${device}`, "-filter_hw_device", "va");
    if (vaapiDecode) {
      // hwaccel flags must precede -i or ffmpeg still decodes on the CPU, then hwupload.
      args.push("-hwaccel", "vaapi", "-hwaccel_device", "va", "-hwaccel_output_format", "vaapi");
    }
  } else if (nvdec) {
    // hwaccel flags must precede -i or ffmpeg still decodes on the CPU.
    args.push("-hwaccel", "cuda", "-hwaccel_output_format", "cuda");
  } else if (videotoolboxDecode) {
    args.push("-hwaccel", "videotoolbox");
  }
  if (nvdec || vaapiDecode || qsvDecode) {
    // WEB-DLs can change SPS mid-file. Reinit of a CUDA/VAAPI graph fails with "Error reinitializing filters".
    // Input option: after -i ffmpeg applies it to the output file.
    args.push("-reinit_filter:v", "0");
  }
  const videoMap = req.report.videoIndex == null ? "0:v:0" : `0:${req.report.videoIndex}`;
  args.push("-i", source, "-map", videoMap);
  const directTrackArgs = req.mapSelectedTracks && plan
    ? singlePassTrackArgs(plan, req.report, req.conservative)
    : null;
  if (directTrackArgs) {
    args.push(...directTrackArgs.maps, "-map_chapters", "0");
  } else if (req.mapSelectedTracks) {
    for (const track of [...req.report.audio, ...req.report.subtitles]) args.push("-map", `0:${track.index}`);
    args.push("-map_chapters", "0");
  } else {
    args.push("-map", "0:a?", "-map", "0:s?");
  }
  args.push("-map", "0:t?");
  const sd = req.report.height > 0 && req.report.height <= 576;
  if (sd) {
    // A DVD transfer can report 20 fps while individual frames last 33 or 50 ms.
    // Keep the input clock so the encoder can represent both intervals.
    args.push("-fps_mode:v", "passthrough", "-enc_time_base:v", "demux");
  }
  const needsDepthOrScale = downscale || tenBit !== (sourceBitDepth >= 10);
  if (qsv) {
    const format = tenBit ? "p010le" : "nv12";
    if (qsvDecode) {
      // Omit vpp_qsv when resolution and bit depth already match so frames stay zero-copy on QSV.
      if (needsDepthOrScale) {
        args.push("-vf", qsvVideoFilter(downscale, tenBit));
      }
    } else {
      const filters = [`format=${format}`, "hwupload=extra_hw_frames=64"];
      if (downscale) filters.push(qsvVideoFilter(true, tenBit));
      args.push("-vf", filters.join(","));
    }
  } else if (req.backend === "vaapi") {
    const format = tenBit ? "p010" : "nv12";
    if (vaapiDecode) {
      args.push("-vf", downscale ? `scale_vaapi=w=1920:h=1080:format=${format}` : `scale_vaapi=format=${format}`);
    } else {
      const filters = [`format=${format}`, "hwupload=extra_hw_frames=64"];
      if (downscale) filters.push("scale_vaapi=w=1920:h=1080");
      args.push("-vf", filters.join(","));
    }
  } else if (nvdec) {
    // Keep NVDEC -> NVENC zero-copy in VRAM unless scaling or bit-depth conversion needs scale_cuda.
    if (needsDepthOrScale) {
      args.push("-vf", cudaVideoFilter(downscale, tenBit));
    }
  } else if (downscale) {
    args.push("-vf", "scale=1920:1080");
  }
  args.push("-c:v", encoder);
  if (req.backend === "videotoolbox") {
    // allow_sw=0 fails closed if the media engine is missing instead of a CPU encode.
    args.push("-allow_sw", "0", "-realtime", "0");
    if (codec !== "av1") args.push("-tag:v", "hvc1");
  }
  if (tenBit && codec !== "av1") args.push("-profile:v", "main10");
  if (video?.kind === "quality") {
    if (qsv) args.push("-global_quality", String(video.quality));
    else if (req.backend === "vaapi") args.push("-qp", String(video.quality));
    else if (req.backend === "videotoolbox") args.push("-q:v", String(videotoolboxQuality(video.quality)));
    else args.push("-cq", String(video.quality), "-rc", "vbr");
  } else {
    args.push(...sizeModeRateControl(req.backend, String(nvencBitrate(req, video)), qsv));
  }
  if (req.backend === "videotoolbox") args.push("-pix_fmt", tenBit ? "p010le" : "nv12");
  else if (req.backend !== "vaapi" && !nvdec && !qsv) args.push("-pix_fmt", tenBit ? "p010le" : "yuv420p");
  if (directTrackArgs) {
    args.push(...directTrackArgs.codecs, dest);
  } else {
    args.push("-c:a", "copy", ...subtitleEncodeArgs(req.report), dest);
  }
  return args;
}

function singlePassTrackArgs(
  plan: ExecutablePlan,
  report: InspectionReport,
  conservative: boolean,
): { maps: string[]; codecs: string[] } {
  const maps: string[] = [];
  const codecs: string[] = [];
  const replaced = new Set(plan.audio.filter((op) => op.op === "replace_aac" || op.op === "replace_downmix").map((op) => op.index));
  const bitrate = conservative ? "128k" : "160k";
  if (plan.audio.length === 0) {
    maps.push("-map", "0:a?");
    codecs.push("-c:a", "copy");
  } else {
    let outAudio = 0;
    const seenCopy = new Set<number>();
    for (const op of plan.audio) {
      if ((op.op !== "keep" && op.op !== "add_downmix") || replaced.has(op.index) || seenCopy.has(op.index)) continue;
      seenCopy.add(op.index);
      maps.push("-map", `0:${op.index}`);
      codecs.push(`-c:a:${outAudio}`, "copy");
      if (op.op === "keep" && keepWritesLanguage(op) && op.language) {
        codecs.push(`-metadata:s:a:${outAudio}`, `language=${op.language}`);
      }
      outAudio += 1;
    }
    for (const op of plan.audio) {
      if (op.op !== "add_downmix" && op.op !== "replace_downmix" && op.op !== "replace_aac") continue;
      const source = report.audio.find((track) => track.index === op.index);
      const channels = op.op === "replace_aac" ? source?.channels ?? 2 : op.channels;
      const language = source?.language || "und";
      maps.push("-map", `0:${op.index}`);
      codecs.push(`-c:a:${outAudio}`, "aac", `-ac:a:${outAudio}`, String(channels), `-b:a:${outAudio}`, bitrate);
      if (language && language !== "und") {
        codecs.push(`-metadata:s:a:${outAudio}`, `language=${language}`);
      }
      outAudio += 1;
    }
  }
  if (plan.subtitles.length === 0) {
    maps.push("-map", "0:s?");
    codecs.push(...subtitleEncodeArgs(report));
  } else {
    let outSub = 0;
    for (const op of plan.subtitles) {
      if (op.op !== "keep") continue;
      const track = report.subtitles.find((item) => item.index === op.index);
      maps.push("-map", `0:${op.index}`);
      codecs.push(`-c:s:${outSub}`, track && convertsToSubRip(track.codec) ? "srt" : "copy");
      if (keepWritesLanguage(op) && op.language) {
        codecs.push(`-metadata:s:s:${outSub}`, `language=${op.language}`);
      }
      outSub += 1;
    }
  }
  return { maps, codecs };
}

const TEXT_SUBTITLE_CODECS = new Set([
  "mov_text",
  "eia_608",
  "eia_608_closed_captions",
  "webvtt",
  "subrip",
  "srt",
  "ass",
  "ssa",
  "text",
  "ttxt",
]);

export function isTextSubtitleCodec(codec: string): boolean {
  return TEXT_SUBTITLE_CODECS.has(codec.toLowerCase().replace(/-/g, "_"));
}

export function subtitleEncodeArgs(report: InspectionReport): string[] {
  const converts = report.subtitles.map((track) => convertsToSubRip(track.codec));
  if (converts.length === 0 || converts.every((convert) => !convert)) return ["-c:s", "copy"];
  if (converts.every(Boolean)) return ["-c:s", "srt"];
  return converts.flatMap((convert, index) => ["-c:s:" + String(index), convert ? "srt" : "copy"]);
}

function sizeModeRateControl(backend: OptimizeRequest["backend"], bitrate: string, qsv = false): string[] {
  const bufsize = String(Number(bitrate) * 2);
  if (qsv || backend === "videotoolbox") {
    return ["-b:v", bitrate, "-maxrate", bitrate, "-bufsize", bufsize];
  }
  if (backend === "vaapi") {
    return ["-rc_mode", "CBR", "-b:v", bitrate, "-maxrate", bitrate, "-bufsize", bufsize];
  }
  return ["-preset", "p3", "-rc", "cbr", "-multipass", "disabled", "-rc-lookahead", "16", "-b:v", bitrate, "-maxrate", bitrate, "-bufsize", bufsize];
}

export function nvencBitrate(req: OptimizeRequest, video: ExecutablePlan["video"] | undefined): number {
  const durationSec = req.report.durationSec;
  if (!(durationSec > 1)) {
    throw new Error("Cannot pick a bitrate from the target file size because the file has no duration.");
  }
  const hours = durationSec / 3600;
  const targetBytes = video?.kind === "size"
    ? video.targetBytes
    : (req.suggestion?.after.sizePerHourGb ?? 2.5) * hours * 1024 ** 3;
  const codec = video && video.kind !== "copy" ? video.codec : req.target;
  return videoBitrateForTarget({
    targetBytes,
    durationSec,
    audioBitrateBps: copiedTrackBitrate(req.report, durationSec),
    codec: codec === "av1" ? "av1" : "hevc",
  });
}

export function parseFfmpegProgress(text: string): number | null {
  const us = [...text.matchAll(/out_time_us=(\d+)/g)].pop();
  if (us) return Number(us[1]) / 1_000_000;
  // ffmpeg's out_time_ms is microseconds despite the name.
  const ms = [...text.matchAll(/out_time_ms=(\d+)/g)].pop();
  if (ms) return Number(ms[1]) / 1_000_000;
  const clock = [...text.matchAll(/out_time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].pop();
  if (clock) return Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
  return null;
}

export function parseMkvmergeProgress(text: string): number | null {
  const match = [...text.matchAll(/Progress:\s*(\d+(?:\.\d+)?)%/g)].pop();
  return match ? Math.min(1, Number(match[1]) / 100) : null;
}

export function scaleProgress(start: number, end: number, ratio: number): number {
  const r = Math.min(1, Math.max(0, ratio));
  return start + (end - start) * r;
}

function progressEmitter(
  onPhase?: (phase: "muxing" | "creating_stereo" | "transcoding" | "finishing", progress: number) => void,
): (phase: "muxing" | "creating_stereo" | "transcoding" | "finishing", progress: number) => void {
  let lastValue = -1;
  let lastAt = 0;
  return (phase, progress) => {
    const now = Date.now();
    if (progress < lastValue + 0.002 && now - lastAt < 400) return;
    lastValue = progress;
    lastAt = now;
    onPhase?.(phase, progress);
  };
}

async function run(
  bin: string,
  args: string[],
  opts?: {
    onPacketData?: (text: string) => void;
    onChunk?: (text: string) => void;
    onLog?: (text: string) => void;
    isCancelled?: () => boolean;
    successfulExitCodes?: readonly number[];
  },
): Promise<void> {
  if (!opts?.onPacketData && !opts?.onChunk && !opts?.isCancelled) {
    try {
      await execFileAsync(bin, args, { timeout: 0, maxBuffer: 2 * 1024 * 1024, env: toolLocaleEnv() });
      return;
    } catch (error) {
      const err = error as { message?: string; stderr?: string; stdout?: string };
      throw new Error(formatToolError(bin, { message: err.message, stderr: err.stderr, stdout: err.stdout }));
    }
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env: toolLocaleEnv() });
    let stdout = "";
    let stderr = "";
    const onCancel = setInterval(() => {
      if (opts.isCancelled?.()) child.kill("SIGTERM");
    }, 400);
    child.stdout.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      if (opts.onPacketData) return opts.onPacketData(text);
      stdout = (stdout + text).slice(-2_000_000);
      opts.onLog?.(text);
      opts.onChunk?.(text);
    });
    child.stderr.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      stderr = (stderr + text).slice(-2_000_000);
      opts.onLog?.(text);
    });
    child.on("error", (error) => {
      clearInterval(onCancel);
      reject(new Error(formatToolError(bin, { message: error.message, stderr, stdout })));
    });
    child.on("close", (code) => {
      clearInterval(onCancel);
      if (opts.isCancelled?.()) {
        reject(new CancelledError());
        return;
      }
      if (opts.onPacketData && stderr.trim()) {
        reject(new Error(`Polisharr could not measure audio. ${stderr.trim().slice(-500)}`));
        return;
      }
      if ((opts.successfulExitCodes ?? [0]).includes(code ?? -1)) resolve();
      else reject(new Error(formatToolError(bin, { stderr, stdout })));
    });
  });
}

export async function probeOutput(ffprobe: string, path: string): Promise<InspectionReport> {
  const { stdout } = await execFileAsync(ffprobe, ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", path], {
    maxBuffer: 1024 * 512,
    env: toolLocaleEnv(),
  });
  const size = (await stat(path)).size;
  return parseFfprobe(path, size, JSON.parse(stdout) as Record<string, unknown>);
}


