import type {
  ExecutablePlan, AudioTrack, SubtitleTrack, CustomPlanDraft, JobStatus, ReviewStatus, WriteMode, VideoTarget,
  ActivityDay, ActivityOutcomes, ActivityWeek, HistoryComparison, RecoveredSizes,
  PlaybackSelectedTracks, ReviewAudioTrack, ReviewCompareFrame as MeasuredFrame, SeriesSort, SuggestionListing,
} from "../server/types";
import type { VerificationPage } from "../episode-verification";
import type { QueueRequest, QueueSummary } from "../queue-view";
import { invalidateCache, markCacheStale, prefetchOnce, readCached, writeCached } from "./cache";
export type { ExecutablePlan, CustomPlanDraft, ActivityDay, ActivityOutcomes, ActivityWeek, HistoryComparison, ReviewAudioTrack, SeriesSort };

async function connectionTest(path: string): Promise<{ ok: boolean; message?: string }> {
  const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" } });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
  if (!res.ok) return { ok: false, message: data.message || data.error || `Request failed (${res.status})` };
  return { ok: data.ok !== false, message: data.message };
}

function invalidateAfterMutation(path: string): void {
  if (path.startsWith("/api/alerts/test")) return;
  if (path === "/api/library/refresh") {
    markCacheStale(["/api/library/", "/api/home", "/api/work", "/api/suggestions", "/api/errors", "/api/inspect/"]);
    return;
  }
  if (path.startsWith("/api/settings")) {
    invalidateCache("/api/settings");
    invalidateCache("/api/auth/status");
    markCacheStale(["/api/nodes", "/api/home", "/api/suggestions", "/api/library/"]);
    return;
  }
  if (path.startsWith("/api/nodes")) {
    invalidateCache("/api/nodes");
    markCacheStale(["/api/jobs", "/api/home", "/api/work"]);
    return;
  }
  if (path.startsWith("/api/exclusions")) {
    invalidateCache("/api/exclusions");
    markCacheStale(["/api/suggestions", "/api/library/", "/api/home", "/api/work"]);
    return;
  }
  if (path.startsWith("/api/playback/")) {
    invalidateCache("/api/playback/");
    markCacheStale(["/api/jobs", "/api/home", "/api/work"]);
    return;
  }
  invalidateCache();
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; errors?: { message?: string }[]; removed?: boolean };
  if (!res.ok) {
    const message = data.error || data.errors?.[0]?.message || `Request failed (${res.status})`;
    if (data.removed === true) throw new RemovedFileError(message);
    throw new Error(message);
  }
  if (method === "GET") writeCached(path, data);
  else invalidateAfterMutation(path);
  return data;
}

export function cachedGet<T>(path: string): T | undefined {
  return readCached<T>(path);
}

export function playbackListPath(observations: boolean, query: PlaybackListParams = {}): string {
  const base = observations ? "/api/playback/observations" : "/api/playback/diagnostics";
  return `${base}?${playbackQuery(query)}`;
}

export function prefetchPageData(route: string): void {
  const warm = (path: string) => {
    void prefetchOnce(path, () => req(path)).catch(() => undefined);
  };
  switch (route) {
    case "/":
      warm("/api/home");
      break;
    case "/movies":
      warm("/api/library/movies?offset=0&limit=50&sort=title");
      warm("/api/nodes");
      warm("/api/settings");
      break;
    case "/series":
      warm("/api/library/series?offset=0&limit=50&sort=title");
      warm("/api/nodes");
      warm("/api/settings");
      break;
    case "/suggestions":
      warm("/api/suggestions?q=&offset=0&limit=50&sort=title");
      warm("/api/nodes");
      break;
    case "/queue":
      warm("/api/jobs?offset=0&limit=50&view=auto");
      warm("/api/nodes");
      break;
    case "/review":
      warm("/api/review?offset=0&limit=50");
      break;
    case "/playback":
      warm("/api/playback/settings");
      warm(playbackListPath(false, { offset: 0, limit: 50, days: 7 }));
      break;
    case "/errors":
      warm("/api/errors?offset=0&limit=50");
      break;
    case "/history":
      warm("/api/history?offset=0&limit=50&outcome=&q=");
      break;
    case "/settings":
      warm("/api/settings");
      break;
  }
}

export function warmAllSections(): () => void {
  let cancelled = false;
  const batches: string[][] = [
    ["/api/home", "/api/settings", "/api/nodes"],
    ["/api/library/movies?offset=0&limit=50&sort=title", "/api/library/series?offset=0&limit=50&sort=title"],
    ["/api/suggestions?q=&offset=0&limit=50&sort=title", "/api/jobs?offset=0&limit=50&view=auto"],
    ["/api/review?offset=0&limit=50", "/api/history?offset=0&limit=50&outcome=&q=", "/api/errors?offset=0&limit=50"],
    ["/api/playback/settings", playbackListPath(false, { offset: 0, limit: 50, days: 7 })],
    ["/api/hardware", "/api/exclusions"],
  ];

  async function run() {
    for (const batch of batches) {
      if (cancelled) return;
      await Promise.allSettled(
        batch.map((path) => prefetchOnce(path, () => req(path))),
      );
    }
  }

  const idle = typeof window !== "undefined" && "requestIdleCallback" in window
    ? window.requestIdleCallback(() => void run(), { timeout: 500 })
    : undefined;
  const timer = idle === undefined ? setTimeout(() => void run(), 150) : undefined;
  return () => {
    cancelled = true;
    if (idle !== undefined && typeof window !== "undefined" && "cancelIdleCallback" in window) {
      window.cancelIdleCallback(idle);
    }
    if (timer !== undefined) clearTimeout(timer);
  };
}

export class RemovedFileError extends Error {}

export const api = {
  health: () => req<{ ok: boolean; service?: string; version?: string }>("/api/health"),
  work: (signal?: AbortSignal) => req<WorkSnapshot>("/api/work", { signal }),
  status: () => req<{ authenticated: boolean; firstRun: FirstRun; version?: string; role?: "standalone" | "master" | "worker" }>("/api/auth/status"),
  worker: (signal?: AbortSignal) => req<WorkerStatus>("/api/worker", { signal }),
  setup: (username: string, password: string) => req("/api/auth/setup", { method: "POST", body: JSON.stringify({ username, password }) }),
  login: (username: string, password: string) => req("/api/auth/login", { method: "POST", body: JSON.stringify({ username, password }) }),
  logout: () => req("/api/auth/logout", { method: "POST" }),
  settings: () => prefetchOnce("/api/settings", () => req<SettingsPayload>("/api/settings")),
  saveSettings: (body: Record<string, unknown>) => req("/api/settings", { method: "PUT", body: JSON.stringify(body) }),
  testAlert: () => req<{ ok: true }>("/api/alerts/test", { method: "POST" }),
  testAlertEmail: () => req<{ ok: true }>("/api/alerts/test-email", { method: "POST" }),
  testAlertDiscord: () => req<{ ok: true }>("/api/alerts/test-discord", { method: "POST" }),
  mintWebhookToken: () => req<{ token: string; url: string }>("/api/settings/webhook-token", { method: "POST" }),
  mintWidgetKey: () => req<{ key: string }>("/api/settings/widget-key", { method: "POST" }),
  mintClusterToken: () => req<{ token: string }>("/api/settings/cluster-token", { method: "POST" }),
  mintMcpToken: () => req<{ token: string }>("/api/settings/mcp-token", { method: "POST" }),
  nodes: (signal?: AbortSignal) => signal
    ? req<NodesPayload>("/api/nodes", { signal })
    : prefetchOnce("/api/nodes", () => req<NodesPayload>("/api/nodes")),
  changePassword: (username: string, password: string) =>
    req("/api/auth/password", { method: "POST", body: JSON.stringify({ username, password }) }),
  hardware: () => prefetchOnce("/api/hardware", () => req<Hardware>("/api/hardware")),
  saveInstance: (body: Record<string, unknown>) => req<{ ok: true; id: string }>("/api/integrations", { method: "POST", body: JSON.stringify(body) }),
  testInstance: (id: string) => connectionTest(`/api/integrations/${id}/test`),
  deleteInstance: (id: string) => req(`/api/integrations/${id}`, { method: "DELETE" }),
  refresh: () => req<{ errors: string[] }>("/api/library/refresh", { method: "POST" }),
  movies: (offset = 0, limit = 50, sort: "title" | "size" | "quality" = "title", work = false, query = "", signal?: AbortSignal) =>
    req<LibraryPage<LibraryRow>>(`/api/library/movies?offset=${offset}&limit=${limit}&sort=${sort}${work ? "&work=1" : ""}${query ? `&q=${encodeURIComponent(query)}` : ""}`, { signal }),
  series: (offset = 0, limit = 50, sort: SeriesSort = "title", work = false, query = "", signal?: AbortSignal) =>
    req<LibraryPage<SeriesSummary>>(`/api/library/series?offset=${offset}&limit=${limit}&sort=${sort}${work ? "&work=1" : ""}${query ? `&q=${encodeURIComponent(query)}` : ""}`, { signal }),
  verification: (instance: string, series: number, offset: number, flagged: boolean, signal: AbortSignal) =>
    req<VerificationPage>(`/api/library/series/${encodeURIComponent(instance)}/${series}/verification?offset=${offset}&limit=50&flagged=${flagged ? 1 : 0}`, { signal }),
  verifyEpisodes: (instance: string, series: number) =>
    req<VerificationPage>(`/api/library/series/${encodeURIComponent(instance)}/${series}/verification`, { method: "POST" }),
  cancelVerification: (instance: string, series: number) =>
    req(`/api/library/series/${encodeURIComponent(instance)}/${series}/verification`, { method: "DELETE" }),
  seriesEpisodes: (instanceId: string, seriesId: number, offset = 0, limit = 50, work = false, query = "", signal?: AbortSignal) =>
    req<LibraryPage<LibraryRow>>(`/api/library/series/${encodeURIComponent(instanceId)}/${seriesId}/episodes?offset=${offset}&limit=${limit}${work ? "&work=1" : ""}${query ? `&q=${encodeURIComponent(query)}` : ""}`, { signal }),
  title: (id: string, fast = false) => req<{
    item: LibraryRow;
    hardware: Hardware;
    av1Available?: boolean;
    settings: { writeMode: WriteMode; movieVideoTarget: VideoTarget; tvVideoTarget: VideoTarget; preferredLanguage?: string; additionalLanguages?: string[] };
    languageId?: { available?: boolean };
    pgsOcr?: { available?: boolean };
    playback?: PlaybackTitleSummary;
  }>(`/api/library/items/${id}${fast ? "?fast=1" : ""}`),
  titleLinks: (id: string, signal?: AbortSignal) => req<{ links: ExternalLink[] }>(`/api/library/items/${id}/links`, { signal }),
  previewPlan: async (id: string, draft: CustomPlanDraft, signal?: AbortSignal) => {
    const res = await fetch(`/api/library/items/${id}/plan`, {
      signal,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ draft }),
    });
    return (await res.json()) as { ok?: boolean; plan?: ExecutablePlan; errors?: Array<{ field: string; message: string }>; error?: string };
  },
  queueCustom: (id: string, draft: CustomPlanDraft, runNow = false, assignedNodeId?: string, playbackDiagnosticId?: string) =>
    req<{ ok: true; id: string; plan: ExecutablePlan }>(`/api/library/items/${id}/queue`, { method: "POST", body: JSON.stringify({ draft, runNow, assignedNodeId, playbackDiagnosticId }) }),
  requestSearch: (id: string, action: "search-preferred" | "replace-search" | "retry-search") =>
    req<{ ok: true; healthyCount?: number; suggestionCount?: number }>(`/api/library/items/${id}/${action}`, {
      method: "POST",
      body: JSON.stringify({ confirm: true }),
    }),
  untrackItem: (id: string) =>
    req<{ ok: true; healthyCount?: number; suggestionCount?: number }>(`/api/library/items/${id}/untrack`, {
      method: "POST",
      body: JSON.stringify({ confirm: true }),
    }),
  untrackSeries: (instanceId: string, seriesId: number) =>
    req(`/api/library/series/${encodeURIComponent(instanceId)}/${seriesId}/untrack`, {
      method: "POST",
      body: JSON.stringify({ confirm: true }),
    }),
  detectLanguage: (id: string, trackIndex: number, startSec?: number) =>
    req<{
      ok?: boolean;
      language?: string;
      languageName?: string;
      probability?: number;
      startSec?: number;
      suggestedNextSec?: number;
      durationSec?: number;
      reason?: string;
    }>(`/api/library/items/${id}/detect-language`, { method: "POST", body: JSON.stringify({ trackIndex, startSec }) }),
  applyLanguage: (id: string, trackIndex: number, language: string, probability: number) =>
    req<{ ok?: boolean; language?: string; languageName?: string; item?: LibraryRow }>(
      `/api/library/items/${id}/apply-language`,
      { method: "POST", body: JSON.stringify({ trackIndex, language, probability }) },
    ),
  detectSubtitleLanguage: (id: string, trackIndex: number, startSec?: number) =>
    req<{
      ok?: boolean;
      language?: string;
      languageName?: string;
      probability?: number;
      startSec?: number;
      suggestedNextSec?: number;
      durationSec?: number;
      reason?: string;
    }>(`/api/library/items/${id}/detect-subtitle-language`, { method: "POST", body: JSON.stringify({ trackIndex, startSec }) }),
  applySubtitleLanguage: (id: string, trackIndex: number, language: string, probability: number) =>
    req<{ ok?: boolean; language?: string; languageName?: string; item?: LibraryRow }>(
      `/api/library/items/${id}/apply-subtitle-language`,
      { method: "POST", body: JSON.stringify({ trackIndex, language, probability }) },
    ),
  syncProfiles: () => req<{ results: Array<{ instanceId: string; created: string[]; updated: string[]; failed: string[] }> }>("/api/settings/profiles/sync", { method: "POST" }),
  inspect: (signal?: AbortSignal) => req<InspectState>("/api/inspect/status", { signal }),
  recheckFile: (id: string) => req<{ ok: true }>(`/api/library/items/${encodeURIComponent(id)}/recheck`, { method: "POST" }),
  errors: (offset = 0, limit = 50, query = "", signal?: AbortSignal) =>
    req<LibraryPage<FileError>>(`/api/errors?offset=${offset}&limit=${limit}${query ? `&q=${encodeURIComponent(query)}` : ""}`, { signal }),
  suggestions: (q = "", filters: SuggestionFilters = {}, offset = 0, limit = 50, sort: "title" | "savings" = "title", signal?: AbortSignal) => {
    const params = new URLSearchParams({ q, offset: String(offset), limit: String(limit), sort });
    for (const [key, value] of Object.entries(filters)) if (value !== undefined) params.set(key, String(value));
    return req<LibraryPage<SuggestionRow>>(`/api/suggestions?${params}`, { signal });
  },
  queueFiltered: (
    q: string,
    filters: SuggestionFilters,
    assignedNodeId?: string,
    batch?: { sort?: "title" | "savings"; limit?: number },
  ) =>
    req<{ queued: number; skipped: number }>("/api/suggestions/queue-filtered", {
      method: "POST",
      body: JSON.stringify({ q, filters, assignedNodeId, sort: batch?.sort, limit: batch?.limit }),
    }),
  queueSelected: (ids: string[], assignedNodeId?: string) =>
    req<{ queued: number; skipped: number }>("/api/suggestions/queue-selected", {
      method: "POST", body: JSON.stringify({ ids, assignedNodeId }),
    }),
  dismiss: (id: string) => req(`/api/suggestions/${id}/dismiss`, { method: "POST" }),
  queue: (body: Record<string, unknown>) => req("/api/queue", { method: "POST", body: JSON.stringify(body) }),
  jobs: (offset = 0, limit = 50, view?: QueueRequest, signal?: AbortSignal) =>
    req<LibraryPage<JobRow>>(`/api/jobs?offset=${offset}&limit=${limit}${view ? `&view=${view}` : ""}`, { signal }),
  cancel: (id: string) => req(`/api/jobs/${id}/cancel`, { method: "POST" }),
  cancelAll: () => req<{ ok: true; cancelled: number }>("/api/jobs/cancel-all", { method: "POST" }),
  removeJob: (id: string) => req(`/api/jobs/${id}`, { method: "DELETE" }),
  clearFinishedJobs: () => req<{ ok: true; removed: number }>("/api/jobs/finished", { method: "DELETE" }),
  runNow: (id: string) => req(`/api/jobs/${id}/run-now`, { method: "POST" }),
  pauseJob: (id: string) => req(`/api/jobs/${id}/pause`, { method: "POST" }),
  resumeJob: (id: string) => req(`/api/jobs/${id}/resume`, { method: "POST" }),
  reorderJobs: (ids: string[]) => req("/api/jobs/reorder", { method: "POST", body: JSON.stringify({ ids }) }),
  jobLogs: (id: string) => req<{ log: string }>(`/api/jobs/${id}/logs`),
  review: (offset = 0, limit = 50, signal?: AbortSignal) => req<LibraryPage<ReviewRow>>(`/api/review?offset=${offset}&limit=${limit}`, { signal }),
  keep: (id: string) => req<{ ok: true; accepted: true; disposition: "started" | "waiting" }>(`/api/review/${id}/keep`, { method: "POST" }),
  cancelKeep: (id: string) => req(`/api/review/${id}/cancel-keep`, { method: "POST" }),
  keepSelected: (ids: string[]) => req<{ accepted: number; skipped: number; started?: number; waiting?: number }>("/api/review/keep-selected", { method: "POST", body: JSON.stringify({ ids }) }),
  keepAll: () => req<{ accepted: number; skipped: number; started?: number; waiting?: number }>("/api/review/keep-all", { method: "POST" }),
  discard: (id: string) => req(`/api/review/${id}/discard`, { method: "POST" }),
  requeueFlagged: (id: string) => req<{ ok: true; id: string }>(`/api/review/${id}/requeue`, { method: "POST" }),
  encodeAgain: (id: string) => req<{ ok: true; id: string }>(`/api/review/${id}/encode-again`, { method: "POST" }),
  requestReviewPreview: (reviewId: string, body: PreviewRequestBody) =>
    req<PreviewStatus>(`/api/review/${encodeURIComponent(reviewId)}/previews`, { method: "POST", body: JSON.stringify(body) }),
  reviewPreviewStatus: (reviewId: string, taskId: string, init?: RequestInit) =>
    req<PreviewStatus>(`/api/review/${encodeURIComponent(reviewId)}/previews/${encodeURIComponent(taskId)}`, init),
  cancelReviewPreview: (reviewId: string, taskId: string) =>
    req<{ ok: true }>(`/api/review/${encodeURIComponent(reviewId)}/previews/${encodeURIComponent(taskId)}/cancel`, { method: "POST" }),
  history: (offset = 0, limit = 50, outcome: HistoryRow["outcome"] | "" = "", q = "", range?: { from: number; until: number }, signal?: AbortSignal) => {
    const dates = range ? `&from=${range.from}&until=${range.until}` : "";
    return req<LibraryPage<HistoryRow>>(`/api/history?offset=${offset}&limit=${limit}&outcome=${outcome}&q=${encodeURIComponent(q)}${dates}`, { signal });
  },
  home: (signal?: AbortSignal) => req<HomePayload>("/api/home", { signal }),
  search: (q: string, signal?: AbortSignal) => req<{ items: SearchHit[] }>(`/api/search?q=${encodeURIComponent(q)}`, { signal }),
  force: (id: string) => req(`/api/library/items/${id}/force`, { method: "POST" }),
  stereo: (id: string) => req(`/api/library/items/${id}/stereo`, { method: "POST" }),
  exempt: (id: string, exempt: boolean) => req(`/api/library/items/${id}/exempt`, { method: "POST", body: JSON.stringify({ exempt }) }),
  setItemVideoTarget: (id: string, videoTarget: "hevc" | "av1" | null) =>
    req<{ item: LibraryRow; healthyCount: number; suggestionCount: number }>(`/api/library/items/${id}/video-target`, { method: "POST", body: JSON.stringify({ videoTarget }) }),
  setSeriesVideoTarget: (instanceId: string, seriesId: number, videoTarget: "hevc" | "av1" | null) =>
    req<{ videoTarget: "hevc" | "av1" | null; healthyCount: number; suggestionCount: number }>(
      `/api/library/series/${encodeURIComponent(instanceId)}/${seriesId}/video-target`,
      { method: "POST", body: JSON.stringify({ videoTarget }) },
    ),
  setSeriesAudioMix: (instanceId: string, seriesId: number, audioMix: "stereo" | "surround" | null) =>
    req<{ audioMix: "stereo" | "surround" | null; healthyCount: number; suggestionCount: number }>(
      `/api/library/series/${encodeURIComponent(instanceId)}/${seriesId}/audio-mix`,
      { method: "POST", body: JSON.stringify({ audioMix }) },
    ),
  optimizeShow: (instanceId: string, seriesId: number, assignedNodeId?: string) =>
    req<{ queued: number; skipped: number }>(`/api/library/series/${encodeURIComponent(instanceId)}/${seriesId}/optimize`, {
      method: "POST",
      body: JSON.stringify({ assignedNodeId }),
    }),
  saveNode: (id: string, body: { concurrency?: number; enabled?: boolean }) =>
    req<{ ok: true; node: ClusterNode }>(`/api/nodes/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteNode: (id: string) => req<NodesPayload>(`/api/nodes/${encodeURIComponent(id)}`, { method: "DELETE" }),
  assignJob: (id: string, nodeId: string) =>
    req(`/api/jobs/${encodeURIComponent(id)}/assign`, { method: "POST", body: JSON.stringify({ nodeId }) }),
  moveJobToOpenNode: (id: string) =>
    req<{ ok: true; nodeId: string; nodeName: string }>(`/api/jobs/${encodeURIComponent(id)}/move-open`, { method: "POST" }),
  moveWaitingToOpenNodes: () =>
    req<{ ok: true; moved: number; skipped: number }>("/api/jobs/move-open", { method: "POST" }),
  exclusions: () => prefetchOnce("/api/exclusions", () => req<{ exclusions: Exclusion[] }>("/api/exclusions")),
  addExclusion: (kind: Exclusion["kind"], value: string) =>
    req<{ exclusions: Exclusion[] }>("/api/exclusions", { method: "POST", body: JSON.stringify({ kind, value }) }),
  deleteExclusion: (id: string) => req<{ exclusions: Exclusion[] }>(`/api/exclusions/${id}`, { method: "DELETE" }),
  playbackSettings: (signal?: AbortSignal) => signal
    ? req<PlaybackSettingsPayload>("/api/playback/settings", { signal })
    : prefetchOnce("/api/playback/settings", () => req<PlaybackSettingsPayload>("/api/playback/settings")),
  savePlaybackSettings: (body: { connections: PlaybackConnectionUpdate[] }) =>
    req<PlaybackSettingsPayload>("/api/playback/settings", { method: "PUT", body: JSON.stringify(body) }),
  testPlaybackAccess: (id: string) =>
    req<{ ok: boolean; playback?: { householdVisible?: boolean; message?: string | null; kind?: string } }>(
      `/api/playback/connections/${encodeURIComponent(id)}/test`,
      { method: "POST" },
    ),
  playbackDiagnostics: (query: PlaybackListParams = {}, signal?: AbortSignal) =>
    req<PlaybackListPage<PlaybackDiagnostic>>(playbackListPath(false, query), { signal }),
  playbackObservations: (query: PlaybackListParams = {}, signal?: AbortSignal) =>
    req<PlaybackListPage<PlaybackObservation>>(playbackListPath(true, query), { signal }),
  dismissPlaybackDiagnostic: (id: string) =>
    req<{ ok: true }>(`/api/playback/diagnostics/${encodeURIComponent(id)}/dismiss`, { method: "POST" }),
  playbackRepairDraft: (id: string) =>
    req<PlaybackRepairDraft>(`/api/playback/diagnostics/${encodeURIComponent(id)}/repair-draft`, { method: "POST" }),
  clearPlaybackHistory: () =>
    req<{ ok: true }>(`/api/playback/history`, { method: "DELETE" }),
};

function playbackQuery(query: PlaybackListParams): string {
  const params = new URLSearchParams();
  if (query.offset != null) params.set("offset", String(query.offset));
  if (query.limit != null) params.set("limit", String(query.limit));
  if (query.days != null) params.set("days", String(query.days));
  if (query.connectionId) params.set("connectionId", query.connectionId);
  if (query.deviceId) params.set("deviceId", query.deviceId);
  if (query.client) params.set("client", query.client);
  if (query.reasonFamily) params.set("reasonFamily", query.reasonFamily);
  if (query.title) params.set("title", query.title);
  if (query.itemId) params.set("itemId", query.itemId);
  if (query.unmatched) params.set("unmatched", "1");
  return params.toString();
}

export type LibraryPage<T> = {
  queue?: QueueSummary;
  items: T[];
  nextOffset: number | null;
  total: number;
  pendingCount?: number;
  waitingCount?: number;
  keepingCount?: number;
  finishedCount?: number;
  healthyCount?: number;
  suggestionCount?: number;
  libraryTotal?: number;
};
export type SeriesSummary = {
  id: string;
  key: string;
  instanceId: string;
  instanceName: string;
  arrSeriesId: number;
  showTitle: string;
  posterItemId?: string | null;
  episodeCount: number;
  healthyCount: number;
  suggestionCount: number;
  videoTarget?: "hevc" | "av1" | null;
  audioMix?: "stereo" | "surround" | null;
  links?: ExternalLink[];
};

export type FirstRun = { hasAdmin: boolean; languageConfirmed: boolean; hasReviewPath: boolean; hasArr: boolean; complete: boolean };
export type HardwareBackend = "cuda" | "vaapi" | "videotoolbox" | "none";
export type Hardware = {
  backend: HardwareBackend;
  cuda: boolean;
  vaapi: boolean;
  videotoolbox?: boolean;
  av1: boolean;
  reason: string | null;
  vaapiDevice?: string | null;
  gpuName?: string | null;
};
export type ClusterNode = {
  id: string;
  name: string;
  role: "standalone" | "master" | "worker";
  roleLabel: string;
  thisNode: boolean;
  lastSeen: number;
  hardware: Hardware;
  hardwareLabel: string;
  concurrency: number;
  enabled: boolean;
  version: string;
  ffmpegVersion?: string;
  currentJobId: string | null;
  online: boolean;
  runningCount?: number;
  waitingCount?: number;
  runningTitles?: string[];
  playbackHold?: PlaybackHold | null;
};
export type WorkNodeJob = {
  id: string;
  title: string;
  phase: string;
  progress: number;
  href?: string;
};
export type WorkNode = {
  id: string;
  name: string;
  online: boolean;
  enabled: boolean;
  running: number;
  concurrency: number;
  waiting: number;
  jobs: WorkNodeJob[];
};
export type WorkSnapshot = {
  queued?: number;
  queueActive: number;
  review: number;
  suggestions: number;
  movieSuggestions: number;
  seriesSuggestions: number;
  errors: number;
  runningTitle: string | null;
  nodes: WorkNode[];
};
export type WorkerStatus = {
  role: "worker";
  name: string;
  nodeId: string;
  masterUrl: string | null;
  version: string;
  hardware: Hardware;
  hardwareLabel: string;
  status: "misconfigured" | "connecting" | "connected" | "unreachable" | "rejected";
  detail: string;
  currentJobId: string | null;
};
export type NodesPayload = {
  thisNodeId: string;
  defaultEncodeNodeId: string;
  av1Available?: boolean;
  nodes: ClusterNode[];
};
/** How an automatic Arr import finishes. `default` follows Write finished files when the job starts. */
export type ImportWriteMode = "sidecar" | "follow" | "direct";
export type AlertSettings = {
  reviewReady: boolean;
  stillWaiting: boolean;
  jobFailed: boolean;
  directWrite: boolean;
  replaceWaiting: boolean;
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  reminderTime: string;
  reviewUrl: string;
  digestMinutes: number;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: "starttls" | "tls";
  smtpUsername: string;
  smtpFrom: string;
  smtpTo: string;
  hasWebhookUrl: boolean;
  hasWebhookToken: boolean;
  hasSmtpPassword: boolean;
  hasDiscordWebhook: boolean;
  lastError: string | null;
};
export type SettingsPayload = {
  preferredLanguage: string;
  additionalLanguages?: string[];
  languageConfirmed: boolean;
  reviewPath: string;
  sizeCaps: Record<string, number>;
  suggestionDefaults: {
    removeNonPreferredSubtitles: boolean;
    removeNonPreferredAudio: boolean;
    removeCommentary: boolean;
    addStereo: boolean;
    transcodeToSizeCap: boolean;
    transcodeBelowHevc: boolean;
    convertMp4ToMkv: boolean;
    convertIsoToMkv: boolean;
    searchPreferredLanguage: boolean;
    queueNewImports: boolean;
    identifyUnknownLanguages: boolean;
  };
  movieVideoTarget: "hevc" | "av1";
  tvVideoTarget: "hevc" | "av1";
  concurrency: number;
  conservativeMode: boolean;
  offPeakEnabled: boolean;
  offPeakStart: string;
  offPeakEnd: string;
  localAuthBypass: boolean;
  writeMode: "sidecar" | "direct";
  queueNewImportWriteMode: ImportWriteMode;
  profileAutoAssign: boolean;
  hasWebhookToken?: boolean;
  hasWidgetKey?: boolean;
  hasClusterToken?: boolean;
  hasMcpToken?: boolean;
  defaultEncodeNodeId?: string;
  thisNodeId?: string;
  username?: string;
  instances: Array<{ id: string; kind: "radarr" | "sonarr" | "plex" | "jellyfin"; name: string; url: string; enabled: boolean; hasApiKey?: boolean; hasToken?: boolean }>;
  firstRun: FirstRun;
  profilePreviews?: Array<{ category: string; name: string; gbPerHour: number; mbPerMin: number }>;
  storage?: { sameVolume: boolean; note: string };
  alerts?: AlertSettings;
};
export type ExternalLink = { label: string; href: string };
export type LibraryRow = {
  id: string;
  instanceId: string;
  arrSeriesId?: number | null;
  displayTitle: string;
  sharedFileLabel?: string | null;
  title?: string;
  instanceName: string;
  type: "movie" | "episode";
  showTitle: string | null;
  quality: string;
  path: string;
  sizeBytes: number;
  sizeExempt: boolean;
  videoTarget?: "hevc" | "av1" | null;
  inspected: boolean;
  mediaState?: "waiting" | "unreadable" | "inspected";
  hasPoster: boolean;
  error: string | null;
  reasons: string[];
  suggestion: { id: string; actions: string[]; reasons: string[] } | null;
  suggestedPlan?: ExecutablePlan | null;
  existingWork?: { destination: "queue" | "review"; status?: JobStatus | ReviewStatus; plan: ExecutablePlan | null } | null;
  href?: string;
  listingState?: string | null;
  sourceMethod?: string | null;
  videoLabel?: string | null;
  targetCodec?: string | null;
  bitDepth?: number;
  hdr?: string;
  sizePerHourGb?: number;
  audioLabels?: string[];
  subtitleLabels?: string[];
  trackEditingAvailable?: boolean;
  report?: InspectionReport | null;
  width?: number;
  height?: number;
  resolution?: string;
  links?: ExternalLink[];
};
export type SuggestionRow = Omit<SuggestionListing, "dismissed" | "keepAudio" | "keepSubs" | "category">;
export type SuggestionFilters = {
  type?: "movie" | "episode";
  resolution?: "1080p" | "4k";
  hdr?: "hdr" | "sdr";
  codec?: "h264" | "hevc" | "av1";
  overCap?: boolean;
  extraTracks?: boolean;
  exempt?: boolean;
  hardwareWarning?: boolean;
};
export type Exclusion = { id: string; kind: "path" | "profile" | "tag" | "title"; value: string };
export type JobRow = {
  reviewStatus?: ReviewRow["status"];
  pendingWriteMode?: "sidecar" | "direct";
  id: string;
  displayTitle: string;
  href?: string;
  status: "queued" | "held" | "paused" | "running" | "succeeded" | "failed" | "cancelled";
  phase: "queued" | "held" | "paused" | "copying" | "muxing" | "creating_stereo" | "transcoding" | "finishing" | "idle";
  progress: number;
  error: string | null;
  warning: string | null;
  promoteError: string | null;
  dispatchedWriteMode?: "sidecar" | "direct" | null;
  startedAt?: number | null;
  writeMode?: "sidecar" | "direct";
  plan?: {
    video?: {
      kind?: "copy" | "size" | "quality";
      targetBytes?: number;
      quality?: number;
      codec?: "hevc" | "av1";
    };
    reasons?: string[];
    writeMode?: "sidecar" | "direct";
  };
  assignedNodeId?: string | null;
  assignedNodeName?: string | null;
  waitingForNode?: boolean;
  waitingReason?: "av1" | "missing" | "offline" | "busy" | "playback" | "playback-status" | null;
  playbackHold?: PlaybackHold | null;
  finishedAt?: number | null;
};
export type PlaybackHold = {
  reason: "playing" | "unknown" | "cooldown" | null;
  sentence: string | null;
  detail: string | null;
  observedAt: number | null;
  connectionIds: string[];
  connectionNames: string[];
};
export type PlaybackConnectionUpdate = {
  connectionId: string;
  observePlayback?: boolean;
  retainHistory?: boolean;
  protectNodes?: boolean;
  protectedNodeIds?: string[];
  protectReplacement?: boolean;
  coveredArrInstanceIds?: string[];
};
export type PlaybackSettingsPayload = {
  connections: Array<{
    connectionId: string;
    name: string;
    url: string;
    observePlayback: boolean;
    retainHistory: boolean;
    protectNodes: boolean;
    protectedNodeIds: string[];
    protectReplacement: boolean;
    coveredArrInstanceIds: string[];
    health: {
      status: string;
      stale: boolean;
      lastSuccessAt: number | null;
      lastError: string | null;
    };
  }>;
  historyDays: number;
  historyMaxOccurrences: number;
};
export type ReviewCompareFrame = Omit<MeasuredFrame, "quality"> & { quality?: string | null };
export type ReviewRow = {
  href?: string;
  id: string;
  displayTitle: string;
  status: "pending" | "waiting" | "keeping" | "discarding";
  flagged: boolean;
  flagReason: string | null;
  source: ReviewCompareFrame;
  sidecar: ReviewCompareFrame;
  error: string | null;
  nodeName?: string | null;
  encodeApi?: string | null;
  gpuName?: string | null;
  encodeMs?: number | null;
  intentOrigin?: "keep" | "direct" | null;
  waitReason?: string | null;
  cancellable?: boolean;
};
export type PreviewTaskStatus = "queued" | "running" | "ready" | "failed" | "cancelled" | "expired";
export type PreviewWaitReason = "node" | "playback" | "input_lock" | "cache_capacity";
export type PreviewRequestBody = {
  startMs?: number;
  durationMs?: number;
  originalAudioIndex?: number | null;
  sidecarAudioIndex?: number | null;
  preset?: "start" | "middle" | "end" | "custom" | null;
};
export type PreviewStatus = {
  id: string;
  reviewId: string;
  status: PreviewTaskStatus;
  waitReason: PreviewWaitReason | null;
  nodeId: string | null;
  nodeName: string | null;
  error: string | null;
  interval: { startMs: number; durationMs: number } | null;
  tracks: { originalAudioIndex: number | null; sidecarAudioIndex: number | null };
  clips: { original: string; finished: string } | null;
  transform: { scale: string; audio: string; color: string; warnings: string[] } | null;
};
export type HistoryRow = {
  id: string;
  displayTitle: string;
  outcome: "kept" | "discarded" | "flagged" | "failed" | "cancelled" | "searched" | "removed";
  bytesSaved: number;
  comparison?: HistoryComparison;
  recovered?: RecoveredSizes;
  error?: string;
  createdAt: number;
  href?: string;
};
export type HomePayload = {
  filesOptimized: number;
  spaceSavedBytes: number;
  suggestions: number;
  queued: number;
  queueActive?: number;
  review: number;
  errors: number;
  recent: HistoryRow[];
  status: string;
  nodes?: WorkNode[];
  savingsByWeek: ActivityWeek[];
  activityByDay: ActivityDay[];
  outcomes: ActivityOutcomes;
};

export type ListingState = "complete" | "iso_unlisted";
export type SourceMethod = "ffprobe" | "iso_ffmpeg";
export type FileError = {
  itemId: string | null;
  path: string;
  fileName: string;
  displayTitle: string;
  reason: string;
  type?: "movie" | "episode";
  href?: string;
};
export type InspectState = { walking: boolean; pending: number; inspected: number; failed: number };
export type SearchHit = { itemId: string; type: "movie" | "episode"; displayTitle: string; instanceName: string; href: string; quality?: string; codec?: string | null; sizeBytes?: number };
export type InspectionReport = {
  listingState: ListingState | string;
  sourceMethod: SourceMethod | string;
  videoCodec: string;
  width: number;
  height: number;
  bitDepth: number;
  hdr: string;
  doviProfile?: number | null;
  doviCompatId?: number | null;
  sizeBytes: number;
  durationSec: number;
  sizePerHourGb?: number;
  audio: Array<Omit<AudioTrack, "untagged" | "commentary"> & Partial<Pick<AudioTrack, "untagged" | "commentary">>>;
  subtitles: Array<Omit<SubtitleTrack, "untagged" | "forced" | "sdh"> & Partial<Pick<SubtitleTrack, "untagged" | "forced" | "sdh">>>;
  hasChapters?: boolean;
  chapterCount?: number;
  hasAttachments?: boolean;
  isoPlaylist?: number | null;
};
export type PlaybackListParams = {
  offset?: number;
  limit?: number;
  days?: 7 | 30;
  connectionId?: string;
  deviceId?: string;
  client?: string;
  reasonFamily?: string;
  title?: string;
  itemId?: string;
  unmatched?: boolean;
};
export type PlaybackListPage<T> = LibraryPage<T> & {
  windowDays: number;
  windowStartAt: number;
  connections: Array<{ connectionId: string; status: string; stale?: boolean; observePlayback?: boolean }>;
};
export type PlaybackRecommendation = {
  kind: string;
  explanation: string;
  canRepair: boolean;
  openEditor: boolean;
  draft: Record<string, unknown> | null;
  suggestionId: string | null;
};
export type PlaybackAfterKeep = { status: string; sentence: string | null };
type PlaybackTiming = {
  startedAt?: number;
  selectedTracks?: PlaybackSelectedTracks;
};
export type PlaybackDiagnostic = PlaybackTiming & {
  id: string;
  connectionId: string;
  connectionName: string;
  deviceId: string;
  deviceLabel: string;
  itemName: string;
  libraryItemIds: string[];
  itemId: string | null;
  href: string | null;
  reasonFamily: string;
  summary: string;
  rawReasons: string[];
  playMethod: string | null;
  match: string;
  occurrenceCount: number;
  lastSeenAt: number;
  recommendation: PlaybackRecommendation;
  afterKeep: PlaybackAfterKeep;
  stale: boolean;
};
export type PlaybackObservation = PlaybackTiming & {
  gap?: boolean;
  endedAt?: number | null;
  isPaused?: boolean | null;
  id: string;
  connectionId: string;
  deviceId: string;
  deviceLabel: string;
  itemName: string;
  libraryItemIds: string[];
  summary: string;
  playMethod: string | null;
  reasonFamily: string | null;
  rawReasons: string[];
  match: string;
  lastSeenAt: number;
  stale: boolean;
  href: string | null;
};
export type PlaybackRepairDraft = {
  ok: true;
  diagnosticId: string;
  itemId: string;
  href: string;
  explanation: string;
  kind: string;
  draft: CustomPlanDraft;
  queued: boolean;
};
export type PlaybackTitleSummary = {
  windowDays: number;
  observations: PlaybackObservation[];
  afterKeep: PlaybackAfterKeep;
  problemCount: number;
};

export function formatSize(bytes: number | null | undefined): string {
  if (bytes == null) return "—";
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
}

export function formatDuration(sec: number | null | undefined): string {
  if (sec == null || sec <= 0) return "—";
  const total = Math.round(sec);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatGbHour(value: number | null | undefined): string {
  if (value == null) return "—";
  return `${value.toFixed(2)} GB/hr`;
}
