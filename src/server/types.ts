export type ArrKind = "radarr" | "sonarr";
export type PlayerKind = "plex" | "jellyfin";
export type MediaType = "movie" | "episode";
export type JobStatus = "queued" | "held" | "paused" | "running" | "succeeded" | "failed" | "cancelled";
export type JobPhase =
  | "queued"
  | "held"
  | "paused"
  | "copying"
  | "muxing"
  | "creating_stereo"
  | "transcoding"
  | "finishing"
  | "idle";
export type ReviewStatus = "pending" | "waiting" | "keeping" | "discarding";
export type PreviewTaskStatus = "queued" | "running" | "ready" | "failed" | "cancelled" | "expired";
export type PreviewWaitReason = "node" | "playback" | "input_lock" | "cache_capacity";
export type PreviewH264Encoder = "h264_nvenc" | "h264_vaapi" | "h264_videotoolbox";
export type PreviewAdmissionKind = "optimize" | "preview";

export type PreviewPreset = "start" | "middle" | "end" | "custom";

export type PreviewRequest = {
  startMs: number;
  durationMs: number;
  originalAudioIndex: number | null;
  sidecarAudioIndex: number | null;
  preset?: PreviewPreset | null;
};

export type PreviewTransformLabels = {
  scale: string;
  audio: string;
  color: string;
  warnings: string[];
};

export type PreviewArtifact = {
  originalClipId: string;
  finishedClipId: string;
  originalFile: string;
  finishedFile: string;
  interval: { startMs: number; durationMs: number };
  originalAudioIndex: number;
  sidecarAudioIndex: number;
  originalVideoIndex?: number;
  sidecarVideoIndex?: number;
  width: number;
  height: number;
  finishedWidth: number;
  finishedHeight: number;
  labels: PreviewTransformLabels;
  tonemap?: boolean;
};

export type PreviewTask = {
  id: string;
  reviewId: string;
  status: PreviewTaskStatus;
  waitReason: PreviewWaitReason | null;
  nodeId: string | null;
  leaseToken: string | null;
  leaseUntil: number | null;
  publicationAllowed: boolean;
  error: string | null;
  request: PreviewRequest;
  sourceRevision: PlaybackFileRevision | null;
  sidecarRevision: PlaybackFileRevision | null;
  cacheKey: string | null;
  bytes: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  artifact: PreviewArtifact | null;
  createdAt: number;
  startedAt: number | null;
  updatedAt: number;
};
export type ReplacementOrigin = "keep" | "direct";
export type PromotionDisposition = "started" | "waiting";
export type SizeCategory = "movie1080p" | "movie4kSdr" | "movie4kHdr" | "tv1080p" | "tv4k" | "tv4kHdr";
export type SuggestionAction = "transcode" | "remux" | "tracks" | "add_stereo" | "search_language" | "search_release";
export type VideoTarget = "hevc" | "av1";

export function parseVideoTarget(value: unknown): VideoTarget | null {
  return value === "hevc" || value === "av1" ? value : null;
}

export type AudioMix = "stereo" | "surround";

export function parseAudioMix(value: unknown): AudioMix | null {
  return value === "stereo" || value === "surround" ? value : null;
}
export type HardwareBackend = "cuda" | "vaapi" | "videotoolbox" | "none";
export const activityOutcomes = ["kept", "discarded", "flagged", "failed", "cancelled", "searched", "removed"] as const;
export type ActivityOutcome = typeof activityOutcomes[number];
export type SeriesSort = "title" | "episodes" | "suggestions";
export type ExclusionKind = "path" | "profile" | "tag" | "title";

export type SizeCaps = {
  movie1080p: number;
  movie4kSdr: number;
  movie4kHdr: number;
  tv1080p: number;
  tv4k: number;
  tv4kHdr: number;
};

export type SuggestionDefaults = {
  removeNonPreferredSubtitles: boolean;
  removeNonPreferredAudio: boolean;
  removeCommentary: boolean;
  addStereo: boolean;
  transcodeToSizeCap: boolean;
  /** Copy and suggestion predicate follow Encode Target; the stored key is historical. */
  transcodeBelowHevc: boolean;
  convertMp4ToMkv: boolean;
  convertIsoToMkv: boolean;
  searchPreferredLanguage: boolean;
  queueNewImports: boolean;
  identifyUnknownLanguages: boolean;
};

export const DEFAULT_SIZE_CAPS: SizeCaps = {
  movie1080p: 2.5,
  movie4kSdr: 6,
  movie4kHdr: 8,
  tv1080p: 1.0,
  tv4k: 4.0,
  tv4kHdr: 6.0,
};

export const DEFAULT_SUGGESTION_DEFAULTS: SuggestionDefaults = {
  removeNonPreferredSubtitles: true,
  removeNonPreferredAudio: true,
  removeCommentary: false,
  addStereo: true,
  transcodeToSizeCap: true,
  transcodeBelowHevc: false,
  convertMp4ToMkv: false,
  convertIsoToMkv: false,
  searchPreferredLanguage: false,
  queueNewImports: false,
  identifyUnknownLanguages: false,
};

export type Settings = {
  preferredLanguage: string;
  additionalLanguages?: string[];
  languageConfirmed: boolean;
  reviewPath: string;
  sizeCaps: SizeCaps;
  suggestionDefaults: SuggestionDefaults;
  movieVideoTarget: VideoTarget;
  tvVideoTarget: VideoTarget;
  concurrency: number;
  conservativeMode: boolean;
  offPeakEnabled: boolean;
  offPeakStart: string;
  offPeakEnd: string;
  localAuthBypass: boolean;
  inspectConcurrency: number;
  writeMode: WriteMode;
  profileAutoAssign: boolean;
  queueNewImportsSince: number;
  /** New and upgraded files at or after this time are identified. Older files are identified only when Suggestions already wants to change them. */
  identifyUnknownLanguagesSince: number;
  queueNewImportWriteMode: ImportWriteMode;
  /** Empty means this machine. Set when a second encode node exists. */
  defaultEncodeNodeId: string;
};

export const DEFAULT_SETTINGS: Settings = {
  preferredLanguage: "eng",
  languageConfirmed: false,
  reviewPath: "",
  sizeCaps: { ...DEFAULT_SIZE_CAPS },
  suggestionDefaults: { ...DEFAULT_SUGGESTION_DEFAULTS },
  movieVideoTarget: "hevc",
  tvVideoTarget: "hevc",
  concurrency: 1,
  conservativeMode: false,
  offPeakEnabled: false,
  offPeakStart: "01:00",
  offPeakEnd: "07:00",
  localAuthBypass: false,
  inspectConcurrency: 1,
  writeMode: "sidecar",
  profileAutoAssign: true,
  queueNewImportsSince: 0,
  identifyUnknownLanguagesSince: 0,
  queueNewImportWriteMode: "sidecar",
  defaultEncodeNodeId: "",
};

export function houseVideoTarget(
  settings: Pick<Settings, "movieVideoTarget" | "tvVideoTarget">,
  type: MediaType,
): VideoTarget {
  return type === "episode" ? settings.tvVideoTarget : settings.movieVideoTarget;
}

export type ArrInstance = {
  id: string;
  kind: ArrKind;
  name: string;
  url: string;
  enabled: boolean;
  hasApiKey: boolean;
};

export type PlayerInstance = {
  id: string;
  kind: PlayerKind;
  name: string;
  url: string;
  enabled: boolean;
  hasToken: boolean;
};

export type AudioTrack = {
  index: number;
  language: string;
  channels: number;
  codec: string;
  title: string;
  untagged: boolean;
  commentary: boolean;
  languagePending?: boolean;
  bitrateBps?: number;
  sizeBytes?: number;
  default?: boolean;
};

export type SubtitleTrack = {
  index: number;
  language: string;
  codec: string;
  title: string;
  untagged: boolean;
  forced: boolean;
  sdh: boolean;
  languagePending?: boolean;
  bitrateBps?: number;
  sizeBytes?: number;
  default?: boolean;
  hearingImpaired?: boolean;
};

export type InspectionReport = {
  sourceSig: string;
  inspectedRevision?: PlaybackFileRevision | null;
  sourceMethod: "ffprobe" | "iso_ffmpeg";
  listingState: "complete" | "iso_unlisted";
  durationSec: number;
  isoPlaylist?: number | null;
  sizeBytes: number;
  sizePerHourGb: number;
  videoCodec: string;
  videoIndex?: number;
  width: number;
  height: number;
  bitDepth: number;
  hdr: "none" | "hdr10" | "hdr10plus" | "dolby_vision";
  doviProfile?: number | null;
  doviCompatId?: number | null;
  audio: AudioTrack[];
  subtitles: SubtitleTrack[];
  hasChapters: boolean;
  hasAttachments: boolean;
  attachmentBytes?: number;
  chapterCount?: number;
  /** Set after an automatic sample of this inspection, so a later suggestion refresh does not sample it again. */
  autoLanguageIdKey?: string;
};

export type SuggestionNowAfter = {
  codec: string | null;
  quality: string | null;
  sizeBytes: number | null;
  sizePerHourGb: number | null;
};

export type Suggestion = {
  id: string;
  itemId: string;
  actions: SuggestionAction[];
  reasons: string[];
  warning: string | null;
  category: SizeCategory;
  estimatedSavingsBytes: number | null;
  now: SuggestionNowAfter;
  after: SuggestionNowAfter;
  dismissed: boolean;
  keepAudio: number[];
  keepAudioLanguages?: Record<string, string>;
  stripAudio: number[];
  keepSubs: number[];
  /** Identified subtitle languages to write when the file is replaced. Keyed by stream index. */
  keepSubsLanguages?: Record<string, string>;
  stripSubs: number[];
  /** Stream index to downmix when add_stereo is set. Missing means the first kept audio track. */
  stereoSource?: number;
  stereoSources?: number[];
  /** When false, the job may skip video encode after mux if remaining size meets the cap or kept audio fills it. Missing means encode (older jobs). */
  mustEncode?: boolean;
};

export type SuggestionListing = Suggestion & {
  fileItemId: string;
  displayTitle: string;
  instanceName?: string;
  type?: LibraryItem["type"];
  href: string;
  quality?: string;
  hasPoster: boolean;
  writeMode: WriteMode;
  destination: "queue" | "review" | "search" | null;
  now: { tracks: string[]; container?: string; tracksAvailable: boolean };
  after: { tracks: string[] };
};

export type LibraryItem = {
  id: string;
  instanceId: string;
  instanceName: string;
  arrId: number;
  arrSeriesId: number | null;
  arrEpisodeFileId: number | null;
  type: MediaType;
  title: string;
  showTitle: string | null;
  season: number | null;
  episode: number | null;
  episodeTitle: string | null;
  path: string;
  sizeBytes: number;
  quality: string;
  resolution: string;
  profile: string;
  tags: string[];
  posterRemoteUrl: string | null;
  hasPoster: boolean;
  sizeExempt: boolean;
  videoTarget?: VideoTarget | null;
  tmdbId?: number | null;
  tvdbId?: number | null;
  titleSlug?: string | null;
  firstSeenAt?: number;
  fileChangedAt?: number;
  keptSizeBytes?: number;
};

export type FileError = {
  itemId: string | null;
  path: string;
  fileName: string;
  displayTitle: string;
  reason: string;
  type?: "movie" | "episode";
  href?: string;
};

export type Job = {
  id: string;
  itemId: string;
  suggestionId: string | null;
  displayTitle: string;
  href?: string;
  status: JobStatus;
  phase: JobPhase;
  progress: number;
  error: string | null;
  warning: string | null;
  runNow: boolean;
  createdAt: number;
  finishedAt: number | null;
  writeMode: WriteMode;
  promoteError: string | null;
  assignedNodeId: string | null;
  nodeId: string | null;
  startedAt: number | null;
  assignedNodeName?: string | null;
  waitingForNode?: boolean;
  dispatchedWriteMode?: WriteMode | null;
  sourceRevision?: PlaybackFileRevision | null;
};

export type ReviewAudioTrack = {
  commentary?: boolean;
  index: number;
  language: string;
  channels: number;
  codec: string;
  default?: boolean;
};

export type ReviewCompareFrame = SuggestionNowAfter & {
  durationSec: number;
  tracks: string;
  audio?: ReviewAudioTrack[];
  subtitles?: string[];
  container?: string;
  width?: number;
  height?: number;
  bitDepth?: number;
  hdr?: InspectionReport["hdr"];
  videoEncoded?: boolean;
};

export type ReviewItem = {
  id: string;
  jobId: string;
  itemId: string;
  displayTitle: string;
  status: ReviewStatus;
  flagged: boolean;
  flagReason: string | null;
  sourcePath: string;
  sidecarPath: string;
  source: ReviewCompareFrame;
  sidecar: ReviewCompareFrame;
  error: string | null;
  nodeName?: string | null;
  encodeApi?: string | null;
  gpuName?: string | null;
  encodeMs?: number | null;
  stageMs?: import("./stage-timing.ts").StageTimes;
  intentOrigin?: ReplacementOrigin | null;
  intentRequestedAt?: number | null;
  waitReason?: string | null;
  sourceRevision?: PlaybackFileRevision | null;
  sidecarRevision?: PlaybackFileRevision | null;
  mutationStarted?: boolean;
  cancellable?: boolean;
};

export type HistoryComparison = Pick<ReviewItem, "nodeName" | "encodeMs" | "stageMs" | "intentOrigin" | "flagReason"> & {
  before: ReviewCompareFrame;
  after: ReviewCompareFrame;
  warning?: string | null;
};

export type RecoveredSizes = {
  beforeBytes: number;
  afterBytes?: number;
  beforeContainer?: string;
  afterContainer: "MKV";
};

export type HistoryRow = {
  id: string;
  itemId: string;
  displayTitle: string;
  outcome: ActivityOutcome;
  comparison?: HistoryComparison;
  recovered?: RecoveredSizes;
  error?: string;
  bytesSaved: number;
  createdAt: number;
  href?: string;
};

export type ActivityDay = { dayStart: number; bytesSaved: number; outcomes: ActivityOutcomes };
export type ActivityWeek = { weekStart: number; bytesSaved: number; files: number };

export type ActivityOutcomes = {
  kept: number;
  discarded: number;
  flagged: number;
  failed: number;
  cancelled: number;
  searched: number;
  removed: number;
};

export type HardwareInfo = {
  backend: HardwareBackend;
  cuda: boolean;
  vaapi: boolean;
  videotoolbox?: boolean;
  av1: boolean;
  reason: string | null;
  vaapiDevice?: string | null;
  gpuName?: string | null;
  /** Intel Quick Sync encoders are listed; encode uses QSV under the VAAPI backend. */
  qsv?: boolean;
};

export type HomePayload = {
  filesOptimized: number;
  spaceSavedBytes: number;
  suggestions: number;
  queued: number;
  review: number;
  errors: number;
  recent: HistoryRow[];
  status: string;
  savingsByWeek: ActivityWeek[];
  activityByDay: ActivityDay[];
  outcomes: ActivityOutcomes;
};

export type WidgetPayload = {
  status: string;
  queued: number;
  review: number;
  suggestions: number;
  failed: number;
  runningTitle: string | null;
  runningPhase: JobPhase | null;
  runningProgress: number | null;
};

export type SearchHit = {
  itemId: string;
  type: MediaType;
  displayTitle: string;
  instanceName: string;
  href: string;
};

export type PlanOrigin = "bulk" | "custom";
export type WriteMode = "sidecar" | "direct";
/** How an automatic Arr import finishes. `follow` uses Write finished files when the job starts. */
export type ImportWriteMode = "sidecar" | "follow" | "direct";

export function isImportWriteMode(value: unknown): value is ImportWriteMode {
  return value === "sidecar" || value === "follow" || value === "direct";
}

/** Settings saved before this value was named `follow` stored `default`. */
export function readImportWriteMode(value: unknown): ImportWriteMode | null {
  if (value === "default") return "follow";
  return isImportWriteMode(value) ? value : null;
}
export type OutputContainer = "mkv";

export type VideoCopy = { kind: "copy" };
export type VideoSizeTranscode = {
  kind: "size";
  codec: VideoTarget;
  targetBytes: number;
  downscale1080p: boolean;
  bitDepth: number;
  /** False: bulk size-cap encode that may be skipped after mux. Missing/true: encode must run (codec, Force, or custom). */
  mustEncode?: boolean;
};
export type VideoQualityTranscode = {
  kind: "quality";
  codec: VideoTarget;
  quality: number;
  downscale1080p: boolean;
  bitDepth: number;
};
export type VideoIntent = VideoCopy | VideoSizeTranscode | VideoQualityTranscode;

export type AudioKeep = { op: "keep"; index: number; language?: string };
export type AudioRemove = { op: "remove"; index: number };
export type AudioReplaceAac = { op: "replace_aac"; index: number };
export type AudioReplaceDownmix = { op: "replace_downmix"; index: number; channels: number };
export type AudioAddDownmix = { op: "add_downmix"; index: number; channels: number };
export type AudioOp = AudioKeep | AudioRemove | AudioReplaceAac | AudioReplaceDownmix | AudioAddDownmix;

export type SubtitleKeep = { op: "keep"; index: number; language?: string };
export type SubtitleRemove = { op: "remove"; index: number };
export type SubtitleOp = SubtitleKeep | SubtitleRemove;

export function keepWritesLanguage(op: AudioOp | SubtitleOp): boolean {
  return op.op === "keep" && Boolean(op.language) && op.language !== "und";
}

export type ExecutablePlan = {
  approvedInput?: { revision: PlaybackFileRevision; listedBytes: number; tracks: string | null };
  origin: PlanOrigin;
  video: VideoIntent;
  audio: AudioOp[];
  subtitles: SubtitleOp[];
  container: OutputContainer;
  // Jobs saved before MP4 conversion omit this field and retain the old encode path.
  remuxInput?: boolean;
  writeMode: WriteMode;
  /** When true, this sidecar or direct choice stays even if Write finished files changes later. Use Write finished files leaves this false. */
  writeModeLocked?: boolean;
  warning: string | null;
  reasons: string[];
  estimatedOutputBytes: number | null;
  category: SizeCategory;
};

// Older browsers and saved jobs can still request a filter that the worker no longer runs.
export function usesRetiredPreset(video: unknown): boolean {
  return typeof video === "object" && video !== null && ("restoration" in video || "restorationMode" in video);
}

export const RETIRED_PRESET = "Polisharr no longer supports this preset. Choose a new video plan.";

export function planHasVideoTranscode(plan: ExecutablePlan): boolean {
  return plan.video.kind !== "copy";
}

export function effectiveWriteMode(plan: ExecutablePlan, house: WriteMode): WriteMode {
  if (plan.writeModeLocked === true) return plan.writeMode;
  if (plan.writeModeLocked === false) return house;
  if (plan.origin === "custom") return plan.writeMode;
  return house;
}

export function profileAssignmentEligible(opts: {
  autoAssign: boolean;
  sizeExempt: boolean;
  plan: ExecutablePlan;
}): boolean {
  return opts.autoAssign && !opts.sizeExempt && planHasVideoTranscode(opts.plan);
}

export type CustomAudioAction = "keep" | "remove" | "replace_aac" | "replace_downmix" | "add_downmix";
export type CustomAudioChoice = {
  index: number;
  action: CustomAudioAction;
  channels?: number;
};
export type CustomSubtitleChoice = {
  index: number;
  action: "keep" | "remove";
};
export type CustomVideoDraft =
  | { mode: "copy"; downscale1080p?: boolean }
  | { mode: "size"; targetBytes: number; codec?: VideoTarget; downscale1080p?: boolean }
  | { mode: "quality"; quality: number; codec?: VideoTarget; downscale1080p?: boolean };
export type CustomPlanDraft = {
  remuxToMkv?: boolean;
  video?: CustomVideoDraft;
  audio?: CustomAudioChoice[];
  subtitles?: CustomSubtitleChoice[];
  writeMode?: WriteMode | "default";
};
export type PlanFieldError = { field: string; message: string };
export type CustomPlanOk = { ok: true; plan: ExecutablePlan };
export type CustomPlanFail = { ok: false; errors: PlanFieldError[] };
export type CustomPlanResult = CustomPlanOk | CustomPlanFail;

export const PLAYBACK_HISTORY_DAYS = 30;
export const PLAYBACK_DIAGNOSTIC_DAYS = 7;
export const PLAYBACK_HISTORY_MAX = 50_000;
export const PLAYBACK_POLL_MS = 10_000;
export const PLAYBACK_REQUEST_TIMEOUT_MS = 5_000;
export const PLAYBACK_STALE_MS = 30_000;
export const PLAYBACK_IDLE_COOLDOWN_MS = 30_000;
export const PLAYBACK_IDLE_OBSERVATIONS = 2;
export const PLAYBACK_REPLACEMENT_PREFLIGHT_MS = 5_000;
export const PLAYBACK_SOURCE_CACHE_MS = 60_000;
export const PLAYBACK_MAX_SESSIONS = 1_000;
export const PLAYBACK_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const PLAYBACK_SOURCE_CONCURRENCY = 2;
export const PLAYBACK_OCCURRENCE_MISS_POLLS = 2;
export const PLAYBACK_REASON_MAX_CHARS = 240;
export const PLAYBACK_TEXT_MAX_CHARS = 240;

export type PlaybackHealthStatus =
  | "off"
  | "unknown"
  | "idle"
  | "playing"
  | "stale"
  | "error"
  | "incomplete"
  | "unavailable";

export type PlaybackCredentialKind = "apiKey" | "userToken" | "unknown";

export type PlaybackMatchOutcome = "matched" | "unmatched" | "ambiguous" | "remote";

export type PlaybackConnectionSettings = {
  connectionId: string;
  observePlayback: boolean;
  retainHistory: boolean;
  protectNodes: boolean;
  protectedNodeIds: string[];
  protectReplacement: boolean;
  coveredArrInstanceIds: string[];
};

export type PlaybackFileRevision = {
  birthtimeMs?: number;
  canonicalPath: string;
  sizeBytes: number | null;
  mtimeMs: number | null;
  fileId: string | null;
  contentHash?: string | null;
};

export type PlaybackSelectedTracks = {
  audioStreamIndex: number | null;
  subtitleStreamIndex: number | null;
};

export type PlaybackOccurrence = {
  id: string;
  connectionId: string;
  deviceId: string;
  deviceLabel: string;
  sessionId: string;
  itemId: string;
  mediaSourceId: string;
  itemName: string;
  playMethod: string | null;
  mediaType: string | null;
  isPaused: boolean | null;
  reasons: string[];
  rawReasons: string[];
  reasonFamily: string | null;
  selectedTracks: PlaybackSelectedTracks;
  match: PlaybackMatchOutcome;
  libraryItemIds: string[];
  path: string | null;
  revision: PlaybackFileRevision | null;
  startedAt: number;
  lastSeenAt: number;
  endedAt: number | null;
  gap: boolean;
};

export type PlaybackConnectionHealth = {
  connectionId: string;
  observePlayback: boolean;
  status: PlaybackHealthStatus;
  lastSuccessAt: number | null;
  lastError: string | null;
  complete: boolean;
  credentialKind: PlaybackCredentialKind;
  householdVisible: boolean;
  stale: boolean;
};

export const PLAYBACK_REASON_FAMILIES = [
  "audio",
  "video",
  "subtitle",
  "container",
  "bitrate",
  "other",
  "unknown",
  "mixed",
] as const;
export type PlaybackReasonFamily = (typeof PLAYBACK_REASON_FAMILIES)[number];

export type PlaybackRecommendationKind =
  | "add_stereo"
  | "try_existing_stereo"
  | "subtitle_guidance"
  | "video_constraint"
  | "bitrate_suggestion"
  | "container_guidance"
  | "none";

export type PlaybackRecommendation = {
  kind: PlaybackRecommendationKind;
  explanation: string;
  canRepair: boolean;
  openEditor: boolean;
  draft: CustomPlanDraft | null;
  suggestionId: string | null;
};

export type PlaybackAfterKeepStatus = "observed_direct" | "not_yet_observed" | "context_changed" | "none";

export type PlaybackAfterKeep = {
  status: PlaybackAfterKeepStatus;
  sentence: string | null;
};

export type PlaybackDismissal = {
  id: string;
  connectionId: string;
  deviceId: string;
  reasonFamily: string | null;
  revision: PlaybackFileRevision | null;
  match: PlaybackMatchOutcome;
  libraryItemIds: string[];
  path: string | null;
  jellyfinItemId: string;
  dismissedAt: number;
};

export type PlaybackDiagnostic = {
  id: string;
  connectionId: string;
  connectionName: string;
  deviceId: string;
  deviceLabel: string;
  itemName: string;
  libraryItemIds: string[];
  itemId: string | null;
  href: string | null;
  jellyfinItemId: string;
  reasonFamily: PlaybackReasonFamily;
  summary: string;
  rawReasons: string[];
  playMethod: string | null;
  match: PlaybackMatchOutcome;
  occurrenceCount: number;
  lastSeenAt: number;
  startedAt: number;
  revision: PlaybackFileRevision | null;
  path: string | null;
  selectedTracks: PlaybackSelectedTracks;
  recommendation: PlaybackRecommendation;
  afterKeep: PlaybackAfterKeep;
};

export const AFTER_KEEP_OBSERVED = "Direct playback observed on this device after Keep.";
export const AFTER_KEEP_NOT_YET = "Not yet observed.";
