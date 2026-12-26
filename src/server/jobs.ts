import { StageTimer, readStageTimes } from "./stage-timing.ts";
import { notifyPlayers } from "./notify.ts";
import { isInspectionReport } from "./execution-input.ts";
import { bindPlanInput, planInputMatches, PLAN_INPUT_CHANGED } from "./plan-input.ts";
import { unsafeReviewPath } from "./library-sync.ts";
import { extname } from "node:path";
import { subtitleTrackLabel } from "./tracks.ts";
import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import type { Store } from "./store.ts";
import type { HardwareInfo, InspectionReport, Job, JobPhase, ReviewCompareFrame, ReviewItem, Settings, Suggestion } from "./types.ts";
import { isTruncatedSourceError } from "./inspect.ts";
import type { AlertSink } from "./alerts.ts";
import { displayTitle } from "./titles.ts";
import type { Optimizer } from "./optimize.ts";
import { CHANGED_COPY, remoteOutputPath, reviewFileRevision, UNSAFE_COPY, verifiedCopy } from "./review-files.ts";
import { assertOutputIntegrity, probeOutput, CancelledError, optimizeSteps, peakReviewBytes, cleanReviewLeftovers, deleteMediaFile, isExecutablePlan, planFromSuggestion, removeReviewArtifact, resolvePlan } from "./optimize.ts";
import { aggressiveTargetBytes, missedOutputTarget } from "./size-budget.ts";
import {
  classifyInterruptedKeep,
  ENCODE_AGAIN_JOB_GONE,
  isSourceChangedError,
  KEEP_ALREADY_WAITING,
  KEEP_INTERRUPTED,
  LIBRARY_SOURCE_GONE,
  MISSING_REVISION,
  REPLACEMENT_STARTED,
  SIDECAR_GONE,
  SOURCE_CHANGED,
  WAITING_TO_REPLACE,
} from "./review-recovery.ts";
import { clearStagedBackup, promote, promotedPath, recoverStagedReplace, stagedBackupPath, type PromoteInput, type PromoteResult } from "./promote.ts";
import { assignProfile, PROFILE_NAMES } from "./arr-profiles.ts";
import {
  RETIRED_PRESET,
  usesRetiredPreset,
  effectiveWriteMode,
  houseVideoTarget,
  PLAYBACK_REPLACEMENT_PREFLIGHT_MS,
  profileAssignmentEligible,
  type ExecutablePlan,
  type LibraryItem,
  type ReplacementOrigin,
  type VideoTarget,
  type WriteMode,
} from "./types.ts";
import { isoInspectionLooksStale, normalizeInspection } from "./inspect.ts";
import { refreshAndRenameArr } from "./arr.ts";
import { encodeNeedFromPlan, isAnyOpenNode, LEASE_MS, nodeCanEncode, nodeIsOnline, pickOpenEncodeNode, type RemoteJobDocument } from "./cluster.ts";
import type { PreviewCoordinator } from "./review-previews.ts";
import { encodeApiLabel } from "./hardware.ts";
import { placeMethodSentence, removeUnfinishedCopy } from "./fs-copy.ts";
import { isArrSearchOnly } from "./arr-search.ts";
import {
  admitNodeWork,
  playbackHoldSentence,
  PLAYBACK_ALLOWED,
  type PlaybackDecision,
  type PlaybackFileTarget,
} from "./playback-policy.ts";
import {
  canonicalFilePath,
  filePathsEqual,
  isTrustedRevision,
  readFileRevision,
  readVerifiedFileRevision,
  revisionsMatch,
  revisionsMatchContent,
} from "./file-revision.ts";

function suggestedCodec(plan: ExecutablePlan, codec: VideoTarget): ExecutablePlan {
  if (plan.origin !== "bulk" || plan.video.kind !== "size" || plan.video.codec === codec) return plan;
  return {
    ...plan,
    video: { ...plan.video, codec, mustEncode: true },
    reasons: plan.reasons.map((reason) => reason.replace(/Re-encode to (HEVC|AV1)/, `Re-encode to ${codec.toUpperCase()}`)),
  };
}

export type EnqueueOptions = {
  runNow?: boolean;
  writeMode?: import("./types.ts").WriteMode;
  assignedNodeId?: string;
};

export type JobPlaybackGate = {
  nodeAdmission(nodeId: string): PlaybackDecision;
  blockedNodeIds(): string[];
  fileReplacement?(file: PlaybackFileTarget): PlaybackDecision;
  refreshReplacementPreflight?(): void;
};

export type KeepRequestResult =
  | { accepted: true; disposition: "started" | "waiting" }
  | { error: string; status: number };

export type KeepBulkResult = { accepted: number; skipped: number; started: number; waiting: number };

export type JobServiceOptions = {
  store: Store;
  optimizer: Optimizer;
  clock?: () => number;
  hardware: () => Promise<HardwareInfo>;
  tools: { ffmpeg: string; ffprobe: string; mkvmerge: string };
  decrypt: (packed: string) => string;
  fetch: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  reinspectChangedItem: (itemId: string, oldPath: string) => Promise<{ ok: true } | { ok: false; warning: string }>;
  inspectOne?: (itemId: string) => Promise<{ ok: true; report: InspectionReport } | { ok: false; warning: string }>;
  needsLanguageId?: (itemId: string) => boolean;
  queueLanguageId?: (itemId: string) => void;
  ensureLanguageId?: (itemId: string) => Promise<void>;
  promote?: (input: PromoteInput) => Promise<PromoteResult>;
  localNodeId?: () => string;
  playback?: JobPlaybackGate;
  previews?: PreviewCoordinator;
  alerts?: AlertSink;
};

export const SHARED_FILE_BUSY = "This file is already in the queue or Review. Another episode uses the same file.";

export class JobService {
  private running = new Set<string>();
  private cancelled = new Set<string>();
  private keepRunning = 0;
  private keepWaiters: Array<() => void> = [];
  private promoting = new Set<string>();
  private mutatingPaths = new Set<string>();
  private mutationWaiters: Array<() => void> = [];
  private dispatching = false;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private previews: PreviewCoordinator | undefined;

  constructor(private readonly opts: JobServiceOptions) {
    this.previews = opts.previews;
  }

  attachPreviews(previews: PreviewCoordinator): void {
    this.previews = previews;
  }

  isPathMutating(path: string): boolean {
    return this.mutatingPaths.has(canonicalFilePath(path));
  }

  start(): void {
    this.opts.store.recoverInterruptedJobs(this.now(), this.localNodeId());
    void this.recoverInterruptedKeeps().then(() => this.dispatchWaitingIntents());
    void this.tick();
    this.timer = setInterval(() => void this.tick(), 500);
  }

  private localNodeId(): string {
    return this.opts.localNodeId?.() ?? this.opts.store.localNodeId();
  }

  private reviewProvenance(job: Job): Pick<ReviewItem, "nodeName" | "encodeApi" | "gpuName" | "encodeMs"> {
    const node = this.opts.store.getNode(job.nodeId ?? job.assignedNodeId ?? "")
      ?? this.opts.store.getNode(this.localNodeId());
    return {
      nodeName: node?.name ?? null,
      encodeApi: encodeApiLabel(node?.hardware.backend),
      gpuName: node?.hardware.gpuName ?? null,
      encodeMs: job.startedAt != null ? Math.max(0, this.now() - job.startedAt) : null,
    };
  }

  assignedNodeId(override?: string): string | null {
    if (isAnyOpenNode(override)) return null;
    if (override) return override;
    const stored = this.opts.store.getSettings().defaultEncodeNodeId;
    if (isAnyOpenNode(stored)) return null;
    const local = this.localNodeId();
    if (stored && (this.opts.store.getNode(stored) || stored === local)) return stored;
    return local;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  enqueue(
    itemId: string,
    suggestion: Suggestion,
    runNowOrOpts: boolean | EnqueueOptions = false,
  ): { id: string } | { error: string; status: number } {
    const result = this.insertSuggestedJob(itemId, suggestion, runNowOrOpts);
    if ("id" in result) void this.tick();
    return result;
  }

  private insertSuggestedJob(
    itemId: string,
    suggestion: Suggestion,
    runNowOrOpts: boolean | EnqueueOptions = false,
  ): { id: string } | { error: string; status: number } {
    const item = this.opts.store.getItem(itemId);
    if (!item) return { error: "That title is not in the library.", status: 404 };
    const blocked = this.fileErrorBlock(item.path);
    if (blocked) return blocked;
    const busy = this.enqueueLock(item);
    if (busy) return busy;
    if (isArrSearchOnly(suggestion.actions)) {
      return {
        error: "This title needs a Radarr or Sonarr search, not an encode. Open the title page to confirm.",
        status: 400,
      };
    }
    const options = typeof runNowOrOpts === "boolean" ? { runNow: runNowOrOpts } : runNowOrOpts;
    const id = randomUUID();
    const locked = options.writeMode !== undefined;
    const settings = this.opts.store.getSettings();
    const writeMode = options.writeMode ?? settings.writeMode;
    const target = this.opts.store.videoTargetForItem(item) ?? houseVideoTarget(settings, item.type);
    const plan = suggestedCodec({ ...planFromSuggestion(suggestion, writeMode), writeModeLocked: locked }, target);
    let assignedNodeId = this.pinLeastLoadedNode(plan, this.assignedNodeId(options.assignedNodeId));
    if (assignedNodeId) {
      const incapable = this.rejectIncapableNode(assignedNodeId, plan);
      if (incapable && options.assignedNodeId) return incapable;
      if (incapable) assignedNodeId = this.pinLeastLoadedNode(plan, null);
    }
    this.opts.store.insertJob({
      id,
      itemId,
      suggestionId: suggestion.id,
      status: "queued",
      phase: "queued",
      progress: 0,
      error: null,
      warning: suggestion.warning,
      runNow: Boolean(options.runNow),
      createdAt: this.now(),
      writeMode,
      plan: bindPlanInput(plan, item, this.opts.store.getInspection(item.id)),
      assignedNodeId,
    });
    return { id };
  }

  enqueueCustom(
    itemId: string,
    plan: import("./types.ts").ExecutablePlan,
    runNowOrOpts: boolean | EnqueueOptions = false,
  ): { id: string } | { error: string; status: number } {
    const options = typeof runNowOrOpts === "boolean" ? { runNow: runNowOrOpts } : runNowOrOpts;
    const result = this.insertCustomJob(itemId, plan, options);
    if ("id" in result) void this.tick();
    return result;
  }

  private insertCustomJob(
    itemId: string,
    plan: ExecutablePlan,
    options: EnqueueOptions,
    retry?: ReviewItem,
  ): { id: string } | { error: string; status: number } {
    const item = this.opts.store.getItem(itemId);
    if (!item) return { error: "That title is not in the library.", status: 404 };
    const blocked = this.fileErrorBlock(item.path);
    if (blocked) return blocked;
    const busy = this.enqueueLock(item, retry?.id);
    if (busy) return busy;
    const assignedNodeId = this.pinLeastLoadedNode(plan, this.assignedNodeId(options.assignedNodeId));
    if (assignedNodeId) {
      const incapable = this.rejectIncapableNode(assignedNodeId, plan);
      if (incapable) return incapable;
    }
    const id = randomUUID();
    return this.opts.store.queueBatch(() => {
      if (retry && !this.opts.store.claimReviewDiscard(retry.id)) {
        return { error: REPLACEMENT_STARTED, status: 409 };
      }
      this.opts.store.insertJob({
        id,
        itemId,
        suggestionId: null,
        status: "queued",
        phase: "queued",
        progress: 0,
        error: null,
        warning: plan.warning,
        runNow: Boolean(options.runNow),
        createdAt: this.now(),
        writeMode: plan.writeMode,
        promoteError: null,
        plan: bindPlanInput(plan, item, this.opts.store.getInspection(item.id)),
        assignedNodeId,
      });
      this.dismissOpenSuggestionsForItem(item);
      return { id };
    });
  }

  enqueueSuggestions(
    ids: Array<string | null>,
    options: { assignedNodeId?: string; limit?: number } = {},
  ): { queued: number; skipped: number } {
    let queued = 0;
    let skipped = 0;
    this.opts.store.queueBatch(() => {
      for (const id of ids) {
        // Count successful jobs so a busy file does not consume a spot in Queue next 10.
        if (options.limit !== undefined && queued >= options.limit) break;
        const suggestion = id ? this.opts.store.getSuggestion(id) : undefined;
        if (!suggestion || suggestion.dismissed) {
          skipped += 1;
          continue;
        }
        const result = this.insertSuggestedJob(suggestion.itemId, suggestion, { assignedNodeId: options.assignedNodeId });
        if ("id" in result) queued += 1;
        else skipped += 1;
      }
    });
    if (queued) void this.tick();
    return { queued, skipped };
  }

  reassign(id: string, nodeId: string): { ok: true } | { error: string; status: number } {
    const job = this.opts.store.getJob(id);
    if (!job) return { error: "That job does not exist.", status: 404 };
    if (job.status === "running" || job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
      return { error: "Move a waiting job, not one that is already encoding.", status: 409 };
    }
    if (isAnyOpenNode(nodeId)) {
      this.opts.store.setJobAssignedNode(id, null);
      return { ok: true };
    }
    const node = this.opts.store.getNode(nodeId);
    if (!node) return { error: "That encode node is not registered.", status: 400 };
    const plan = this.refreshQueuedCodec(job);
    const incapable = this.rejectIncapableNode(nodeId, plan);
    if (incapable) return incapable;
    this.opts.store.setJobAssignedNode(id, nodeId);
    return { ok: true };
  }

  moveToOpenNode(id: string): { ok: true; nodeId: string; nodeName: string } | { error: string; status: number } {
    const job = this.opts.store.getJob(id);
    if (!job) return { error: "That job does not exist.", status: 404 };
    if (job.status === "running" || job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
      return { error: "Move a waiting job, not one that is already encoding.", status: 409 };
    }
    const plan = this.refreshQueuedCodec(job);
    const pick = this.pickOpenNode(encodeNeedFromPlan(plan));
    if (!pick) return { error: "No encode node is free for this plan.", status: 409 };
    this.opts.store.setJobAssignedNode(id, pick.id);
    return { ok: true, nodeId: pick.id, nodeName: pick.name };
  }

  moveWaitingToOpenNodes(): { moved: number; skipped: number } {
    let moved = 0;
    let skipped = 0;
    for (const job of this.opts.store.listJobs(["queued", "held", "paused"])) {
      const result = this.moveToOpenNode(job.id);
      if ("ok" in result) moved += 1;
      else skipped += 1;
    }
    return { moved, skipped };
  }

  private pinLeastLoadedNode(plan: { video?: { kind?: string; codec?: string } }, assigned: string | null): string | null {
    if (assigned) return assigned;
    return this.pickOpenNode(encodeNeedFromPlan(plan))?.id ?? null;
  }

  private pickOpenNode(need: import("./cluster.ts").EncodeNeed): { id: string; name: string } | null {
    const preferred = this.opts.store.getSettings().defaultEncodeNodeId;
    const nodes = this.opts.store.listNodes().map((node) => ({
      ...node,
      runningCount: this.opts.store.busyCountOnNode(node.id),
    }));
    return pickOpenEncodeNode(nodes, need, this.now(), preferred, this.blockedNodeIds());
  }

  private blockedNodeIds(): string[] {
    return this.opts.playback?.blockedNodeIds() ?? [];
  }

  private nodeWorkAdmission(nodeId: string, runningCount: number, concurrency: number) {
    return admitNodeWork({
      decision: this.opts.playback?.nodeAdmission(nodeId) ?? PLAYBACK_ALLOWED,
      runningCount,
      concurrency,
    });
  }

  private rejectIncapableNode(nodeId: string, plan: { video?: { kind?: string; codec?: string } }): { error: string; status: number } | undefined {
    const node = this.opts.store.getNode(nodeId);
    if (!node) return undefined;
    if (nodeCanEncode(node, encodeNeedFromPlan(plan))) return undefined;
    return { error: "That encode node cannot run this plan.", status: 400 };
  }

  private fileErrorBlock(path: string): { error: string; status: number } | undefined {
    const reason = this.opts.store.fileErrorReason(path);
    if (!reason) return undefined;
    return { error: reason, status: 409 };
  }

  private noteTruncatedSource(itemId: string, message: string): void {
    if (!isTruncatedSourceError(message)) return;
    const item = this.opts.store.getItem(itemId);
    if (!item?.path) return;
    this.opts.store.setFileError(item.path, item.id, message);
    this.opts.store.saveSuggestion(itemId, null);
  }

  private notifyJobFailed(title: string, error: string, nodeId: string | null | undefined): void {
    const node = nodeId ? this.opts.store.getNode(nodeId) : undefined;
    this.opts.alerts?.noteFailure({ title, error, nodeName: node?.name ?? null }, this.now());
  }

  private enqueueLock(item: LibraryItem, retryId?: string): { error: string; status: number } | undefined {
    const pending = this.opts.store.pendingReviewForItem(item.id);
    if (pending && pending.id !== retryId) {
      return { error: "This title already has a sidecar waiting in Review.", status: 409 };
    }
    if (this.opts.store.activeJobForItem(item.id)) {
      return { error: "This title already has an active job.", status: 409 };
    }
    const pathReview = this.opts.store.pendingReviewForPath(item.path, item.instanceId);
    if (pathReview && pathReview.itemId !== item.id) {
      return { error: SHARED_FILE_BUSY, status: 409 };
    }
    const pathJob = this.opts.store.activeJobForPath(item.path, item.instanceId);
    if (pathJob && pathJob.itemId !== item.id) {
      return { error: SHARED_FILE_BUSY, status: 409 };
    }
    return undefined;
  }

  private dismissOpenSuggestionsForItem(item: NonNullable<ReturnType<Store["getItem"]>>): void {
    for (const row of this.opts.store.itemsForPath(item.path, item.instanceId)) {
      const open = this.opts.store.openSuggestionForItem(row.id);
      if (open) this.opts.store.dismissSuggestion(open.id, "custom-plan");
    }
  }

  cancel(id: string): { ok: true } | { error: string; status: number } {
    const job = this.opts.store.getJob(id);
    if (!job) return { error: "That job does not exist.", status: 404 };
    if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
      return { error: "Finished jobs cannot be cancelled.", status: 409 };
    }
    if (this.running.has(id)) this.cancelled.add(id);
    this.opts.store.updateJob(id, { status: "cancelled", phase: "idle", error: "Cancelled." });
    this.opts.store.addHistory(job.itemId, "cancelled", 0, this.now());
    return { ok: true };
  }

  cancelAll(): { cancelled: number } {
    const ids = this.opts.store.cancelActiveJobs(this.now());
    for (const id of ids) if (this.running.has(id)) this.cancelled.add(id);
    return { cancelled: ids.length };
  }

  remove(id: string): { ok: true } | { error: string; status: number } {
    const result = this.opts.store.removeFinishedJob(id);
    if (result === "missing") return { error: "That job does not exist.", status: 404 };
    if (result === "active") return { error: "Cancel this job before removing it from Queue.", status: 409 };
    return { ok: true };
  }

  clearFinished(): { removed: number } {
    return { removed: this.opts.store.clearFinishedJobs() };
  }

  private refreshQueuedCodec(job: Job & { plan: Suggestion | ExecutablePlan }, target?: VideoTarget): ExecutablePlan {
    const previous = resolvePlan(job.plan, job.writeMode);
    if (!job.suggestionId || previous.origin !== "bulk") return previous;
    if (!target) {
      const item = this.opts.store.getItem(job.itemId);
      if (!item) return previous;
      target = this.opts.store.videoTargetForItem(item) ?? houseVideoTarget(this.opts.store.getSettings(), item.type);
    }
    const plan = suggestedCodec(previous, target);
    if (plan === job.plan && plan.warning === job.warning) return plan;
    const updated = { ...plan, warning: job.warning };
    this.opts.store.replaceWaitingJobPlan(job.id, updated, job.warning);
    return updated;
  }

  private queuedForDispatch(nodeId: string, settings: Settings) {
    const queued = this.opts.store.queuedJobsForNode(nodeId);
    return queued.map((job) => ({
      ...job,
      plan: this.refreshQueuedCodec(job, job.target ?? houseVideoTarget(settings, job.mediaType)),
    }));
  }

  claimForNode(nodeId: string, freeSlots: number): RemoteJobDocument[] {
    const settings = this.opts.store.getSettings();
    this.applySchedule(settings);
    this.opts.store.expireLeases(this.now());
    this.previews?.expire();
    const node = this.opts.store.getNode(nodeId);
    if (!node?.enabled || !nodeIsOnline(node.lastSeen, this.now())) return [];
    if (this.previews?.shouldDeferOptimize(nodeId)) return [];
    const admission = this.nodeWorkAdmission(nodeId, this.opts.store.runningCountOnNode(nodeId), node.concurrency);
    if (!admission.allowed) return [];
    const skipLanguage = new Set<string>();
    const queued = this.queuedForDispatch(nodeId, settings);
    if (this.opts.needsLanguageId) {
      for (const waiting of queued) {
        if (!waiting.suggestionId) continue;
        if (!this.opts.needsLanguageId(waiting.itemId)) continue;
        skipLanguage.add(waiting.id);
        this.opts.queueLanguageId?.(waiting.itemId);
      }
    }
    const claimed = this.opts.store.claimQueuedJobs(
      nodeId,
      Math.min(freeSlots, admission.freeSlots),
      this.now(),
      LEASE_MS,
      this.blockedNodeIds(),
      skipLanguage,
    );
    if (claimed.length > 0) this.previews?.recordAdmission(nodeId, "optimize");
    const docs: RemoteJobDocument[] = [];
    for (const job of claimed) {
      const item = this.opts.store.getItem(job.itemId);
      if (item) {
        const dispatch = this.captureDispatch(job.id, item, settings);
        if ("error" in dispatch) {
          this.failRemote(job.id, job.leaseToken, dispatch.error);
          continue;
        }
      }
      const captured = this.opts.store.getJob(job.id);
      const doc = captured ? this.toRemoteDocument({ ...captured, leaseToken: job.leaseToken }, job.leaseToken, settings) : null;
      if (doc) docs.push(doc);
      else {
        this.opts.store.updateJob(job.id, {
          status: "failed",
          error: "This title has no completed inspection.",
          nodeId: null,
        });
      }
    }
    return docs;
  }

  progressRemote(
    id: string,
    leaseToken: string,
    phase: string | null,
    progress: number | null,
    log: string,
  ): { ok: true } | { cancelled: true } | { error: string; status: number } {
    const job = this.opts.store.getJob(id);
    if (!job) return { error: "That job does not exist.", status: 404 };
    if (job.status === "cancelled" || this.cancelled.has(id)) return { cancelled: true };
    if (!this.opts.store.leaseMatches(id, leaseToken, this.now())) return { error: "That job lease is not valid.", status: 409 };
    const logOnly = Boolean(log) && (progress == null || progress === 0);
    const nextPhase = logOnly || !phase ? job.phase : jobPhaseOr(phase, job.phase);
    const nextProgress = logOnly || progress == null ? job.progress : progress;
    this.opts.store.updateJob(id, { phase: nextPhase, progress: nextProgress });
    this.opts.store.renewNodeLeases(job.nodeId ?? "", [id], this.now() + LEASE_MS);
    if (log) this.opts.store.appendJobLog(id, log);
    return { ok: true };
  }

  async completeRemote(
    id: string,
    leaseToken: string,
    sidecarPath: string,
    outputRaw: Record<string, unknown>,
  ): Promise<{ ok: true } | { cancelled: true } | { error: string; status: number }> {
    const job = this.opts.store.getJob(id);
    if (!job) return { error: "That job does not exist.", status: 404 };
    if (job.status === "cancelled" || this.cancelled.has(id)) return { cancelled: true };
    if (job.status === "succeeded") {
      this.opts.store.releaseJobLease(id);
      await this.resumeDirectIntent(id);
      return { ok: true };
    }
    if (!this.opts.store.leaseMatches(id, leaseToken, this.now())) return { error: "That job lease is not valid.", status: 409 };
    const item = this.opts.store.getItem(job.itemId);
    const report = this.opts.store.getInspection(job.itemId);
    if (!item || !report) return { error: "This title has no completed inspection.", status: 409 };
    const settings = this.opts.store.getSettings();
    if (!filePathsEqual(sidecarPath, remoteOutputPath(this.opts.store.jobReviewPath(id), item.path, leaseToken))) {
      this.failRemote(id, leaseToken, UNSAFE_COPY);
      return { error: UNSAFE_COPY, status: 409 };
    }
    const stageMs = readStageTimes(outputRaw.stageMs, true);
    const videoEncoded = typeof outputRaw.videoEncoded === "boolean" ? outputRaw.videoEncoded : undefined;
    if (!isInspectionReport(outputRaw)) {
      const message = "The worker returned an invalid inspection of the finished copy.";
      this.failRemote(id, leaseToken, message);
      return { error: message, status: 409 };
    }
    const output = normalizeInspection(outputRaw, sidecarPath, outputRaw.sizeBytes);
    const resolved = resolvePlan(job.plan, job.writeMode);
    const writeMode = job.dispatchedWriteMode ?? "sidecar";
    const plan = { ...resolved, writeMode };
    try {
      assertOutputIntegrity(plan, output, report, item.path, videoEncoded);
    } catch (error) {
      const message = error instanceof Error ? error.message : CHANGED_COPY;
      this.failRemote(id, leaseToken, message);
      return { error: message, status: 409 };
    }
    try {
      this.recordValidatedOutput({
        job, item, report, sidecarPath, output, plan, writeMode, settings,
        stageMs,
        videoEncoded,
      });
      if (writeMode === "direct") await this.resumeDirectIntent(id);
      await this.sweepReviewLeftovers();
      return { ok: true };
    } catch (error) {
      if (this.opts.store.getReviewForJob(id)) {
        this.opts.store.updateJob(id, { status: "succeeded", phase: "idle", progress: 1, nodeId: job.nodeId });
        this.opts.store.releaseJobLease(id);
        await this.resumeDirectIntent(id);
        await this.sweepReviewLeftovers();
        return { ok: true };
      }
      const message = error instanceof Error ? error.message : "The job failed.";
      this.opts.store.updateJob(id, { status: "failed", error: message, nodeId: job.nodeId });
      this.noteTruncatedSource(item.id, message);
      this.opts.store.releaseJobLease(id);
      this.opts.store.addHistory(item.id, "failed", 0, this.now(), { error: message });
      this.notifyJobFailed(displayTitle(item), message, job.nodeId);
      await this.sweepReviewLeftovers();
      return { ok: true };
    }
  }

  failRemote(id: string, leaseToken: string, error: string): { ok: true } | { cancelled: true } | { error: string; status: number } {
    const job = this.opts.store.getJob(id);
    if (!job) return { error: "That job does not exist.", status: 404 };
    if (job.status === "cancelled" || this.cancelled.has(id)) return { cancelled: true };
    if (!this.opts.store.leaseMatches(id, leaseToken, this.now())) return { error: "That job lease is not valid.", status: 409 };
    this.opts.store.updateJob(id, { status: "failed", error, nodeId: job.nodeId });
    this.opts.store.releaseJobLease(id);
    this.noteTruncatedSource(job.itemId, error);
    this.opts.store.addHistory(job.itemId, "failed", 0, this.now(), { error });
    const failedItem = this.opts.store.getItem(job.itemId);
    this.notifyJobFailed(failedItem ? displayTitle(failedItem) : job.displayTitle, error, job.nodeId);
    void this.sweepReviewLeftovers();
    return { ok: true };
  }

  private otherNodeBytes(nodeId: string): number {
    let bytes = 0;
    for (const job of this.opts.store.listJobs(["running"])) {
      if ((job.nodeId ?? this.localNodeId()) === nodeId) continue;
      const report = this.opts.store.getInspection(job.itemId);
      const item = this.opts.store.getItem(job.itemId);
      if (!report || !item) continue;
      const plan = resolvePlan(job.plan, job.writeMode);
      bytes += peakReviewBytes(optimizeSteps(item.path, plan), plan, report);
    }
    return bytes;
  }

  private toRemoteDocument(
    job: NonNullable<ReturnType<Store["getJob"]>> & { leaseToken: string },
    leaseToken: string,
    settings: Settings,
  ): RemoteJobDocument | null {
    const item = this.opts.store.getItem(job.itemId);
    const report = this.opts.store.getInspection(job.itemId);
    if (!item || !report) return null;
    const resolved = resolvePlan(job.plan, job.writeMode);
    const writeMode = job.dispatchedWriteMode ?? effectiveWriteMode(resolved, settings.writeMode);
    return {
      id: job.id,
      leaseToken,
      otherNodeBytes: this.otherNodeBytes(job.nodeId ?? this.localNodeId()),
      sourcePath: item.path,
      reviewDir: settings.reviewPath,
      outputPath: remoteOutputPath(settings.reviewPath, item.path, leaseToken),
      plan: { ...resolved, writeMode },
      report,
      target: this.opts.store.videoTargetForItem(item) ?? houseVideoTarget(settings, item.type),
      conservative: settings.conservativeMode,
      writeMode,
      nodeId: job.nodeId ?? this.localNodeId(),
    };
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    try {
      const settings = this.opts.store.getSettings();
      this.applySchedule(settings);
      this.opts.store.expireLeases(this.now());
      this.previews?.expire();
      // Replacement is master disk work. It must not wait for encode admission, slots, or node enablement.
      void this.dispatchWaitingIntents();
      const localId = this.localNodeId();
      const localNode = this.opts.store.getNode(localId);
      if (localNode && !localNode.enabled) return;
      const slots = Math.max(1, localNode?.concurrency ?? settings.concurrency);
      const running = this.running.size + (this.previews?.runningCountOnNode(localId) ?? this.opts.store.runningPreviewCountOnNode(localId));
      const admission = this.nodeWorkAdmission(localId, running, slots);
      if (!admission.allowed) return;
      if (this.previews?.shouldDeferOptimize(localId)) return;
      const capacity = admission.freeSlots;
      if (capacity <= 0) return;
      const queued = this.queuedForDispatch(localId, settings);
      if (!localNode) {
        for (const job of queued.filter((row) => assignedToNode(row.assignedNodeId, localId)).slice(0, capacity)) {
          void this.run(job.id);
        }
        return;
      }
      const planNeed = (job: (typeof queued)[number]) => encodeNeedFromPlan(job.plan);
      const pinned = queued.filter((job) => job.assignedNodeId === localId && nodeCanEncode(localNode, planNeed(job)));
      const pool = queued.filter((job) => !job.assignedNodeId && nodeCanEncode(localNode, planNeed(job)));
      const takePinned = pinned.slice(0, capacity);
      const leftoverSlots = capacity - takePinned.length;
      const poolBudget = this.opts.store.poolSpreadBudget(
        localId,
        leftoverSlots,
        this.now(),
        pool.map(planNeed),
        this.blockedNodeIds(),
      );
      for (const job of [...takePinned, ...pool.slice(0, poolBudget)]) void this.run(job.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error";
      console.error(`The job runner skipped a tick because ${message}`);
    }
  }

  private applySchedule(settings: Settings): void {
    const inWindow = !settings.offPeakEnabled || insideWindow(settings.offPeakStart, settings.offPeakEnd, new Date(this.now()));
    this.opts.store.applyQueueWindow(inWindow);
  }

  private async run(id: string): Promise<void> {
    if (this.running.has(id) || this.cancelled.has(id)) return;
    const job = this.opts.store.getJob(id);
    if (!job) return;
    let item = this.opts.store.getItem(job.itemId);
    this.running.add(id);
    try {
      if (item && this.opts.inspectOne && isoInspectionLooksStale(this.opts.store.getInspection(item.id), item.path)) {
        await this.opts.inspectOne(item.id);
      }
      if (job.suggestionId && this.opts.ensureLanguageId) {
        await this.opts.ensureLanguageId(job.itemId);
      }
      if (this.cancelled.has(id) || this.stopped) return;
      const hardware = await this.opts.hardware();
      if (this.cancelled.has(id) || this.stopped) return;
      const settings = this.opts.store.getSettings();
      item = this.opts.store.getItem(job.itemId);
      const waiting = this.opts.store.getJob(id);
      if (waiting?.status !== "queued") return;
      const local = this.opts.store.getNode(this.localNodeId());
      if (local && !local.enabled) return;
      if (item) {
        const target = this.opts.store.videoTargetForItem(item) ?? houseVideoTarget(settings, item.type);
        const need = encodeNeedFromPlan(this.refreshQueuedCodec(waiting, target));
        if (!nodeCanEncode({ hardware }, need)) return;
      }
      if (!this.opts.store.claimLocalJob(id, this.localNodeId(), this.now())) return;
      this.previews?.recordAdmission(this.localNodeId(), "optimize");
      const report = this.opts.store.getInspection(job.itemId);
      if (!item || !report) {
        const message = "This title has no completed inspection.";
        this.opts.store.updateJob(id, { status: "failed", error: message });
        this.notifyJobFailed(item ? displayTitle(item) : job.displayTitle, message, job.nodeId ?? this.localNodeId());
        return;
      }
      const captured = this.captureDispatch(id, item, settings);
      if ("error" in captured) throw new Error(captured.error);
      const plan = captured.plan;
      const result = await this.opts.optimizer({
        sourcePath: item.path,
        otherNodeBytes: this.otherNodeBytes(this.localNodeId()),
        reviewDir: captured.reviewDir,
        suggestion: isExecutablePlan(job.plan) ? undefined : job.plan,
        plan,
        report,
        target: this.opts.store.videoTargetForItem(item) ?? houseVideoTarget(settings, item.type),
        backend: hardware.backend,
        vaapiDevice: hardware.vaapiDevice,
        qsv: hardware.qsv === true,
        ffmpeg: this.opts.tools.ffmpeg,
        ffprobe: this.opts.tools.ffprobe,
        mkvmerge: this.opts.tools.mkvmerge,
        conservative: settings.conservativeMode,
        onPhase: (phase, progress) => {
          if (!this.cancelled.has(id)) this.opts.store.updateJob(id, { phase, progress });
        },
        onLog: (text) => this.opts.store.appendJobLog(id, text),
        isCancelled: () => this.cancelled.has(id),
        jobId: id,
        nodeId: this.localNodeId(),
      });
      if (this.cancelled.has(id)) {
        await removeReviewArtifact(result.sidecarPath);
        return;
      }
      const reviewId = this.recordValidatedOutput({
        job: this.opts.store.getJob(id) ?? job,
        item,
        report,
        sidecarPath: result.sidecarPath,
        output: result.output,
        stageMs: result.stageMs,
        videoEncoded: result.videoEncoded,
        plan,
        writeMode: plan.writeMode,
        settings,
      });
      if (this.stopped) return;
      if (plan.writeMode === "direct") {
        const started = await this.requestPromotion(reviewId, "direct");
        if ("accepted" in started && started.disposition === "started") await this.performKeep(reviewId);
      }
    } catch (error) {
      if (this.stopped || isClosedDb(error)) return;
      const status = this.opts.store.getJob(id)?.status;
      if (status === "cancelled") return;
      if (status === "succeeded") {
        const message = error instanceof Error ? error.message : "Polisharr could not finish processing the validated output.";
        this.opts.store.updateJob(id, { promoteError: message });
        return;
      }
      if (error instanceof CancelledError || this.cancelled.has(id)) {
        this.opts.store.updateJob(id, { status: "cancelled", error: "Cancelled." });
      } else {
        const message = error instanceof Error ? error.message : "The job failed.";
        this.opts.store.updateJob(id, { status: "failed", error: message });
        this.noteTruncatedSource(job.itemId, message);
        this.opts.store.addHistory(job.itemId, "failed", 0, this.now(), { error: message });
        this.notifyJobFailed(item ? displayTitle(item) : job.displayTitle, message, this.localNodeId());
      }
    } finally {
      this.running.delete(id);
      this.cancelled.delete(id);
    }
  }

  async recoverInterruptedKeeps(): Promise<void> {
    for (const review of this.opts.store.listReviews()) {
      if (review.status === "pending" && review.intentOrigin === "direct") {
        await this.resumeDirectIntent(review.jobId);
        continue;
      }
      if (review.status === "discarding") {
        await this.finishDiscard(review);
        continue;
      }
      if (review.status === "waiting" && !review.mutationStarted) continue;
      if (review.status !== "keeping" && review.status !== "waiting") continue;
      if (!this.opts.store.getReview(review.id)) continue;
      const item = this.opts.store.getItem(review.itemId);
      const job = this.opts.store.getJob(review.jobId);
      const plan = job ? resolvePlan(job.plan, job.writeMode) : undefined;
      const destPath = promotedPath(review.sourcePath, plan);
      if (item && !filePathsEqual(item.path, review.sourcePath) && !filePathsEqual(item.path, destPath)) {
        this.failReplacement(review.id, SOURCE_CHANGED);
        continue;
      }
      // Older cards have no recorded revision, so only newer cards can prove the file operation never started.
      if (!review.mutationStarted && isTrustedRevision(review.sourceRevision)) {
        const unchanged = revisionsMatchContent(review.sourceRevision, readFileRevision(review.sourcePath), review.sourcePath);
        this.failReplacement(review.id, unchanged ? KEEP_INTERRUPTED : SOURCE_CHANGED);
        continue;
      }
      const sidecarExists = await fileExists(review.sidecarPath);
      const dest = readFileRevision(destPath);
      const kind = classifyInterruptedKeep({
        sidecarExists,
        libraryBytes: dest.sizeBytes,
        sourceBytes: review.source.sizeBytes ?? 0,
        sidecarBytes: review.sidecar.sizeBytes ?? 0,
      });
      // A rename or hard link preserves the file identity even if another file now occupies the Review path.
      const placedByIdentity = review.sidecarRevision?.fileId
        && revisionsMatch({ ...review.sidecarRevision, canonicalPath: dest.canonicalPath }, dest);
      // During a cross-volume copy the destination can reach its final size before all bytes arrive.
      const changedExtension = !filePathsEqual(destPath, review.sourcePath);
      const originalRemains = changedExtension && await fileExists(review.sourcePath);
      const copy = this.opts.store.keepCopyRevision(review.id);
      const copyFinished = copy && copy.sizeBytes === review.sidecar.sizeBytes && revisionsMatch(copy, dest);
      const legacyMove = !review.sidecarRevision && !copy && kind === "complete" && !originalRemains && !sidecarExists;
      if (placedByIdentity || copyFinished || legacyMove) {
        const warning = originalRemains ? "Polisharr recovered the new file. The original file is still in the library." : null;
        if (!changedExtension) await clearStagedBackup(destPath, review.sourceRevision);
        await this.finalizeCompletedKeep(review, destPath, warning);
        continue;
      }
      const conflict = `Keep could not verify the file at ${destPath}. Check that path before trying Keep again.`;
      try {
        const original = changedExtension ? review.sourcePath : stagedBackupPath(destPath);
        if (copy && review.sourceRevision && revisionsMatchContent({ ...review.sourceRevision, canonicalPath: original }, readFileRevision(original), original)
          && revisionsMatch(review.sidecarRevision, readFileRevision(review.sidecarPath))) {
          await removeUnfinishedCopy(destPath, copy);
        }
        if (changedExtension && await fileExists(destPath)) throw new Error(conflict);
        if (!changedExtension) await recoverStagedReplace(destPath, review.sourceRevision);
      } catch {
        this.failReplacement(review.id, conflict);
        continue;
      }
      if (kind === "sidecar_gone") {
        this.failReplacement(review.id, SIDECAR_GONE);
        continue;
      }
      this.failReplacement(review.id, KEEP_INTERRUPTED);
    }
  }

  async keep(reviewId: string): Promise<KeepRequestResult> {
    this.previews?.revokeAndCancel(reviewId);
    const result = await this.requestPromotion(reviewId, "keep");
    if ("accepted" in result && result.disposition === "started") void this.performKeep(reviewId);
    return result;
  }

  async keepPending(): Promise<KeepBulkResult> {
    let started = 0;
    let waiting = 0;
    let skipped = 0;
    for (const id of this.opts.store.pendingReviewIds()) {
      const review = this.opts.store.getReview(id);
      if (isSourceChangedError(review?.error)) {
        skipped += 1;
        continue;
      }
      const result = await this.keep(id);
      if ("error" in result) skipped += 1;
      else if (result.disposition === "waiting") waiting += 1;
      else started += 1;
    }
    return { accepted: started + waiting, skipped, started, waiting };
  }

  async cancelKeep(reviewId: string): Promise<{ accepted: true } | { error: string; status: number }> {
    const review = this.opts.store.getReview(reviewId);
    if (!review) return { error: "That review item is gone.", status: 404 };
    if (review.status !== "waiting") {
      if (review.status === "keeping" || review.mutationStarted) {
        return { error: REPLACEMENT_STARTED, status: 409 };
      }
      return { error: "This result is not waiting to replace.", status: 409 };
    }
    if (!this.opts.store.clearWaitingIntent(reviewId)) {
      return { error: REPLACEMENT_STARTED, status: 409 };
    }
    return { accepted: true };
  }

  private async resumeDirectIntent(jobId: string): Promise<void> {
    const job = this.opts.store.getJob(jobId);
    if (!job || (job.dispatchedWriteMode ?? "sidecar") !== "direct") return;
    const review = this.opts.store.getReviewForJob(jobId);
    if (!review || review.status !== "pending" || review.error) return;
    if (review.intentOrigin !== "direct") return;
    const result = await this.requestPromotion(review.id, "direct");
    if ("accepted" in result && result.disposition === "started") void this.performKeep(review.id);
  }

  private async requestPromotion(reviewId: string, origin: ReplacementOrigin): Promise<KeepRequestResult> {
    const review = this.opts.store.getReview(reviewId);
    if (!review) return { error: "That review item is gone.", status: 404 };
    if (review.status === "keeping") {
      if (origin === "keep") return { error: "Keep is already running for this title.", status: 409 };
      return { accepted: true, disposition: "started" };
    }
    if (review.status === "waiting") {
      if (origin === "keep") return { error: KEEP_ALREADY_WAITING, status: 409 };
      return { accepted: true, disposition: "waiting" };
    }
    if (this.opts.store.reviewsForSidecarPath(review.sidecarPath).some((row) => row.id !== reviewId && (row.status === "keeping" || row.status === "waiting"))) {
      return { error: "Keep is already running for this file.", status: 409 };
    }
    if (!(await fileExists(review.sidecarPath))) {
      this.opts.store.updateReview(reviewId, { status: "pending", error: SIDECAR_GONE });
      return { error: SIDECAR_GONE, status: 409 };
    }
    const prepared = this.prepareIntent(review, origin);
    if ("error" in prepared) return prepared;
    const item = this.opts.store.getItem(review.itemId);
    if (!item) {
      this.failReplacement(reviewId, "The library row disappeared.");
      return { error: "The library row disappeared.", status: 409 };
    }
    if (this.holdForPlayback(reviewId, origin, item)) {
      return { accepted: true, disposition: "waiting" };
    }
    this.opts.store.updateReview(reviewId, { status: "keeping", error: null });
    return { accepted: true, disposition: "started" };
  }

  private checkedReviewCopy(review: ReviewItem) {
    return verifiedCopy(
      this.opts.store.jobReviewPath(review.jobId), review.sourcePath, review.sidecarPath,
      review.sidecar.sizeBytes, review.sidecarRevision,
    );
  }

  private prepareIntent(review: ReviewItem, origin: ReplacementOrigin): { ok: true } | { error: string; status: number } {
    const job = this.opts.store.getJob(review.jobId);
    const captured = job?.sourceRevision ?? (origin === "keep" ? review.sourceRevision : null);
    const current = readFileRevision(review.sourcePath);
    let sidecarRevision;
    try {
      sidecarRevision = this.checkedReviewCopy(review);
    } catch (error) {
      const message = error instanceof Error ? error.message : UNSAFE_COPY;
      this.failReplacement(review.id, message);
      return { error: message, status: 409 };
    }
    if (origin === "direct") {
      if (!isTrustedRevision(captured)) {
        this.opts.store.updateReview(review.id, { status: "pending", error: MISSING_REVISION, intentOrigin: null });
        return { error: MISSING_REVISION, status: 409 };
      }
      if (!revisionsMatchContent(captured, current, review.sourcePath)) {
        this.opts.store.updateReview(review.id, { status: "pending", error: SOURCE_CHANGED, intentOrigin: null });
        return { error: SOURCE_CHANGED, status: 409 };
      }
    } else if (isTrustedRevision(captured) && !revisionsMatchContent(captured, current, review.sourcePath)) {
      this.opts.store.updateReview(review.id, { status: "pending", error: SOURCE_CHANGED, intentOrigin: null });
      return { error: SOURCE_CHANGED, status: 409 };
    }
    const sourceRevision = isTrustedRevision(captured) ? captured : readVerifiedFileRevision(review.sourcePath);
    this.opts.store.updateReview(review.id, {
      intentOrigin: origin,
      intentRequestedAt: review.intentRequestedAt ?? this.now(),
      sourceRevision,
      sidecarRevision: review.sidecarRevision ? sidecarRevision : null,
      error: null,
    });
    return { ok: true };
  }

  private holdForPlayback(reviewId: string, origin: ReplacementOrigin, item: LibraryItem): boolean {
    const decision = this.fileReplacementDecision(item);
    const stale = this.preflightStale(decision);
    if (decision.allowed && !stale) return false;
    if (stale) this.opts.playback?.refreshReplacementPreflight?.();
    this.parkWaiting(reviewId, origin, this.waitReason(decision));
    return true;
  }

  private parkWaiting(reviewId: string, origin: ReplacementOrigin, reason: string): void {
    const review = this.opts.store.getReview(reviewId);
    if (!review) return;
    const alreadyWaiting = review.status === "waiting";
    this.opts.store.updateReview(reviewId, {
      status: "waiting",
      intentOrigin: origin,
      intentRequestedAt: review.intentRequestedAt ?? this.now(),
      waitReason: reason,
      mutationStarted: false,
      error: null,
    });
    if (!alreadyWaiting) this.opts.alerts?.noteReplaceWaiting({ title: review.displayTitle }, this.now());
  }

  private failReplacement(reviewId: string, error: string): void {
    const review = this.opts.store.getReview(reviewId);
    this.opts.store.updateReview(reviewId, {
      status: "pending",
      error,
      intentOrigin: null,
      intentRequestedAt: null,
      waitReason: null,
      mutationStarted: false,
    });
    if (!review) return;
    const job = this.opts.store.getJob(review.jobId);
    this.notifyJobFailed(review.displayTitle, error, job?.nodeId ?? job?.assignedNodeId ?? null);
  }

  private async dispatchWaitingIntents(): Promise<void> {
    if (this.dispatching || this.stopped) return;
    this.dispatching = true;
    try {
      for (const id of this.opts.store.waitingReviewIds()) {
        if (this.promoting.has(id)) continue;
        const review = this.opts.store.getReview(id);
        if (!review || review.status !== "waiting" || !review.intentOrigin) continue;
        const item = this.opts.store.getItem(review.itemId);
        if (!item) {
          this.failReplacement(id, "The library row disappeared.");
          continue;
        }
        const decision = this.fileReplacementDecision(item);
        if (!decision.allowed) {
          this.opts.store.updateReview(id, { waitReason: this.waitReason(decision) });
          continue;
        }
        if (this.preflightStale(decision)) {
          this.opts.playback?.refreshReplacementPreflight?.();
          this.opts.store.updateReview(id, { waitReason: this.waitReason(decision) });
          continue;
        }
        this.promoting.add(id);
        void this.performKeep(id).finally(() => this.promoting.delete(id));
      }
    } finally {
      this.dispatching = false;
    }
  }

  private async checkLegacyCopy(review: ReviewItem, plan?: ExecutablePlan): Promise<void> {
    const before = this.checkedReviewCopy(review);
    const report = await probeOutput(this.opts.tools.ffprobe, review.sidecarPath);
    assertOutputIntegrity(plan, report, {
      durationSec: review.source.durationSec,
      videoCodec: review.source.codec ?? "unknown",
    }, review.sourcePath, review.sidecar.videoEncoded);
    if (!revisionsMatch(before, this.checkedReviewCopy(review))) throw new Error(CHANGED_COPY);
    this.opts.store.updateReview(review.id, { sidecarRevision: before });
  }

  private async performKeep(reviewId: string): Promise<void> {
    this.promoting.add(reviewId);
    try {
      if (this.stopped) return;
      const review = this.opts.store.getReview(reviewId);
      if (!review) return;
      if (review.status !== "keeping" && review.status !== "waiting") return;
      const item = this.opts.store.getItem(review.itemId);
      if (!item) {
        this.failReplacement(reviewId, "The library row disappeared.");
        return;
      }
      if (!(await fileExists(review.sidecarPath))) {
        this.failReplacement(reviewId, SIDECAR_GONE);
        return;
      }
      const job = this.opts.store.getJob(review.jobId);
      const plan = job ? resolvePlan(job.plan, job.writeMode) : undefined;
      await this.withKeepSlot(async () => {
        const latest = this.opts.store.getReview(reviewId);
        if (!latest || (latest.status !== "keeping" && latest.status !== "waiting")) return;
        if (this.holdForPlayback(reviewId, latest.intentOrigin ?? "keep", item)) return;
        if (!isTrustedRevision(latest.sidecarRevision)) {
          try {
            await this.checkLegacyCopy(latest, plan);
          } catch {
            this.failReplacement(reviewId, "Polisharr could not validate this older Review copy. Inspect the title and run the job again.");
            return;
          }
        }
        const destPath = promotedPath(item.path, plan);
        const keys = this.mutationKeys(item, destPath, latest.sidecarPath);
        await this.previews?.withdrawAndWait(reviewId);
        await this.acquireMutation(keys);
        try {
          const claimed = this.opts.store.getReview(reviewId);
          if (!claimed || claimed.mutationStarted || (claimed.status !== "keeping" && claimed.status !== "waiting")) return;
          const current = this.opts.store.getItem(claimed.itemId);
          const expected = claimed.sourceRevision ?? job?.sourceRevision;
          if (!current || !filePathsEqual(current.path, item.path) || !filePathsEqual(current.path, claimed.sourcePath)
            || !revisionsMatchContent(expected, readFileRevision(current.path), current.path)) {
            this.failReplacement(reviewId, SOURCE_CHANGED);
            return;
          }
          try {
            this.checkedReviewCopy(claimed);
          } catch (error) {
            this.failReplacement(reviewId, error instanceof Error ? error.message : CHANGED_COPY);
            return;
          }
          // Preview readers can outlive the playback check that admitted this Keep.
          if (this.holdForPlayback(reviewId, claimed.intentOrigin ?? "keep", current)) return;
          if (!this.opts.store.claimReplacementMutation(reviewId)) return;
          const timer = new StageTimer("replace", claimed.stageMs);
          const outcome = await this.promoteOutput(timer, current, claimed, plan);
          if (!outcome.replaced) {
            this.failReplacement(reviewId, outcome.error ?? "Keep could not replace the library file.");
            return;
          }
          if (claimed.intentOrigin === "direct") {
            this.opts.alerts?.noteDirectWrite({
              title: claimed.displayTitle,
              sourceBytes: claimed.source.sizeBytes,
              finishedBytes: claimed.sidecar.sizeBytes,
            }, this.now());
          }
          if (job && outcome.placeMethod) this.opts.store.appendJobLog(job.id, placeMethodSentence(outcome.placeMethod));
          const saved = outcome.savedBytes;
          timer.next("sync");
          const historyId = this.opts.store.recordKeptEvent({ ...claimed, stageMs: timer.times }, saved, this.now());
          const syncWarning = await this.syncAfterKeep(current, outcome.destPath, claimed);
          timer.next("notify");
          const playerWarning = await this.refreshPlayers().catch(() => "Polisharr could not refresh the players.");
          const warning = appendWarning(appendWarning(outcome.warning, syncWarning), playerWarning);
          if (historyId) this.opts.store.finishKeepHistory(historyId, timer.finish(), warning);
          this.deleteReviewsForSidecar(claimed.sidecarPath);
          if (warning && job) this.opts.store.updateJob(job.id, { promoteError: warning });
          await this.sweepReviewLeftovers();
        } finally {
          this.releaseMutation(keys);
        }
      });
    } catch (error) {
      if (this.stopped || isClosedDb(error)) return;
      throw error;
    } finally {
      this.promoting.delete(reviewId);
    }
  }

  private async syncAfterKeep(item: LibraryItem, destPath: string, review: ReviewItem): Promise<string | null> {
    try {
      const result = await this.syncLibraryFile(item, destPath, review.sidecar.sizeBytes ?? item.sizeBytes);
      return result.warning;
    } catch {
      return "Polisharr saved the file but could not refresh its library details.";
    }
  }

  private async finalizeCompletedKeep(review: ReviewItem, destPath: string, warning: string | null): Promise<void> {
    try {
      const folder = this.opts.store.jobReviewPath(review.jobId);
      const copy = reviewFileRevision(folder, review.sourcePath, review.sidecarPath);
      if (copy && !revisionsMatch(review.sidecarRevision, copy)) throw new Error(CHANGED_COPY);
      if (copy) await deleteMediaFile(review.sidecarPath);
    } catch {
      warning = appendWarning(warning, "Polisharr recovered the new file but could not safely remove the Review copy.");
    }
    const saved = (review.source.sizeBytes ?? 0) - (review.sidecar.sizeBytes ?? 0);
    const historyId = this.opts.store.recordKeptEvent(review, saved, this.now());
    const item = this.opts.store.getItem(review.itemId);
    if (item) warning = appendWarning(warning, await this.syncAfterKeep(item, destPath, review));
    else this.opts.store.updateItemFile(review.itemId, destPath, review.sidecar.sizeBytes ?? 0);
    if (historyId) this.opts.store.finishKeepHistory(historyId, review.stageMs ?? {}, warning);
    if (warning) this.opts.store.updateJob(review.jobId, { promoteError: warning });
    this.deleteReviewsForSidecar(review.sidecarPath);
    await this.sweepReviewLeftovers();
  }

  private async sweepReviewLeftovers(): Promise<void> {
    try {
      await cleanReviewLeftovers(this.opts.store.getSettings().reviewPath);
    } catch {
      // AppleDouble leftovers are best-effort. A sweep miss must not fail Keep or a finished job.
    }
  }

  private async withKeepSlot<T>(work: () => Promise<T>): Promise<T> {
    const capacity = Math.max(1, this.opts.store.getSettings().concurrency);
    while (this.keepRunning >= capacity) {
      await new Promise<void>((resolve) => this.keepWaiters.push(resolve));
    }
    this.keepRunning += 1;
    try {
      return await work();
    } finally {
      this.keepRunning -= 1;
      this.keepWaiters.shift()?.();
    }
  }

  private async refreshPlayers(): Promise<string | null> {
    const players = this.opts.store
      .listInstances()
      .map((p) => this.opts.store.getInstance(p.id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p?.enabled && p.secret && (p.kind === "plex" || p.kind === "jellyfin")))
      .map((p) => ({
        kind: p.kind as "plex" | "jellyfin",
        url: p.url,
        token: this.opts.decrypt(p.secret ?? ""),
      }));
    const warnings = await notifyPlayers(players, this.opts.fetch);
    return warnings.join(" ") || null;
  }

  private async promoteOutput(
    timer: StageTimer,
    item: LibraryItem,
    review: ReviewItem,
    plan: ExecutablePlan | undefined,
  ) {
    const instance = this.opts.store.getInstance(item.instanceId);
    const promoteFn = this.opts.promote ?? promote;
    const outcome = await promoteFn({
      recordCopy: (revision) => this.opts.store.recordKeepCopy(review.id, revision),
      item,
      outputPath: review.sidecarPath,
      sourceSize: review.source.sizeBytes ?? 0,
      outputSize: review.sidecar.sizeBytes ?? 0,
      plan,
      decrypt: this.opts.decrypt,
      fetch: this.opts.fetch,
      instance,
      players: [],
    });
    if (
      outcome.replaced &&
      review.sidecar.videoEncoded === true &&
      plan &&
      profileAssignmentEligible({
        autoAssign: this.opts.store.getSettings().profileAutoAssign,
        sizeExempt: item.sizeExempt,
        plan,
      }) &&
      instance?.secret &&
      (instance.kind === "radarr" || instance.kind === "sonarr")
    ) {
      timer.next("profile");
      const extra = await assignProfile({
        kind: instance.kind,
        connection: { url: instance.url, apiKey: this.opts.decrypt(instance.secret) },
        movieId: instance.kind === "radarr" ? item.arrId : undefined,
        seriesId: instance.kind === "sonarr" ? (item.arrSeriesId ?? undefined) : undefined,
        profileName: PROFILE_NAMES[plan.category],
        currentQuality: item.quality,
        fetch: this.opts.fetch,
      }).catch(() => "Polisharr could not update the quality profile.");
      if (extra) outcome.warning = outcome.warning ? `${outcome.warning} ${extra}` : extra;
    }
    return outcome;
  }

  async requeueFlagged(reviewId: string): Promise<{ id: string } | { error: string; status: number }> {
    const review = this.opts.store.getReview(reviewId);
    if (!review) return { error: "That review item is gone.", status: 404 };
    if (review.status !== "pending") return { error: "Only a pending sidecar can be encoded smaller.", status: 409 };
    if (!review.flagged) return { error: "Only a flagged sidecar can be encoded smaller.", status: 409 };
    const job = this.opts.store.getJob(review.jobId);
    const item = this.opts.store.getItem(review.itemId);
    if (!item) return { error: "That title is not in the library.", status: 404 };
    const previous = job ? resolvePlan(job.plan, job.writeMode) : undefined;
    if (usesRetiredPreset(previous?.video)) return { error: RETIRED_PRESET, status: 409 };
    const previousTarget = previous?.video.kind === "size"
      ? previous.video.targetBytes
      : review.sidecar.sizeBytes ?? 0;
    const targetBytes = aggressiveTargetBytes(previousTarget);
    const codec = previous?.video.kind === "size" || previous?.video.kind === "quality"
      ? previous.video.codec
      : this.opts.store.videoTargetForItem(item) ?? houseVideoTarget(this.opts.store.getSettings(), item.type);
    const downscale1080p = previous?.video.kind === "size" || previous?.video.kind === "quality"
      ? previous.video.downscale1080p
      : false;
    const bitDepth = previous?.video.kind === "size" || previous?.video.kind === "quality"
      ? previous.video.bitDepth
      : 8;
    return this.retryReview(review, {
      origin: "custom",
      approvedInput: previous?.approvedInput,
      video: { kind: "size", codec, targetBytes, downscale1080p, bitDepth },
      audio: previous?.audio ?? [],
      subtitles: previous?.subtitles ?? [],
      container: "mkv",
      remuxInput: previous?.remuxInput,
      writeMode: "sidecar",
      warning: previous?.warning ?? null,
      reasons: ["Smaller encode after a missed size target."],
      estimatedOutputBytes: targetBytes,
      category: previous?.category ?? "movie1080p",
    });
  }

  async encodeAgain(reviewId: string): Promise<{ id: string } | { error: string; status: number }> {
    const review = this.opts.store.getReview(reviewId);
    if (!review) return { error: "That review item is gone.", status: 404 };
    if (review.status !== "pending") return { error: "Only a pending sidecar can be encoded again.", status: 409 };
    if (!isSourceChangedError(review.error)) return { error: "Encode again is for a sidecar whose original file changed.", status: 409 };
    const item = this.opts.store.getItem(review.itemId);
    if (!item) return { error: "That title is not in the library.", status: 404 };
    const job = this.opts.store.getJob(review.jobId);
    if (!job?.plan) return { error: ENCODE_AGAIN_JOB_GONE, status: 409 };
    let plan: ExecutablePlan;
    try {
      plan = resolvePlan(job.plan, job.writeMode);
    } catch {
      return { error: ENCODE_AGAIN_JOB_GONE, status: 409 };
    }
    if (usesRetiredPreset(plan.video)) return { error: RETIRED_PRESET, status: 409 };
    return this.retryReview(review, plan);
  }

  private async retryReview(review: ReviewItem, plan: ExecutablePlan): Promise<{ id: string } | { error: string; status: number }> {
    await this.previews?.withdrawAndWait(review.id);
    const item = this.opts.store.getItem(review.itemId);
    const current = item && readFileRevision(item.path);
    if (!item || !isTrustedRevision(current)) return { error: LIBRARY_SOURCE_GONE, status: 409 };
    const pending = this.opts.store.getReview(review.id);
    if (pending?.status !== "pending") return { error: REPLACEMENT_STARTED, status: 409 };
    const report = this.opts.store.getInspection(item.id);
    if (!report || current.sizeBytes !== item.sizeBytes || report.sourceSig !== `${item.path}|${item.sizeBytes}`) {
      return { error: "Inspect the current library file before retrying this job.", status: 409 };
    }
    if ((plan.audio.length || plan.subtitles.length) && !planInputMatches(plan, item, report)) {
      return { error: PLAN_INPUT_CHANGED, status: 409 };
    }
    const queued = this.insertCustomJob(item.id, plan, {}, pending);
    if ("error" in queued) return queued;
    const cleanup = await this.finishDiscard(pending);
    if ("error" in cleanup) return cleanup;
    void this.tick();
    return queued;
  }

  async discard(reviewId: string): Promise<{ accepted: true } | { error: string; status: number }> {
    await this.previews?.withdrawAndWait(reviewId);
    const claimed = this.opts.store.claimReviewDiscard(reviewId);
    if (!claimed) {
      const review = this.opts.store.getReview(reviewId);
      if (!review) return { error: "That review item is gone.", status: 404 };
      return { error: REPLACEMENT_STARTED, status: 409 };
    }
    return this.finishDiscard(claimed);
  }

  private async finishDiscard(claimed: ReviewItem): Promise<{ accepted: true } | { error: string; status: number }> {
    try {
      const item = this.opts.store.getItem(claimed.itemId);
      const original = readFileRevision(claimed.sourcePath);
      const current = item && readFileRevision(item.path);
      if (!isTrustedRevision(original) && (!isTrustedRevision(current) || current.sizeBytes !== item?.sizeBytes)) {
        throw new Error(LIBRARY_SOURCE_GONE);
      }
      await this.unlinkSidecarIfLast(claimed);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Polisharr could not delete the finished copy.";
      const retry = this.opts.store.activeJobForItem(claimed.itemId);
      if (retry) this.opts.store.cancelWaitingJob(retry.id, message, this.now());
      this.opts.store.updateReview(claimed.id, { status: "pending", error: message });
      return { error: message, status: 409 };
    }
    this.opts.store.recordDiscard(claimed, this.now());
    this.previews?.forgetReview(claimed.id);
    await this.sweepReviewLeftovers();
    return { accepted: true };
  }

  private async unlinkSidecarIfLast(review: ReviewItem): Promise<void> {
    const others = this.opts.store.reviewsForSidecarPath(review.sidecarPath).filter((row) => row.id !== review.id);
    if (others.length > 0) return;
    const path = review.sidecarPath;
    const sourcePath = this.opts.store.getItem(review.itemId)?.path ?? review.sourcePath;
    const current = reviewFileRevision(this.opts.store.jobReviewPath(review.jobId), sourcePath, path);
    if (!current) return;
    if (!filePathsEqual(sourcePath, review.sourcePath) && current.fileId === readFileRevision(review.sourcePath).fileId) {
      throw new Error(UNSAFE_COPY);
    }
    if (review.sidecarRevision?.fileId && current.fileId !== review.sidecarRevision.fileId) throw new Error(UNSAFE_COPY);
    await deleteMediaFile(path);
  }

  private deleteReviewsForSidecar(sidecarPath: string): void {
    for (const row of this.opts.store.reviewsForSidecarPath(sidecarPath)) {
      this.previews?.forgetReview(row.id);
      this.opts.store.deleteReview(row.id);
    }
  }

  private async syncLibraryFile(
    item: NonNullable<ReturnType<Store["getItem"]>>,
    destPath: string,
    sizeBytes: number,
  ): Promise<{ warning: string | null }> {
    const oldPath = item.path;
    const siblings = this.opts.store.itemsForPath(item.path, item.instanceId);
    const targets = siblings.length > 0 ? siblings : [item];
    for (const sibling of targets) {
      this.opts.store.updateItemFile(sibling.id, destPath, sizeBytes);
      this.opts.store.markKeptSize(sibling.id, sizeBytes);
    }
    const warnings: string[] = [];
    const instance = this.opts.store.getInstance(item.instanceId);
    if (instance?.secret && (instance.kind === "radarr" || instance.kind === "sonarr")) {
      const renamed = await refreshAndRenameArr({
        kind: instance.kind,
        url: instance.url,
        apiKey: this.opts.decrypt(instance.secret),
        movieId: instance.kind === "radarr" ? item.arrId : undefined,
        seriesId: instance.kind === "sonarr" ? (item.arrSeriesId ?? undefined) : undefined,
        episodeFileId: item.arrEpisodeFileId,
        currentPath: destPath,
        fetch: this.opts.fetch,
        sleep: this.opts.sleep,
        now: this.opts.clock,
      });
      if (renamed.warning) warnings.push(renamed.warning);
      if (renamed.path && renamed.path !== destPath && await fileExists(renamed.path)) {
        for (const sibling of targets) {
          this.opts.store.updateItemFile(sibling.id, renamed.path, sizeBytes);
          this.opts.store.markKeptSize(sibling.id, sizeBytes);
        }
      }
    }
    for (const sibling of targets) {
      try {
        const result = await this.opts.reinspectChangedItem(sibling.id, oldPath);
        if (!result.ok) warnings.push(result.warning);
      } catch {
        warnings.push("Polisharr could not inspect the new file. Run Inspect again.");
      }
    }
    return { warning: warnings.length > 0 ? warnings.join(" ") : null };
  }

  private captureDispatch(jobId: string, item: LibraryItem, settings: Settings):
    { reviewDir: string; plan: ExecutablePlan } | { error: string } {
    if (unsafeReviewPath(settings.reviewPath, this.opts.store.listLibraryRoots())) {
      return { error: "Move the Review folder outside the library before starting this job." };
    }
    const job = this.opts.store.getJob(jobId);
    if (!job) return { error: "This job is no longer in the queue." };
    const resolved = resolvePlan(job.plan, job.writeMode);
    if (!planInputMatches(resolved, item, this.opts.store.getInspection(item.id))) return { error: PLAN_INPUT_CHANGED };
    const writeMode = effectiveWriteMode(resolved, settings.writeMode);
    const sourceRevision = readVerifiedFileRevision(item.path);
    this.opts.store.updateJob(jobId, { dispatchedWriteMode: writeMode, sourceRevision, reviewPath: settings.reviewPath });
    return { reviewDir: settings.reviewPath, plan: { ...resolved, writeMode } };
  }

  private recordValidatedOutput(input: {
    job: Job;
    item: LibraryItem;
    report: InspectionReport;
    sidecarPath: string;
    output: InspectionReport;
    videoEncoded?: boolean;
    stageMs?: ReviewItem["stageMs"];
    plan: ExecutablePlan;
    writeMode: WriteMode;
    settings: Settings;
  }): string {
    const existing = this.opts.store.getReviewForJob(input.job.id);
    if (existing) {
      this.opts.store.updateJob(input.job.id, { status: "succeeded", phase: "idle", progress: 1 });
      this.opts.store.releaseJobLease(input.job.id);
      return existing.id;
    }
    const targetBytes = input.plan.video.kind === "size" ? input.plan.video.targetBytes : null;
    const flagged = missedOutputTarget({
      outputBytes: input.output.sizeBytes,
      sourceBytes: input.report.sizeBytes,
      outputSizePerHourGb: input.output.sizePerHourGb,
      categoryCap: input.settings.sizeCaps[input.plan.category],
      targetBytes,
    });
    const id = randomUUID();
    const provenance = this.reviewProvenance(input.job);
    const sidecarRevision = verifiedCopy(
      this.opts.store.jobReviewPath(input.job.id), input.item.path, input.sidecarPath, input.output.sizeBytes,
    );
    const review: ReviewItem = {
      sidecarRevision,
      sourceRevision: input.job.sourceRevision,
      intentOrigin: input.writeMode === "direct" ? "direct" : null,
      intentRequestedAt: input.writeMode === "direct" ? this.now() : null,
      id,
      jobId: input.job.id,
      itemId: input.item.id,
      displayTitle: displayTitle(input.item),
      status: "pending",
      flagged,
      flagReason: flagged ? "The finished copy missed the size target or is larger than the original." : null,
      sourcePath: input.item.path,
      sidecarPath: input.sidecarPath,
      stageMs: input.stageMs,
      source: comparisonFrame(input.report, input.item.path, input.item.quality),
      sidecar: {
        ...comparisonFrame(input.output, input.sidecarPath, input.item.quality),
        videoEncoded: input.videoEncoded,
      },
      error: null,
      ...provenance,
    };
    this.opts.store.finishJobWithReview(review, flagged && input.writeMode !== "direct" ? this.now() : null);
    if (input.writeMode !== "direct") {
      this.opts.alerts?.noteReview({
        title: displayTitle(input.item),
        sourceBytes: input.report.sizeBytes,
        finishedBytes: input.output.sizeBytes,
        sizePerHourGb: input.output.sizePerHourGb,
        flagged,
        nodeName: provenance.nodeName ?? null,
      }, this.now());
    }
    return id;
  }

  private fileReplacementDecision(item: LibraryItem): PlaybackDecision {
    return this.opts.playback?.fileReplacement?.({
      itemId: item.id,
      path: item.path,
      instanceId: item.instanceId,
    }) ?? PLAYBACK_ALLOWED;
  }

  private preflightStale(decision: PlaybackDecision): boolean {
    if (decision.observedAt == null) return false;
    return this.now() - decision.observedAt > PLAYBACK_REPLACEMENT_PREFLIGHT_MS;
  }

  private waitReason(decision: PlaybackDecision): string {
    return playbackHoldSentence(decision) ?? WAITING_TO_REPLACE;
  }

  private mutationKeys(item: LibraryItem, destPath: string, sidecarPath: string): string[] {
    const keys = new Set<string>();
    for (const path of [item.path, destPath, sidecarPath]) {
      const canonical = canonicalFilePath(path);
      if (canonical) keys.add(canonical);
    }
    for (const sibling of this.opts.store.itemsForPath(item.path, item.instanceId)) {
      const canonical = canonicalFilePath(sibling.path);
      if (canonical) keys.add(canonical);
    }
    return [...keys];
  }

  private tryAcquireMutation(keys: string[]): boolean {
    if (keys.some((key) => this.mutatingPaths.has(key))) return false;
    for (const key of keys) this.mutatingPaths.add(key);
    return true;
  }

  private async acquireMutation(keys: string[]): Promise<void> {
    while (!this.tryAcquireMutation(keys)) {
      await new Promise<void>((resolve) => this.mutationWaiters.push(resolve));
    }
  }

  private releaseMutation(keys: string[]): void {
    for (const key of keys) this.mutatingPaths.delete(key);
    this.mutationWaiters.shift()?.();
  }

  private now(): number {
    return this.opts.clock?.() ?? Date.now();
  }
}

export function assignedToNode(assignedNodeId: string | null | undefined, localNodeId: string): boolean {
  return !assignedNodeId || assignedNodeId === localNodeId;
}

function comparisonFrame(report: InspectionReport, path: string, quality: string): ReviewCompareFrame {
  const listed = report.listingState === "complete";
  return {
    codec: report.videoCodec,
    container: extname(path).slice(1).toUpperCase(),
    quality,
    sizeBytes: report.sizeBytes,
    sizePerHourGb: report.sizePerHourGb,
    durationSec: report.durationSec,
    width: report.width,
    height: report.height,
    bitDepth: report.bitDepth,
    hdr: report.hdr,
    tracks: listed ? `${report.audio.length} audio / ${report.subtitles.length} ${report.subtitles.length === 1 ? "subtitle" : "subtitles"}` : "Track list unavailable",
    audio: listed ? report.audio.map(({ index, language, channels, codec, default: primary, commentary }) =>
      ({ index, language, channels, codec, default: Boolean(primary), ...(commentary ? { commentary } : {}) })) : undefined,
    subtitles: listed ? report.subtitles.map((track) =>
      subtitleTrackLabel(track).replace(/^Subtitle: /, "") + (track.default ? " (default)" : "")) : undefined,
  };
}

function isClosedDb(error: unknown): boolean {
  return error instanceof TypeError && String(error.message).includes("database connection is not open");
}

function jobPhaseOr(value: string, fallback: JobPhase): JobPhase {
  if (
    value === "queued" || value === "held" || value === "paused" || value === "copying"
    || value === "muxing" || value === "creating_stereo" || value === "transcoding" || value === "finishing" || value === "idle"
  ) {
    return value;
  }
  return fallback;
}

export function insideWindow(start: string, end: string, now: Date): boolean {
  const cur = now.getHours() * 60 + now.getMinutes();
  const [sh, sm] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  const s = sh * 60 + sm;
  const e = eh * 60 + em;
  if (s <= e) return cur >= s && cur < e;
  return cur >= s || cur < e;
}



async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function appendWarning(current: string | null, next: string | null): string | null {
  if (!current) return next;
  if (!next) return current;
  return `${current} ${next}`;
}
