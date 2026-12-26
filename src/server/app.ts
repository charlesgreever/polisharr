import { Hono, type Context, type MiddlewareHandler } from "hono";
import { compress } from "hono/compress";
import { getConnInfo } from "@hono/node-server/conninfo";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { serveStatic } from "@hono/node-server/serve-static";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import argon2 from "argon2";
import { readAppVersion, type Env } from "./env.ts";
import { Store } from "./store.ts";
import { EpisodeVerifier } from "./episode-verification.ts";
import { decryptSecret, encryptSecret, loadOrCreateSecret } from "./secrets.ts";
import { createPreviewCapabilityProbe, detectHardware, type HardwareProbe, type PreviewSmokeCheck } from "./hardware.ts";
import { isLocalAddress, requestAddress } from "./net.ts";
import {
  testRadarr,
  testSonarr,
  trimUrl,
} from "./arr.ts";
import { buildSuggestion } from "./suggest.ts";
import { deleteArrFileAndSearch, deleteArrTrackedTitle, isArrSearchOnly, searchAfterRemoval } from "./arr-search.ts";
import { displayTitle } from "./titles.ts";
import { AlertService, readAlertUpdate, type AlertUpdate } from "./alerts.ts";
import { JobService } from "./jobs.ts";
import { ffmpegOptimizer, isoRemuxInputs, isExecutablePlan, planFromSuggestion, toolLocaleEnv, type Optimizer } from "./optimize.ts";
import { isIsoPath } from "./inspect.ts";
import {
  applyLanguageToReport,
  detectLanguageClip,
  languageDisplayName,
  languageLidProcessEnv,
  LID_MIN_PROBABILITY,
} from "./language-id.ts";
import { applySubtitleLanguageToReport, detectSubtitleLanguageSample } from "./subtitle-language-id.ts";
import { testJellyfin, testPlex } from "./notify.ts";
import { createJellyfinPlayback } from "./jellyfin-playback.ts";
import {
  createPlaybackMonitor,
  parsePlaybackSettingsInput,
  type PlaybackMonitor,
} from "./playback-monitor.ts";
import {
  createPlaybackPolicy,
  playbackHoldDetail,
  playbackHoldSentence,
  playbackMonitoringEnabled,
  type PlaybackDecision,
} from "./playback-policy.ts";
import {
  createPlaybackDiagnostics,
  parsePlaybackListQuery,
} from "./playback-diagnostics.ts";
import {
  activityOutcomes,
  effectiveWriteMode,
  PLAYBACK_DIAGNOSTIC_DAYS,
  PLAYBACK_HISTORY_DAYS,
  PLAYBACK_HISTORY_MAX,
  PLAYBACK_POLL_MS,
  PLAYBACK_REQUEST_TIMEOUT_MS,
  PLAYBACK_STALE_MS,
} from "./types.ts";
import { profilePreviews, syncProfiles } from "./arr-profiles.ts";
import { validateCustomPlan } from "./custom-plan.ts";
import {
  encodeDraftFromArgs,
  handleMcpJsonRpc,
  mcpTracksFromReport,
  MCP_AUTH_ERROR,
  MCP_DISCARD_CONFIRM,
  MCP_KEEP_CONFIRM,
  MCP_LIST_LIMIT,
  MCP_MASTER_ONLY,
  type McpHost,
} from "./mcp.ts";
import type { ArrKind, CustomPlanDraft, HardwareInfo, InspectionReport, PlayerKind, Settings, Suggestion } from "./types.ts";
import { houseVideoTarget, parseAudioMix, parseVideoTarget, type VideoTarget } from "./types.ts";
import { isQueueFilter, type QueueRequest } from "../queue-view.ts";
import { createInspectionRunner } from "./inspection-runner.ts";
import { createLibraryReadModel } from "./library-read-model.ts";
import { arrLinkForLibraryItem, collectTitleLinks, type ExternalLink } from "./external-links.ts";
import { autoLanguageIdEligible, identifyUnknownLanguages, languageIdAttemptKey, suggestionRewritesFile } from "./auto-language-id.ts";
import { createImportScheduler } from "./auto-queue.ts";
import { updateSettings } from "./settings.ts";
import { describePlacement } from "./fs-copy.ts";
import { bindPlanInput } from "./plan-input.ts";
import { LibrarySync, unsafeReviewPath } from "./library-sync.ts";
import { parseArrWebhook, presentedWebhookToken, webhookTokenMatches } from "./arr-webhook.ts";
import { parseSuggestionFilters } from "./suggestion-filters.ts";
import {
  ANY_OPEN_NODE_ID,
  CLUSTER_NOT_MASTER,
  CLUSTER_UNKNOWN_NODE,
  CLUSTER_WRONG_TOKEN,
  HEARTBEAT_MS,
  LEASE_MS,
  WORKER_MANAGE_ERROR,
  clusterHasAv1,
  clusterHasHardware,
  isAnyOpenNode,
  nodeHardwareLabel,
  nodeIsOnline,
  nodeRoleLabel,
  parseClusterClaim,
  parseClusterHeartbeat,
  parseClusterHello,
  parsePreviewComplete,
  parsePreviewFail,
  parsePreviewProgress,
  parseRemoteComplete,
  parseRemoteFail,
  parseRemoteProgress,
  PREVIEW_LEASE_MS,
  type ClusterNode,
} from "./cluster.ts";
import { WorkerLoop } from "./worker-loop.ts";
import {
  PreviewService,
  publicPreviewStatus,
  type PreviewRenderer,
} from "./review-previews.ts";
import {
  createPreviewRenderer,
  parseByteRange,
  probePreviewMedia,
  type PreviewMediaInfo,
} from "./preview-render.ts";

const execFileAsync = promisify(execFile);
const SESSION_TTL = 14 * 24 * 60 * 60 * 1000;
const GENERIC_LOGIN = "Username or password is wrong.";

function isBrowserForm(c: Context): boolean {
  const type = (c.req.header("content-type") ?? "").toLowerCase();
  return type.includes("application/x-www-form-urlencoded") || type.includes("multipart/form-data");
}

async function readUserPass(c: Context): Promise<{ username?: string; password?: string }> {
  if (isBrowserForm(c)) {
    const body = await c.req.parseBody();
    return {
      username: typeof body.username === "string" ? body.username : undefined,
      password: typeof body.password === "string" ? body.password : undefined,
    };
  }
  return c.req.json<{ username?: string; password?: string }>();
}

export type AppOptions = {
  env: Env;
  store?: Store;
  fetch?: typeof fetch;
  hardware?: HardwareProbe;
  optimizer?: Optimizer;
  probe?: (path: string, size: number) => Promise<Record<string, unknown>>;
  listIso?: (path: string, size: number) => Promise<string>;
  clock?: () => number;
  importQueueDelayMs?: number;
  readable?: (path: string) => Promise<boolean>;
  clientAddress?: (context: Context) => string | undefined;
  syncIntervalMs?: number;
  extractLanguageClip?: (args: string[]) => Promise<void>;
  runLanguageLid?: (clipPath: string) => Promise<string>;
  extractSubtitleSample?: (args: string[]) => Promise<string>;
  extractSubtitleSup?: (args: string[]) => Promise<void>;
  runPgsOcr?: (supPath: string) => Promise<string>;
  version?: string;
  ffmpegVersion?: string;
  playbackPollMs?: number;
  playbackTimeoutMs?: number;
  playbackStaleMs?: number;
  /** Master presence interval. Tests pass a short wait; zero publishes once. */
  nodeHeartbeatMs?: number;
  previewCapability?: () => Promise<import("./cluster.ts").PreviewCapability | null>;
  previewRenderer?: PreviewRenderer;
  previewSmoke?: PreviewSmokeCheck;
  previewCacheFits?: () => boolean;
  previewProbe?: (path: string) => Promise<PreviewMediaInfo>;
};

export function createApp(opts: AppOptions) {
  const version = opts.version ?? readAppVersion();
  const store = opts.store ?? new Store(opts.env.dbPath);
  const languageIdQueue: string[] = [];
  const languageIdGeneration = new Map<string, number>();
  const languageIdDone = new Map<string, Promise<void>>();
  const languageIdResolvers = new Map<string, () => void>();
  let languageIdActive = false;
  let languageIdActiveId: string | null = null;
  let markLanguageToolsReady: () => void = () => undefined;
  const languageToolsReady = new Promise<void>((resolve) => {
    markLanguageToolsReady = resolve;
  });
  const whisperAvailable = Boolean(opts.runLanguageLid || opts.env.whisperLid);
  const pgsOcrAvailable = Boolean(opts.runPgsOcr || opts.env.pgsOcr);
  const secret = loadOrCreateSecret(opts.env.secretPath);
  const httpFetch = opts.fetch ?? fetch;
  const hardware = opts.hardware ?? detectHardware(opts.env.ffmpeg);
  const inspectionOptions = {
    store,
    ffmpeg: opts.env.ffmpeg,
    ffprobe: opts.env.ffprobe,
    readable: opts.readable,
    probe: opts.probe,
    listIso: opts.listIso,
  };
  const inspections = createInspectionRunner({ ...inspectionOptions, recomputeSuggestion: afterInspect });
  // Rechecks rebuild suggestions without starting another import timer.
  const rechecks = createInspectionRunner({
    ...inspectionOptions,
    recomputeSuggestion: (id) => recomputeSuggestion(id, suggestionContext(), false),
  });
  const checkingPaths = new Set<string>();
  const optimizer = opts.optimizer ?? ffmpegOptimizer();
  const playbackPolicy = createPlaybackPolicy({
    clock: opts.clock,
    staleMs: opts.playbackStaleMs ?? PLAYBACK_STALE_MS,
    connectionName: (id) => store.getInstance(id)?.name ?? id,
  });
  const playbackRefresh: { run: () => void } = { run: () => undefined };
  function decryptAlert(which: "url" | "token" | "smtp" | "discord"): string {
    const packed = store.alertWebhookCipher(which);
    if (!packed) return "";
    try {
      return decryptSecret(secret, packed);
    } catch {
      return "";
    }
  }
  const alerts = new AlertService({
    load: () => store.loadAlertState(),
    save: (state) => store.saveAlertState(state),
    webhook: () => {
      const url = decryptAlert("url");
      if (!url) return null;
      return { url, token: decryptAlert("token") };
    },
    pendingReviews: () => store.reviewAlertSummary(),
    smtp: () => {
      const password = decryptAlert("smtp");
      const prefs = store.loadAlertState().prefs;
      if (!prefs.smtpHost || !password || !prefs.smtpUsername || !prefs.smtpFrom || !prefs.smtpTo) return null;
      return {
        host: prefs.smtpHost,
        port: prefs.smtpPort,
        security: prefs.smtpSecurity,
        username: prefs.smtpUsername,
        password,
        from: prefs.smtpFrom,
        to: prefs.smtpTo,
      };
    },
    hasSmtpPassword: () => decryptAlert("smtp").length > 0,
    discord: () => decryptAlert("discord") || null,
  }, opts.clock ?? (() => Date.now()), Intl.DateTimeFormat().resolvedOptions().timeZone);
  const jobs = new JobService({
    store,
    optimizer,
    clock: opts.clock,
    hardware,
    tools: { ffmpeg: opts.env.ffmpeg, ffprobe: opts.env.ffprobe, mkvmerge: opts.env.mkvmerge },
    decrypt: (packed) => decryptSecret(secret, packed),
    fetch: httpFetch,
    reinspectChangedItem: inspections.reinspectChangedItem,
    inspectOne: inspections.inspectOne,
    needsLanguageId: (itemId) => itemNeedsAutoLanguageId(itemId),
    queueLanguageId: (itemId) => {
      queueAutoLanguageId(itemId);
    },
    ensureLanguageId: (itemId) => ensureLanguageId(itemId),
    localNodeId: () => store.localNodeId(),
    alerts,
    playback: {
      nodeAdmission: (nodeId) => playbackPolicy.nodeAdmission(nodeId, store.getPlaybackSettings()),
      blockedNodeIds: () => playbackPolicy.blockedNodeIds(store.getPlaybackSettings()),
      fileReplacement: (file) => playbackPolicy.fileReplacement(file, store.getPlaybackSettings()),
      refreshReplacementPreflight: () => playbackRefresh.run(),
    },
  });
  const previewCapabilityFn = opts.previewCapability
    ?? (opts.hardware && !opts.previewSmoke
      ? async () => null
      : createPreviewCapabilityProbe({
          ffmpeg: opts.env.ffmpeg,
          ffprobe: opts.env.ffprobe,
          hardware,
          smoke: opts.previewSmoke,
        }));
  async function resolvePreviewCapability() {
    return previewCapabilityFn();
  }
  const previewRenderer = opts.previewRenderer ?? createPreviewRenderer({
    ffmpeg: opts.env.ffmpeg,
    ffprobe: opts.env.ffprobe,
    encoder: async () => (await resolvePreviewCapability())?.h264Encoder ?? null,
    vaapiDevice: async () => (await hardware()).vaapiDevice,
  });
  const previews = new PreviewService({
    store,
    clock: opts.clock,
    playback: {
      nodeAdmission: (nodeId) => playbackPolicy.nodeAdmission(nodeId, store.getPlaybackSettings()),
      blockedNodeIds: () => playbackPolicy.blockedNodeIds(store.getPlaybackSettings()),
    },
    isMutating: (path) => jobs.isPathMutating(path),
    cacheFits: opts.previewCacheFits,
    renderer: previewRenderer,
    localNodeId: () => store.localNodeId(),
    probeMedia: opts.previewProbe ?? ((path) => probePreviewMedia(opts.env.ffprobe, path)),
    reviewPath: () => store.getSettings().reviewPath,
  });
  jobs.attachPreviews(previews);
  const isWorker = opts.env.role === "worker";
  const { scheduleAutomaticImport, stopImportQueues, resumeImportQueueWaits } = createImportScheduler({
    store, jobs, inspectOne: rechecks.inspectOne, isWorker, gateOptimize, delayMs: opts.importQueueDelayMs,
  });
  if (!isWorker) {
    jobs.start();
    previews.start();
    alerts.start(httpFetch);
  }
  const jellyfinPlayback = createJellyfinPlayback({
    fetch: httpFetch,
    clock: opts.clock,
    timeoutMs: opts.playbackTimeoutMs ?? PLAYBACK_REQUEST_TIMEOUT_MS,
  });
  const playbackMonitor: PlaybackMonitor = createPlaybackMonitor({
    store,
    fetch: httpFetch,
    decrypt: (packed) => decryptSecret(secret, packed),
    clock: opts.clock,
    pollMs: opts.playbackPollMs ?? PLAYBACK_POLL_MS,
    staleMs: opts.playbackStaleMs ?? PLAYBACK_STALE_MS,
    playback: jellyfinPlayback,
    policy: playbackPolicy,
  });
  playbackRefresh.run = () => {
    void playbackMonitor.refresh();
  };
  if (!isWorker) playbackMonitor.start();
  function itemExcluded(item: { path: string; profile: string; tags: string[]; title: string; showTitle: string | null }, rules = store.listExclusions()): boolean {
    return rules.some((rule) => {
      if (rule.kind === "path") return item.path.startsWith(rule.value);
      if (rule.kind === "profile") return item.profile === rule.value;
      if (rule.kind === "tag") return item.tags.includes(rule.value);
      return item.title === rule.value || item.showTitle === rule.value;
    });
  }
  const playbackDiagnostics = createPlaybackDiagnostics({
    store,
    clock: opts.clock,
    isExcluded: (item) => itemExcluded(item),
  });
  const sync = new LibrarySync({
    store,
    fetch: httpFetch,
    decrypt: (packed) => decryptSecret(secret, packed),
    inspectPending: inspections.inspectPending,
    metadataChanged: (id) => recomputeSuggestion(id),
    intervalMs: opts.syncIntervalMs,
  });
  const library = createLibraryReadModel(store);
  const workerLoop = new WorkerLoop({
    nodeId: store.localNodeId(),
    name: opts.env.nodeName || localHostname(),
    version,
    ffmpegVersion: opts.ffmpegVersion ?? "",
    masterUrl: opts.env.masterUrl,
    token: opts.env.clusterTokenEnv,
    hardware,
    concurrency: () => Math.max(1, store.getSettings().concurrency),
    fetch: httpFetch,
    optimizer,
    tools: { ffmpeg: opts.env.ffmpeg, ffprobe: opts.env.ffprobe, mkvmerge: opts.env.mkvmerge },
    previewCapability: resolvePreviewCapability,
    previewRenderer,
  });

  const app = new Hono();
  const compressResponse = compress();
  app.use("*", async (c, next) => {
    const path = c.req.path;
    if (path.endsWith("/poster") || path.includes("/clips/")) {
      await next();
      return;
    }
    return compressResponse(c, next);
  });

  type CachedPlacement = { key: string; at: number; value: { sameVolume: boolean; note: string } };
  let placementCache: CachedPlacement | null = null;
  const PLACEMENT_CACHE_TTL_MS = 30_000;

  type CachedPoster = { bytes: Buffer; contentType: string; etag: string };
  const posterCache = new Map<string, CachedPoster>();
  const posterInFlight = new Map<string, Promise<CachedPoster | null>>();
  const POSTER_CACHE_MAX = 500;

  type CachedLinks = { key: string; at: number; links: ExternalLink[] };
  const titleLinksCache = new Map<string, CachedLinks>();
  const TITLE_LINKS_TTL_MS = 5 * 60 * 1_000;
  let lastLeftoverCheckAt = 0;
  const LEFTOVER_CHECK_INTERVAL_MS = 10_000;

  function cachePoster(key: string, value: CachedPoster): void {
    if (posterCache.size >= POSTER_CACHE_MAX) {
      const oldest = posterCache.keys().next().value;
      if (oldest !== undefined) posterCache.delete(oldest);
    }
    posterCache.set(key, value);
  }

  function cacheTitleLinks(itemId: string, entry: CachedLinks): void {
    if (titleLinksCache.size >= 500) {
      const oldest = titleLinksCache.keys().next().value;
      if (oldest !== undefined) titleLinksCache.delete(oldest);
    }
    titleLinksCache.set(itemId, entry);
  }

  function instantTitleLinks(item: NonNullable<ReturnType<Store["getItem"]>>): ExternalLink[] {
    const key = `${item.path}|${item.sizeBytes}|${item.tmdbId ?? ""}|${item.tvdbId ?? ""}|${item.titleSlug ?? ""}`;
    const cached = titleLinksCache.get(item.id);
    if (cached && cached.key === key && Date.now() - cached.at < TITLE_LINKS_TTL_MS) {
      return cached.links;
    }
    const inst = store.getInstance(item.instanceId);
    if (!inst) return [];
    const arr = arrLinkForLibraryItem({
      type: item.type,
      instanceKind: inst.kind,
      instanceUrl: inst.url,
      tmdbId: item.tmdbId,
      tvdbId: item.tvdbId,
      titleSlug: item.titleSlug,
    });
    return arr ? [arr] : [];
  }

  async function resolveTitleLinks(item: NonNullable<ReturnType<Store["getItem"]>>): Promise<ExternalLink[]> {
    const key = `${item.path}|${item.sizeBytes}|${item.tmdbId ?? ""}|${item.tvdbId ?? ""}|${item.titleSlug ?? ""}`;
    const cached = titleLinksCache.get(item.id);
    if (cached && cached.key === key && Date.now() - cached.at < TITLE_LINKS_TTL_MS) {
      return cached.links;
    }
    const links = await collectTitleLinks({
      item,
      instance: store.getInstance(item.instanceId),
      players: store.listInstances().filter((row) => row.kind === "plex" || row.kind === "jellyfin"),
      decrypt: (packed) => decryptSecret(secret, packed),
      fetch: httpFetch,
      saveArrIds: (ids) => {
        if (!ids.tmdbId && !ids.tvdbId && !ids.titleSlug) return;
        store.upsertItem({ ...item, ...ids });
      },
    });
    cacheTitleLinks(item.id, { key, at: Date.now(), links });
    return links;
  }

  if (isWorker) {
    app.use("/api/*", async (c, next) => {
      const path = c.req.path;
      if (path === "/api/health" || path === "/api/ready" || path === "/api/auth/status" || path === "/api/worker") {
        await next();
        return;
      }
      return c.json({ error: WORKER_MANAGE_ERROR }, 409);
    });
  }

  const cookieOpts = { httpOnly: true, path: "/", sameSite: "Lax" as const };

  function clientAddress(c: Context): string | undefined {
    if (opts.clientAddress) return opts.clientAddress(c);
    try {
      return getConnInfo(c).remote.address;
    } catch {
      return undefined;
    }
  }

  async function currentUser(c: Context) {
    const sid = getCookie(c, "polisharr");
    if (sid) {
      const session = store.getSession(sid, opts.clock?.() ?? Date.now());
      if (session) return { userId: session.userId, sessionId: sid };
    }
    const settings = store.getSettings();
    const ip = requestAddress(clientAddress(c), c.req.header("x-forwarded-for"), opts.env.trustProxy);
    if (settings.localAuthBypass && isLocalAddress(ip) && store.userCount() > 0) {
      const user = store.onlyUser();
      if (user) return { userId: user.id, sessionId: "local" };
    }
    return null;
  }

  function firstRunState() {
    const settings = store.getSettings();
    const arrs = store.listInstances().filter((i) => i.kind === "radarr" || i.kind === "sonarr");
    return {
      hasAdmin: store.userCount() > 0,
      languageConfirmed: settings.languageConfirmed,
      hasReviewPath: Boolean(settings.reviewPath),
      hasArr: arrs.some((i) => i.enabled),
      complete: store.userCount() > 0 && settings.languageConfirmed && Boolean(settings.reviewPath) && arrs.some((i) => i.enabled),
    };
  }

  app.get("/api/health", (c) => c.json({ ok: true, service: "polisharr", version }));

  app.get("/api/ready", (c) => {
    const settings = store.getSettings();
    return c.json({
      ok: true,
      configDir: Boolean(opts.env.configDir),
      timezone: opts.env.tz,
      port: opts.env.port,
      ffmpeg: opts.env.ffmpeg,
      mkvmerge: opts.env.mkvmerge,
      firstRun: firstRunState(),
      languageConfirmed: settings.languageConfirmed,
    });
  });

  app.get("/api/auth/status", async (c) => {
    const user = await currentUser(c);
    return c.json({
      authenticated: Boolean(user),
      firstRun: firstRunState(),
      version,
      role: opts.env.role,
    });
  });

  app.post("/api/auth/setup", async (c) => {
    const html = isBrowserForm(c);
    if (store.userCount() > 0) {
      if (html) return c.redirect("/login?error=1", 303);
      return c.json({ error: "An administrator already exists." }, 409);
    }
    const body = await readUserPass(c);
    if (!body.username || !body.password) {
      if (html) return c.redirect("/login?error=1", 303);
      return c.json({ error: "Username and password are required." }, 400);
    }
    const hash = await argon2.hash(body.password, { type: argon2.argon2id });
    store.createUser(body.username, hash);
    const sid = store.createSession(store.onlyUser()!.id, SESSION_TTL, opts.clock?.() ?? Date.now());
    setCookie(c, "polisharr", sid, cookieOpts);
    if (html) return c.redirect("/", 303);
    return c.json({ ok: true });
  });

  app.post("/api/auth/login", async (c) => {
    const html = isBrowserForm(c);
    const body = await readUserPass(c);
    const user = body.username ? store.findUser(body.username) : undefined;
    const ok = user ? await argon2.verify(user.passwordHash, body.password ?? "") : false;
    if (!user || !ok) {
      if (html) return c.redirect("/login?error=1", 303);
      return c.json({ error: GENERIC_LOGIN }, 401);
    }
    const sid = store.createSession(user.id, SESSION_TTL, opts.clock?.() ?? Date.now());
    setCookie(c, "polisharr", sid, cookieOpts);
    if (html) return c.redirect("/", 303);
    return c.json({ ok: true });
  });

  app.post("/api/auth/logout", async (c) => {
    const sid = getCookie(c, "polisharr");
    if (sid) store.deleteSession(sid);
    deleteCookie(c, "polisharr", { path: "/" });
    return c.json({ ok: true });
  });

  const authed: MiddlewareHandler = async (c, next) => {
    const user = await currentUser(c);
    if (!user) return c.json({ error: "Sign in to continue." }, 401);
    await next();
  };

  app.use("/api/settings", authed);
  app.use("/api/settings/*", authed);
  app.use("/api/integrations", authed);
  app.use("/api/integrations/*", authed);
  app.use("/api/library/*", authed);
  app.use("/api/inspect/*", authed);
  app.use("/api/suggestions", authed);
  app.use("/api/suggestions/*", authed);
  app.use("/api/exclusions", authed);
  app.use("/api/exclusions/*", authed);
  app.use("/api/jobs", authed);
  app.use("/api/jobs/*", authed);
  app.use("/api/review", authed);
  app.use("/api/review/*", authed);
  app.use("/api/errors", authed);
  app.use("/api/history", authed);
  app.use("/api/home", authed);
  app.use("/api/work", authed);
  app.use("/api/search", authed);
  app.use("/api/hardware", authed);
  app.use("/api/nodes", authed);
  app.use("/api/nodes/*", authed);
  app.use("/api/auth/password", authed);
  app.use("/api/queue", authed);
  app.use("/api/playback", authed);
  app.use("/api/playback/*", authed);
  app.use("/api/alerts", authed);
  app.use("/api/alerts/*", authed);

  function gateOptimize(): string | null {
    const state = firstRunState();
    if (!state.hasAdmin) return "Create an administrator account first.";
    if (!state.languageConfirmed) return "Confirm your preferred language before optimize work.";
    if (!state.hasReviewPath) return "Set a review folder that is not inside a movie or show library.";
    if (!state.hasArr) return "Connect at least one enabled Radarr or Sonarr instance.";
    return null;
  }

  function encodeTargetFor(item: NonNullable<ReturnType<Store["getItem"]>>): VideoTarget {
    return store.videoTargetForItem(item) ?? houseVideoTarget(store.getSettings(), item.type);
  }

  const mcpHost: McpHost = {
    version,
    searchTitles: (query) => store.searchTitles(query, MCP_LIST_LIMIT),
    getTitle: (itemId) => {
      const item = store.getItem(itemId);
      if (!item) return { ok: false, error: "That title is not in the library." };
      const report = store.getInspection(item.id);
      const suggestion = store.openSuggestionForItem(item.id);
      const review = store.listReviews().find((row) => row.itemId === item.id);
      return {
        ok: true,
        itemId: item.id,
        displayTitle: displayTitle(item),
        fileName: basename(item.path),
        instanceName: item.instanceName,
        type: item.type,
        quality: item.quality,
        sizeBytes: report?.sizeBytes ?? item.sizeBytes,
        unread: !report,
        codec: report?.videoCodec ?? null,
        hdr: report?.hdr ?? null,
        tracks: report ? `${report.audio.length} audio / ${report.subtitles.length} subtitles` : null,
        suggestion: report && suggestion
          ? { actions: suggestion.actions, reasons: suggestion.reasons, warning: suggestion.warning }
          : null,
        reviewId: review?.id ?? null,
        reviewStatus: review?.status ?? null,
        ...(report ? mcpTracksFromReport(report) : { listingComplete: false, audio: [], subtitles: [] }),
      };
    },
    getTracks: (itemId) => {
      const item = store.getItem(itemId);
      if (!item) return { ok: false, error: "That title is not in the library." };
      const report = store.getInspection(item.id);
      if (!report) return { ok: false, error: "This file has not been inspected yet, or the path is unreadable." };
      return { ok: true, itemId: item.id, displayTitle: displayTitle(item), ...mcpTracksFromReport(report) };
    },
    listSuggestions: (query) => store.suggestionPage(0, MCP_LIST_LIMIT, query).items.map((row) => ({
      itemId: row.itemId,
      displayTitle: row.displayTitle,
      actions: row.actions,
      reasons: row.reasons,
      warning: row.warning,
      estimatedSavingsBytes: row.estimatedSavingsBytes,
    })),
    listJobs: () => publicJobPage(0, MCP_LIST_LIMIT).items.map((job) => {
      return {
        jobId: job.id,
        itemId: job.itemId,
        displayTitle: "displayTitle" in job ? (job as { displayTitle?: string }).displayTitle ?? null : null,
        status: job.status,
        phase: job.phase,
        progress: job.progress,
        error: job.error,
        assignedNodeName: job.assignedNodeName ?? null,
      };
    }),
    listNodes: () => {
      const now = clusterNow();
      return store.listNodes().map((node) => ({
        id: node.id,
        name: node.name,
        online: nodeIsOnline(node.lastSeen, now),
        enabled: node.enabled,
        hardwareLabel: nodeHardwareLabel(node.hardware),
        currentJobId: node.currentJobId ?? null,
      }));
    },
    listReview: () => store.reviewPage(0, MCP_LIST_LIMIT).items.map((row) => ({
      reviewId: row.id,
      itemId: row.itemId,
      displayTitle: "displayTitle" in row ? (row as { displayTitle?: string }).displayTitle ?? null : null,
      status: row.status,
      sourceSizeBytes: row.source.sizeBytes,
      sidecarSizeBytes: row.sidecar.sizeBytes,
    })),
    previewPlan: (args) => mcpCustomPlan(args, false),
    queueSuggestion: (itemId) => {
      const blocked = gateOptimize();
      if (blocked) return { ok: false, error: blocked };
      const suggestion = store.openSuggestionForItem(itemId);
      if (!suggestion || suggestion.dismissed) return { ok: false, error: "There is no open suggestion to queue." };
      const result = jobs.enqueue(suggestion.itemId, suggestion, { writeMode: "sidecar" });
      if ("error" in result) return { ok: false, error: result.error };
      return { ok: true, jobId: result.id };
    },
    addStereo: (itemId) => {
      const blocked = gateOptimize();
      if (blocked) return { ok: false, error: blocked };
      const item = store.getItem(itemId);
      if (!item) return { ok: false, error: "That title is not in the library." };
      const report = store.getInspection(item.id);
      if (!report) return { ok: false, error: "This file has not been inspected yet, or the path is unreadable." };
      const settings = store.getSettings();
      const suggestion = buildSuggestion({
        item,
        report,
        settings,
        sizeExempt: item.sizeExempt,
        excluded: false,
        forceStereo: true,
        videoTarget: encodeTargetFor(item),
        av1Available: clusterAv1(),
        hardwareAvailable: clusterHardware(),
      });
      if (!suggestion?.actions.includes("add_stereo")) {
        return { ok: false, error: stereoUnavailable(report) };
      }
      store.saveSuggestion(item.id, suggestion, "manual");
      return { ok: true, onSuggestions: true };
    },
    queueEncode: (args) => mcpCustomPlan(args, true),
    cancelJob: (jobId) => {
      const result = jobs.cancel(jobId);
      if ("error" in result) return { ok: false, error: result.error };
      return { ok: true };
    },
    keepReview: async (reviewId, confirm) => {
      if (confirm !== MCP_KEEP_CONFIRM) {
        return { ok: false, error: "Type KEEP to replace the library file with this sidecar." };
      }
      const blocked = gateOptimize();
      if (blocked) return { ok: false, error: blocked };
      const result = await jobs.keep(reviewId);
      if ("error" in result) return { ok: false, error: result.error };
      return { ok: true, accepted: true, disposition: result.disposition };
    },
    discardReview: async (reviewId, confirm) => {
      if (confirm !== MCP_DISCARD_CONFIRM) {
        return { ok: false, error: "Type DISCARD to delete this sidecar and leave the original." };
      }
      const result = await jobs.discard(reviewId);
      if ("error" in result) return { ok: false, error: result.error };
      return { ok: true };
    },
  };

  function mcpCustomPlan(args: Record<string, unknown>, queue: boolean): Record<string, unknown> {
    const itemId = typeof args.itemId === "string" ? args.itemId.trim() : "";
    if (!itemId) return { ok: false, error: "The itemId value is required." };
    const blocked = queue ? gateOptimize() : null;
    if (blocked) return { ok: false, error: blocked };
    const item = store.getItem(itemId);
    if (!item) return { ok: false, error: "That title is not in the library." };
    const report = store.getInspection(item.id);
    if (!report) return { ok: false, error: "This file has not been inspected yet, or the path is unreadable." };
    const parsed = encodeDraftFromArgs(args);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    if (parsed.draft.writeMode === "direct" && store.getSettings().writeMode !== "direct") {
      return { ok: false, error: "Direct write is off in Settings." };
    }
    const settings = store.getSettings();
    const video = parsed.draft.video ?? { mode: "copy" as const };
    const codec = video.mode === "copy" ? undefined : (video.codec ?? encodeTargetFor(item));
    const draft: CustomPlanDraft = {
      ...parsed.draft,
      video: video.mode === "copy"
        ? { mode: "copy", downscale1080p: video.downscale1080p }
        : video.mode === "size"
          ? { mode: "size", targetBytes: video.targetBytes, codec, downscale1080p: video.downscale1080p }
          : { mode: "quality", quality: video.quality, codec, downscale1080p: video.downscale1080p },
    };
    const result = validateCustomPlan({
      item,
      report,
      settings,
      hardware: lastHardware,
      draft,
      av1Available: clusterAv1(),
    });
    if (!result.ok) {
      return { ok: false, error: result.errors[0]?.message ?? "That encode plan is invalid.", errors: result.errors };
    }
    if (!queue) {
      return {
        ok: true,
        itemId: item.id,
        displayTitle: displayTitle(item),
        reasons: result.plan.reasons,
        warning: result.plan.warning,
        estimatedOutputBytes: result.plan.estimatedOutputBytes,
        targetBytes: parsed.targetBytes ?? null,
        codec: result.plan.video.kind === "copy" ? null : result.plan.video.codec,
        audio: result.plan.audio,
        subtitles: result.plan.subtitles,
      };
    }
    const queued = jobs.enqueueCustom(item.id, result.plan, {
      assignedNodeId: typeof args.assignedNodeId === "string" ? args.assignedNodeId : undefined,
    });
    if ("error" in queued) return { ok: false, error: queued.error };
    return {
      ok: true,
      jobId: queued.id,
      itemId: item.id,
      displayTitle: displayTitle(item),
      reasons: result.plan.reasons,
      estimatedOutputBytes: result.plan.estimatedOutputBytes,
      targetBytes: parsed.targetBytes ?? null,
    };
  }

  app.post("/mcp", async (c) => {
    if (isWorker) return c.json({ error: MCP_MASTER_ONLY }, 404);
    const presented = presentedWebhookToken({
      apiKey: c.req.header("x-api-key") ?? undefined,
      authorization: c.req.header("authorization") ?? undefined,
    });
    if (!webhookTokenMatches(presented, store.mcpTokenHash())) {
      return c.json({ error: MCP_AUTH_ERROR }, 401);
    }
    const handled = await handleMcpJsonRpc(await readJson(c), mcpHost);
    if (!handled.payload) return c.body(null, handled.status as 202);
    return c.json(handled.payload, handled.status as 200);
  });

  app.get("/api/hardware", async (c) => c.json(await hardware()));

  app.get("/api/nodes", async (c) => {
    const localId = store.localNodeId();
    const existing = store.getNode(localId);
    const wantedConcurrency = Math.max(1, store.getSettings().concurrency);
    const fresh = existing
      && clusterNow() - existing.lastSeen < HEARTBEAT_MS
      && existing.concurrency === wantedConcurrency;
    const thisNode = fresh ? existing : await publishLocalNode();
    return c.json(nodesPayload(thisNode.id));
  });

  app.put("/api/nodes/:id", async (c) => {
    const node = store.getNode(c.req.param("id"));
    if (!node) return c.json({ error: "That encode node is not registered." }, 404);
    const body = await readJson(c);
    const raw = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    let concurrency = node.concurrency;
    if (raw.concurrency !== undefined) {
      if (typeof raw.concurrency !== "number" || !Number.isSafeInteger(raw.concurrency) || raw.concurrency < 1 || raw.concurrency > 16) {
        return c.json({ error: "Concurrent jobs on a node must be a whole number from 1 to 16." }, 400);
      }
      concurrency = raw.concurrency;
    }
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
      return c.json({ error: "Drain must be true or false." }, 400);
    }
    const enabled = raw.enabled === undefined ? node.enabled : raw.enabled;
    store.upsertNode({ ...node, concurrency, enabled });
    refreshIfAvailabilityChanged();
    if (node.id === store.localNodeId() && concurrency !== store.getSettings().concurrency) {
      store.saveSettings({ ...store.getSettings(), concurrency });
    }
    return c.json({ ok: true, node: publicNode(store.getNode(node.id)!, store.localNodeId()) });
  });

  app.delete("/api/nodes/:id", async (c) => {
    const thisNode = await refreshLocalNode();
    const id = c.req.param("id");
    if (id === thisNode.id) {
      return c.json({ error: "This computer is the master. It cannot be removed." }, 400);
    }
    const node = store.getNode(id);
    if (!node) return c.json({ error: "That encode node is not registered." }, 404);
    if (store.runningCountOnNode(id) > 0) {
      return c.json({ error: "Stop the running job on this node first." }, 409);
    }
    if (store.busyCountOnNode(id) > 0) {
      return c.json({ error: "Move or cancel waiting and paused jobs on this node first." }, 409);
    }
    if (store.getSettings().defaultEncodeNodeId === id) {
      store.saveSettings({ ...store.getSettings(), defaultEncodeNodeId: "" });
    }
    store.deleteNode(id);
    refreshIfAvailabilityChanged();
    return c.json({ ok: true, ...nodesPayload(thisNode.id) });
  });

  app.get("/api/worker", async (c) => {
    if (!isWorker) return c.json({ error: "This container is not a worker." }, 404);
    const hardwareInfo = await hardware();
    const join = workerLoop.snapshot();
    return c.json({
      role: "worker" as const,
      name: opts.env.nodeName || localHostname(),
      nodeId: store.localNodeId(),
      masterUrl: opts.env.masterUrl,
      version,
      hardware: hardwareInfo,
      hardwareLabel: nodeHardwareLabel(hardwareInfo),
      status: join.status,
      detail: join.detail,
      currentJobId: join.currentJobId,
    });
  });

  app.post("/api/cluster/hello", async (c) => {
    const denied = clusterAdmission(c);
    if (denied) return denied;
    const parsed = parseClusterHello(await readJson(c));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const now = clusterNow();
    const existing = store.getNode(parsed.hello.nodeId);
    store.upsertNode({
      id: parsed.hello.nodeId,
      name: parsed.hello.name,
      role: "worker",
      lastSeen: now,
      hardware: parsed.hello.hardware,
      concurrency: existing?.concurrency ?? parsed.hello.concurrency,
      enabled: existing?.enabled ?? true,
      version: parsed.hello.version,
      ffmpegVersion: parsed.hello.ffmpegVersion !== undefined ? parsed.hello.ffmpegVersion : existing?.ffmpegVersion ?? "",
      currentJobId: null,
      preview: parsed.hello.preview,
    });
    refreshIfAvailabilityChanged();
    const node = store.getNode(parsed.hello.nodeId);
    return c.json({ ok: true, nodeId: parsed.hello.nodeId, concurrency: node?.concurrency ?? parsed.hello.concurrency });
  });

  app.post("/api/cluster/heartbeat", async (c) => {
    const denied = clusterAdmission(c);
    if (denied) return denied;
    const parsed = parseClusterHeartbeat(await readJson(c));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const existing = store.getNode(parsed.beat.nodeId);
    if (!existing) return c.json({ error: CLUSTER_UNKNOWN_NODE }, 404);
    const now = opts.clock?.() ?? Date.now();
    store.upsertNode({
      ...existing,
      lastSeen: now,
      hardware: parsed.beat.hardware,
      currentJobId: parsed.beat.currentJobId,
      version: parsed.beat.version ? parsed.beat.version : existing.version,
      ffmpegVersion: parsed.beat.ffmpegVersion !== undefined ? parsed.beat.ffmpegVersion : existing.ffmpegVersion ?? "",
      preview: parsed.beat.preview,
    });
    store.renewNodeLeases(parsed.beat.nodeId, parsed.beat.runningJobIds, now + LEASE_MS);
    store.renewPreviewLeases(parsed.beat.nodeId, parsed.beat.runningPreviewIds, now + PREVIEW_LEASE_MS);
    refreshIfAvailabilityChanged();
    const node = store.getNode(parsed.beat.nodeId);
    return c.json({
      ok: true,
      cancelJobIds: store.cancelledIdsForNode(parsed.beat.nodeId),
      cancelPreviewIds: store.cancelledPreviewIdsForNode(parsed.beat.nodeId),
      concurrency: node?.concurrency ?? existing.concurrency,
    });
  });

  app.post("/api/cluster/claim", async (c) => {
    const denied = clusterAdmission(c);
    if (denied) return denied;
    const parsed = parseClusterClaim(await readJson(c));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    if (!store.getNode(parsed.nodeId)) return c.json({ error: CLUSTER_UNKNOWN_NODE }, 404);
    const claimed = jobs.claimForNode(parsed.nodeId, parsed.freeSlots);
    return c.json({ jobs: claimed });
  });

  app.post("/api/cluster/jobs/:id/progress", async (c) => {
    const denied = clusterAdmission(c);
    if (denied) return denied;
    const parsed = parseRemoteProgress(await readJson(c));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const result = jobs.progressRemote(c.req.param("id"), parsed.leaseToken, parsed.phase, parsed.progress, parsed.log);
    if ("cancelled" in result) return c.json({ cancelled: true }, 409);
    if ("error" in result) return c.json({ error: result.error }, result.status as 404 | 409);
    return c.json({ ok: true });
  });

  app.post("/api/cluster/jobs/:id/complete", async (c) => {
    const denied = clusterAdmission(c);
    if (denied) return denied;
    const parsed = parseRemoteComplete(await readJson(c));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const result = await jobs.completeRemote(c.req.param("id"), parsed.leaseToken, parsed.sidecarPath, parsed.output);
    if ("cancelled" in result) return c.json({ cancelled: true }, 409);
    if ("error" in result) return c.json({ error: result.error }, result.status as 404 | 409);
    return c.json({ ok: true });
  });

  app.post("/api/cluster/jobs/:id/fail", async (c) => {
    const denied = clusterAdmission(c);
    if (denied) return denied;
    const parsed = parseRemoteFail(await readJson(c));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const result = jobs.failRemote(c.req.param("id"), parsed.leaseToken, parsed.error);
    if ("cancelled" in result) return c.json({ cancelled: true }, 409);
    if ("error" in result) return c.json({ error: result.error }, result.status as 404 | 409);
    return c.json({ ok: true });
  });

  app.post("/api/cluster/previews/claim", async (c) => {
    const denied = clusterAdmission(c);
    if (denied) return denied;
    const parsed = parseClusterClaim(await readJson(c));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    if (!store.getNode(parsed.nodeId)) return c.json({ error: CLUSTER_UNKNOWN_NODE }, 404);
    const claimed = previews.claimForNode(parsed.nodeId, parsed.freeSlots);
    return c.json({ previews: claimed });
  });

  app.post("/api/cluster/previews/:id/progress", async (c) => {
    const denied = clusterAdmission(c);
    if (denied) return denied;
    const parsed = parsePreviewProgress(await readJson(c));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const result = previews.progress(c.req.param("id"), parsed.leaseToken, parsed.progress);
    if ("cancelled" in result) return c.json({ cancelled: true }, 409);
    if ("error" in result) return c.json({ error: result.error }, result.status as 404 | 409);
    return c.json({ ok: true });
  });

  app.post("/api/cluster/previews/:id/complete", async (c) => {
    const denied = clusterAdmission(c);
    if (denied) return denied;
    const parsed = parsePreviewComplete(await readJson(c));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const result = previews.complete(c.req.param("id"), parsed.leaseToken);
    if ("cancelled" in result) return c.json({ cancelled: true }, 409);
    if ("error" in result) return c.json({ error: result.error }, result.status as 404 | 409);
    return c.json({ ok: true });
  });

  app.post("/api/cluster/previews/:id/fail", async (c) => {
    const denied = clusterAdmission(c);
    if (denied) return denied;
    const parsed = parsePreviewFail(await readJson(c));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const result = previews.fail(c.req.param("id"), parsed.leaseToken, parsed.error);
    if ("cancelled" in result) return c.json({ cancelled: true }, 409);
    if ("error" in result) return c.json({ error: result.error }, result.status as 404 | 409);
    return c.json({ ok: true });
  });

  app.get("/api/settings", async (c) => {
    const settings = store.getSettings();
    const thisNodeId = store.localNodeId();
    const roots = store.listLibraryRoots();
    const placementKey = `${settings.reviewPath}|${roots.join("|")}`;
    const now = Date.now();
    const storage = placementCache && placementCache.key === placementKey && now - placementCache.at < PLACEMENT_CACHE_TTL_MS
      ? placementCache.value
      : await describePlacement(settings.reviewPath, roots).then((value) => {
          placementCache = { key: placementKey, at: now, value };
          return value;
        });
    return c.json({
      ...settings,
      defaultEncodeNodeId: resolvedDefaultEncodeNodeId(thisNodeId),
      hasWebhookToken: Boolean(store.webhookTokenHash()),
      hasWidgetKey: Boolean(store.widgetKeyHash()),
      hasClusterToken: Boolean(store.clusterTokenHash()),
      hasMcpToken: Boolean(store.mcpTokenHash()),
      alerts: alerts.publicView(),
      username: store.onlyUser()?.username ?? "",
      instances: publicInstances(),
      firstRun: firstRunState(),
      profilePreviews: profilePreviews(settings.sizeCaps),
      thisNodeId,
      storage,
    });
  });

  app.post("/api/settings/profiles/sync", async (c) => {
    const settings = store.getSettings();
    const results = [];
    for (const inst of store.listInstances()) {
      if (!inst.enabled || (inst.kind !== "radarr" && inst.kind !== "sonarr")) continue;
      const full = store.getInstance(inst.id);
      if (!full?.secret) continue;
      results.push(await syncProfiles({
        instanceId: inst.id,
        kind: inst.kind,
        url: inst.url,
        apiKey: decryptSecret(secret, full.secret),
        caps: settings.sizeCaps,
        fetch: httpFetch,
      }));
    }
    return c.json({ results });
  });

  app.put("/api/settings", async (c) => {
    const body: unknown = await c.req.json();
    const alertParsed = readAlertBody(body);
    if (!alertParsed.ok) return c.json({ error: alertParsed.error }, 400);
    const current = store.getSettings();
    const parsed = updateSettings(current, body);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const next = parsed.settings;
    const knownRoots = store.listLibraryRoots();
    const guardedPaths = [...knownRoots, ...store.listItems().map((item) => dirnameOf(item.path))];
    if (next.reviewPath && unsafeReviewPath(next.reviewPath, guardedPaths)) {
      return c.json({ error: "The review folder cannot sit inside an Arr library folder." }, 400);
    }
    if (
      next.defaultEncodeNodeId
      && !isAnyOpenNode(next.defaultEncodeNodeId)
      && !store.getNode(next.defaultEncodeNodeId)
      && next.defaultEncodeNodeId !== store.localNodeId()
    ) {
      return c.json({ error: "That encode node is not registered." }, 400);
    }
    const suggestionsChanged = suggestionSettingsChanged(current, next);
    store.saveSettings(next);
    placementCache = null;
    if (alertParsed.update) applyAlertUpdate(alertParsed.update);
    if (suggestionsChanged) await recomputeAllSuggestions();
    return c.json({ ok: true, settings: next, firstRun: firstRunState() });
  });

  app.post("/api/alerts/test", async (c) => {
    const result = await alerts.sendTest(httpFetch);
    if (!result.ok) return c.json({ error: result.error }, 400);
    return c.json({ ok: true });
  });

  app.post("/api/alerts/test-email", async (c) => {
    const result = await alerts.sendTestEmail();
    if (!result.ok) return c.json({ error: result.error }, 400);
    return c.json({ ok: true });
  });

  app.post("/api/alerts/test-discord", async (c) => {
    const result = await alerts.sendTestDiscord(httpFetch);
    if (!result.ok) return c.json({ error: result.error }, 400);
    return c.json({ ok: true });
  });

  app.post("/api/auth/password", async (c) => {
    const body = await c.req.json<{ username?: string; password?: string }>();
    const user = store.onlyUser();
    if (!user || !body.username || !body.password) return c.json({ error: "Username and password are required." }, 400);
    const hash = await argon2.hash(body.password, { type: argon2.argon2id });
    store.updateUser(user.id, body.username, hash);
    store.deleteUserSessions(user.id);
    const sid = store.createSession(user.id, SESSION_TTL, opts.clock?.() ?? Date.now());
    setCookie(c, "polisharr", sid, cookieOpts);
    return c.json({ ok: true });
  });

  app.get("/api/integrations", (c) => c.json({ instances: publicInstances() }));

  app.post("/api/integrations", async (c) => {
    const body = await c.req.json<{
      kind?: ArrKind | PlayerKind;
      name?: string;
      url?: string;
      apiKey?: string;
      token?: string;
      enabled?: boolean;
      id?: string;
    }>();
    if (!body.kind || !body.name || !body.url) return c.json({ error: "Kind, name, and URL are required." }, 400);
    if (!["radarr", "sonarr", "plex", "jellyfin"].includes(body.kind)) {
      return c.json({ error: "That integration kind is invalid." }, 400);
    }
    const secretPlain = body.apiKey ?? body.token;
    const id = store.upsertInstance({
      id: body.id,
      kind: body.kind,
      name: body.name,
      url: body.url,
      secret: secretPlain ? encryptSecret(secret, secretPlain) : undefined,
      enabled: body.enabled ?? true,
    });
    if (body.kind === "jellyfin") playbackMonitor.forgetConnection(id);
    return c.json({ ok: true, id, instances: publicInstances() });
  });

  app.delete("/api/integrations/:id", (c) => {
    const id = c.req.param("id");
    const inst = store.getInstance(id);
    store.deleteInstance(id);
    if (inst?.kind === "jellyfin") playbackMonitor.forgetConnection(id);
    return c.json({ ok: true, instances: publicInstances() });
  });

  app.post("/api/integrations/:id/test", async (c) => {
    const inst = store.getInstance(c.req.param("id"));
    if (!inst) return c.json({ error: "That connection does not exist." }, 404);
    const key = inst.secret ? decryptSecret(secret, inst.secret) : "";
    if (inst.kind === "radarr") {
      const result = await testRadarr({ url: inst.url, apiKey: key }, httpFetch);
      return c.json(result, result.ok ? 200 : 400);
    }
    if (inst.kind === "sonarr") {
      const result = await testSonarr({ url: inst.url, apiKey: key }, httpFetch);
      return c.json(result, result.ok ? 200 : 400);
    }
    if (inst.kind === "plex") {
      const result = await testPlex(inst.url, key, httpFetch);
      return c.json(result, result.ok ? 200 : 400);
    }
    const result = await testJellyfin(inst.url, key, httpFetch);
    return c.json(result, result.ok ? 200 : 400);
  });

  app.get("/api/playback/settings", (c) => c.json(playbackSettingsPayload()));

  app.put("/api/playback/settings", async (c) => {
    const body: unknown = await readJson(c);
    const jellyfinIds = store.listInstances().filter((row) => row.kind === "jellyfin").map((row) => row.id);
    const arrIds = store.listInstances().filter((row) => row.kind === "radarr" || row.kind === "sonarr").map((row) => row.id);
    const nodeIds = [...store.listNodes().map((row) => row.id), store.localNodeId()];
    const parsed = parsePlaybackSettingsInput(body, {
      jellyfinIds,
      arrIds,
      nodeIds,
      current: store.getPlaybackSettings(),
    });
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const overlay = new Map(parsed.connections.map((row) => [row.connectionId, row]));
    const next = store.getPlaybackSettings().map((row) => overlay.get(row.connectionId) ?? row);
    store.savePlaybackSettings(next);
    await playbackMonitor.refresh();
    return c.json({ ok: true, ...playbackSettingsPayload() });
  });

  app.post("/api/playback/connections/:id/test", async (c) => {
    const inst = store.getInstance(c.req.param("id"));
    if (!inst || inst.kind !== "jellyfin") return c.json({ error: "That Jellyfin connection does not exist." }, 404);
    const key = inst.secret ? decryptSecret(secret, inst.secret) : "";
    const connection = await testJellyfin(inst.url, key, httpFetch, opts.playbackTimeoutMs ?? PLAYBACK_REQUEST_TIMEOUT_MS);
    if (!connection.ok) {
      return c.json({
        ok: false,
        connection,
        playback: {
          ok: false,
          credentialKind: "unknown",
          householdVisible: false,
          kind: "connect",
          message: connection.message,
        },
      }, 400);
    }
    const playback = await jellyfinPlayback.testPlaybackAccess({ url: inst.url, token: key });
    return c.json({
      ok: playback.ok,
      connection,
      playback,
    }, playback.ok ? 200 : 400);
  });

  app.get("/api/playback/observations", (c) => {
    const parsed = parsePlaybackListQuery(playbackQuery(c), { days: PLAYBACK_HISTORY_DAYS });
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const listed = playbackDiagnostics.listObservations(parsed.value);
    const coverage = playbackMonitor.coverage();
    const stale = new Set(coverage.connections.filter((row) => row.stale).map((row) => row.connectionId));
    return c.json({
      items: listed.items.map((row) => ({
        ...row,
        stale: stale.has(row.connectionId),
      })),
      total: listed.total,
      nextOffset: listed.nextOffset,
      windowDays: listed.windowDays,
      windowStartAt: listed.windowStartAt,
      connections: coverage.connections,
    });
  });

  app.get("/api/playback/diagnostics", (c) => {
    const parsed = parsePlaybackListQuery(playbackQuery(c), { days: PLAYBACK_DIAGNOSTIC_DAYS });
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const listed = playbackDiagnostics.listDiagnostics(parsed.value);
    const coverage = playbackMonitor.coverage();
    const stale = new Set(coverage.connections.filter((row) => row.stale).map((row) => row.connectionId));
    return c.json({
      items: listed.items.map((row) => ({
        ...row,
        stale: stale.has(row.connectionId),
      })),
      total: listed.total,
      nextOffset: listed.nextOffset,
      windowDays: listed.windowDays,
      windowStartAt: listed.windowStartAt,
      connections: coverage.connections,
    });
  });

  app.post("/api/playback/diagnostics/:id/dismiss", (c) => {
    const result = playbackDiagnostics.dismiss(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, result.status);
    return c.json({ ok: true });
  });

  app.post("/api/playback/diagnostics/:id/repair-draft", async (c) => {
    const result = await playbackDiagnostics.repairDraft(c.req.param("id"));
    if (!("ok" in result)) return c.json({ error: result.error }, result.status);
    return c.json({ ok: true, ...result.repair, queued: false });
  });

  app.delete("/api/playback/history", (c) => {
    store.clearPlaybackHistory();
    return c.json({ ok: true, coverage: playbackMonitor.coverage() });
  });

  function playbackSettingsPayload() {
    const coverage = new Map(playbackMonitor.coverage().connections.map((row) => [row.connectionId, row]));
    return {
      connections: store.getPlaybackSettings().map((row) => {
        const inst = store.getInstance(row.connectionId);
        return {
          ...row,
          name: inst?.name ?? "",
          url: inst?.url ?? "",
          health: coverage.get(row.connectionId) ?? {
            connectionId: row.connectionId,
            observePlayback: row.observePlayback,
            status: playbackMonitoringEnabled(row) ? "unknown" : "off",
            lastSuccessAt: null,
            lastError: null,
            complete: false,
            credentialKind: "unknown",
            householdVisible: false,
            stale: playbackMonitoringEnabled(row),
          },
        };
      }),
      historyDays: PLAYBACK_HISTORY_DAYS,
      historyMaxOccurrences: PLAYBACK_HISTORY_MAX,
    };
  }

  app.post("/api/library/refresh", async (c) => {
    const result = await sync.refresh();
    if (suggestionSettingsChanged(lastSuggestionSettings, store.getSettings())) await recomputeAllSuggestions();
    return c.json({ ...result, inspect: store.getInspectState() });
  });

  function afterInspect(itemId: string): Suggestion | null {
    if (!isWorker && queueAutoLanguageId(itemId, { restart: true })) return store.openSuggestionForItem(itemId) ?? null;
    const suggestion = recomputeSuggestion(itemId);
    scheduleAutomaticImport(itemId);
    return suggestion;
  }

  function itemNeedsAutoLanguageId(itemId: string, suggestion?: Suggestion | null): boolean {
    if (isWorker) return false;
    const item = store.getItem(itemId);
    const report = store.getInspection(itemId);
    if (!item || !report) return false;
    const settings = store.getSettings();
    const open = suggestion === undefined ? store.openSuggestionForItem(itemId) ?? null : suggestion;
    return autoLanguageIdEligible({
      enabled: settings.suggestionDefaults.identifyUnknownLanguages,
      enabledSince: settings.identifyUnknownLanguagesSince,
      fileChangedAt: item.fileChangedAt ?? 0,
      hasSuggestedWork: suggestionRewritesFile(open?.actions ?? []),
      report,
      whisperAvailable,
      pgsOcrAvailable,
    });
  }

  function queueAutoLanguageId(itemId: string, options?: { suggestion?: Suggestion | null; restart?: boolean }): boolean {
    const suggestion = options && "suggestion" in options ? options.suggestion ?? null : undefined;
    if (!itemNeedsAutoLanguageId(itemId, suggestion)) return false;
    const queued = languageIdQueue.includes(itemId);
    const active = languageIdActiveId === itemId;
    if (options?.restart && active) {
      languageIdGeneration.set(itemId, (languageIdGeneration.get(itemId) ?? 0) + 1);
      languageIdQueue.push(itemId);
      void drainAutoLanguageId();
      return true;
    }
    if (queued || active) return true;
    languageIdGeneration.set(itemId, (languageIdGeneration.get(itemId) ?? 0) + 1);
    languageIdQueue.push(itemId);
    void drainAutoLanguageId();
    return true;
  }

  async function ensureLanguageId(itemId: string): Promise<void> {
    await languageToolsReady;
    if (!itemNeedsAutoLanguageId(itemId)) return languageIdDone.get(itemId) ?? Promise.resolve();
    let pending = languageIdDone.get(itemId);
    if (!pending) {
      pending = new Promise((resolve) => {
        languageIdResolvers.set(itemId, resolve);
      });
      languageIdDone.set(itemId, pending);
    }
    if (languageIdActiveId === itemId) return pending;
    const queuedAt = languageIdQueue.indexOf(itemId);
    if (queuedAt >= 0) {
      if (queuedAt > 0) {
        languageIdQueue.splice(queuedAt, 1);
        languageIdQueue.unshift(itemId);
      }
    } else {
      languageIdGeneration.set(itemId, (languageIdGeneration.get(itemId) ?? 0) + 1);
      languageIdQueue.unshift(itemId);
    }
    void drainAutoLanguageId();
    return pending;
  }

  function settleLanguageId(itemId: string): void {
    if (languageIdQueue.includes(itemId) || languageIdActiveId === itemId) return;
    languageIdResolvers.get(itemId)?.();
    languageIdResolvers.delete(itemId);
    languageIdDone.delete(itemId);
  }

  async function drainAutoLanguageId(): Promise<void> {
    if (languageIdActive) return;
    languageIdActive = true;
    try {
      while (languageIdQueue.length > 0) {
        const itemId = languageIdQueue.shift();
        if (!itemId || languageIdQueue.includes(itemId)) continue;
        languageIdActiveId = itemId;
        try {
          await finishAutoLanguageId(itemId);
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          if (!/not open/i.test(message)) {
            console.error(`Language identification could not finish because ${message || "the identification failed."}`);
          }
        } finally {
          languageIdActiveId = null;
          settleLanguageId(itemId);
        }
      }
    } finally {
      languageIdActive = false;
      if (languageIdQueue.length > 0) void drainAutoLanguageId();
    }
  }

  async function finishAutoLanguageId(itemId: string): Promise<void> {
    const generation = languageIdGeneration.get(itemId) ?? 0;
    const item = store.getItem(itemId);
    const report = store.getInspection(itemId);
    if (!item || !report) return;
    const input = isIsoPath(item.path)
      ? isoRemuxInputs(item.path, report)[0] ?? ["-i", item.path]
      : ["-i", item.path];
    let next = report;
    try {
      next = await identifyUnknownLanguages(report, {
        whisperAvailable,
        pgsOcrAvailable,
        input,
        extractAudio: extractLanguageClip,
        runLid: runLanguageLid,
        extractSubtitle: extractSubtitleSample,
        extractSup: extractSubtitleSup,
        ocrPgs: runPgsOcr,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "the identification failed";
      console.error(`Language identification could not read ${item.path} because ${message}.`);
    }
    if ((languageIdGeneration.get(itemId) ?? 0) !== generation) return;
    if (!store.fileStillCurrent(item) || store.getInspectionSig(itemId) !== report.sourceSig) return;
    next = { ...next, autoLanguageIdKey: languageIdAttemptKey({ whisperAvailable, pgsOcrAvailable }) };
    const identified = identifiedLanguageSentence(report, next);
    if (identified) console.info(`Polisharr identified ${identified} in ${item.path}.`);
    store.saveInspection(item.id, next);
    for (const sibling of store.itemsForPath(item.path, item.instanceId)) {
      if (sibling.id === item.id || sibling.sizeBytes !== item.sizeBytes) continue;
      store.saveInspection(sibling.id, next);
      refreshWaitingPlans(sibling.id, recomputeSuggestion(sibling.id));
      scheduleAutomaticImport(sibling.id);
    }
    refreshWaitingPlans(item.id, recomputeSuggestion(item.id));
    scheduleAutomaticImport(item.id);
  }

  function refreshWaitingPlans(itemId: string, suggestion: Suggestion | null): void {
    const job = store.activeJobForItem(itemId);
    if (!job?.suggestionId || job.status === "running") return;
    if (!suggestion) {
      if (store.cancelWaitingJob(job.id, "Polisharr identified the languages and this file no longer needs that work.")) {
        store.addHistory(itemId, "cancelled", 0);
      }
      return;
    }
    const item = store.getItem(itemId);
    if (!item) return;
    const prior = isExecutablePlan(job.plan) ? job.plan : null;
    const locked = prior?.writeModeLocked === true;
    const updated = bindPlanInput({ ...planFromSuggestion(suggestion, job.writeMode), writeModeLocked: locked }, item, store.getInspection(itemId));
    if (updated.approvedInput && prior?.approvedInput) {
      updated.approvedInput.revision = prior.approvedInput.revision;
      updated.approvedInput.listedBytes = prior.approvedInput.listedBytes;
    }
    store.replaceWaitingJobPlan(job.id, updated, suggestion.warning);
  }

  function identifiedLanguageSentence(before: InspectionReport, after: InspectionReport): string {
    const parts: string[] = [];
    for (const track of after.audio) {
      const previous = before.audio.find((row) => row.index === track.index);
      if (previous && track.languagePending && previous.language !== track.language) {
        parts.push(`soundtrack ${track.index} as ${languageDisplayName(track.language)}`);
      }
    }
    for (const track of after.subtitles) {
      const previous = before.subtitles.find((row) => row.index === track.index);
      if (previous && track.languagePending && previous.language !== track.language) {
        parts.push(`subtitle ${track.index} as ${languageDisplayName(track.language)}`);
      }
    }
    return parts.join(", ");
  }

  function suggestionContext() {
    return {
      settings: store.getSettings(),
      exclusions: store.listExclusions(),
      av1Available: clusterAv1(),
      hardwareAvailable: clusterHardware(),
    };
  }

  function recomputeSuggestion(itemId: string, context = suggestionContext(), identifyLanguages = true): Suggestion | null {
    const item = store.getItem(itemId);
    const report = store.getInspection(itemId);
    if (!item || !report) return null;
    const { settings, exclusions, av1Available, hardwareAvailable } = context;
    // A worker can expire and reconnect between two checks of the node list.
    if (lastAvailability?.av1Available !== av1Available || lastAvailability.hardwareAvailable !== hardwareAvailable) {
      lastAvailability = undefined;
    }
    const suggestion = buildSuggestion({
      item,
      report,
      settings,
      sizeExempt: item.sizeExempt,
      excluded: itemExcluded(item, exclusions),
      videoTarget: store.videoTargetForItem(item) ?? houseVideoTarget(settings, item.type),
      av1Available,
      hardwareAvailable,
      audioMix: store.audioMixForItem(item),
    });
    const saved = store.saveSuggestion(itemId, suggestion) ?? null;
    store.updateOpenJobWarnings(itemId, saved?.warning ?? null);
    if (identifyLanguages && !isWorker && settings.suggestionDefaults.identifyUnknownLanguages) queueAutoLanguageId(itemId, { suggestion: saved });
    return saved;
  }

  let lastSuggestionSettings = store.getSettings();
  let lastAvailability: { av1Available: boolean; hardwareAvailable: boolean } | undefined;
  let rebuildVersion = 0;
  let latestRebuild: Promise<void>;

  function recomputeAllSuggestions(): Promise<void> {
    latestRebuild = rebuildSuggestions(++rebuildVersion);
    return latestRebuild;
  }

  async function rebuildSuggestions(version: number): Promise<void> {
    const context = suggestionContext();
    lastSuggestionSettings = context.settings;
    lastAvailability = { av1Available: context.av1Available, hardwareAvailable: context.hardwareAvailable };
    let after: string | null = "";
    while (version === rebuildVersion && after !== null) {
      after = store.forInspectedBatch(after, 64, (id) => recomputeSuggestion(id, context));
      if (after !== null) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // An overlapping update takes over the remaining work. Both callers need the final suggestions.
    if (version !== rebuildVersion) await latestRebuild;
  }

  function refreshIfAvailabilityChanged(): void {
    if (lastAvailability?.av1Available !== clusterAv1() || lastAvailability.hardwareAvailable !== clusterHardware()) {
      refreshHardwareSuggestions();
    }
  }

  function refreshHardwareSuggestions(): void {
    void recomputeAllSuggestions().catch((error: unknown) => {
      lastAvailability = undefined;
      console.error("Polisharr could not update library suggestions.", error);
    });
  }

  let lastHardware: HardwareInfo = { backend: "none", cuda: false, vaapi: false, videotoolbox: false, av1: false, reason: null };
  void hardware().then((h) => {
    lastHardware = h;
    refreshHardwareSuggestions();
  });

  function clusterNow(): number {
    return opts.clock?.() ?? Date.now();
  }

  function clusterAv1(): boolean {
    const nodes = store.listNodes();
    if (nodes.length === 0) return lastHardware.backend !== "none" && lastHardware.av1;
    return clusterHasAv1(nodes, clusterNow());
  }

  function clusterHardware(): boolean {
    const nodes = store.listNodes();
    if (nodes.length === 0) return lastHardware.backend !== "none";
    return clusterHasHardware(nodes, clusterNow());
  }

  app.get("/api/library/movies", (c) => {
    const { offset, limit } = pageRequest(c.req.query("offset"), c.req.query("limit"));
    const requestedSort = c.req.query("sort");
    const sort = requestedSort === "size" || requestedSort === "quality" ? requestedSort : "title";
    return c.json(library.movies(offset, limit, sort, c.req.query("work") === "1", c.req.query("q")));
  });
  app.get("/api/library/series", (c) => {
    const { offset, limit } = pageRequest(c.req.query("offset"), c.req.query("limit"));
    const sort = c.req.query("sort");
    return c.json(library.series(offset, limit, sort === "episodes" || sort === "suggestions" ? sort : "title", c.req.query("work") === "1", c.req.query("q")));
  });
  const verifier = new EpisodeVerifier(store, opts.env, httpFetch);
  app.on(["GET", "POST", "DELETE"], "/api/library/series/:instanceId/:seriesId/verification", (c) => {
    const instanceId = c.req.param("instanceId");
    const seriesId = Number(c.req.param("seriesId"));
    if (!Number.isSafeInteger(seriesId) || seriesId < 1) return c.json({ error: "That series id is invalid." }, 400);
    const instance = store.getInstance(instanceId);
    const episodes = store.listSeriesEpisodes(instanceId, seriesId);
    if (isWorker || instance?.kind !== "sonarr" || !episodes.length) return c.json({ error: "That series is not in the library." }, 404);
    if (c.req.method === "GET") {
      const { offset, limit } = pageRequest(c.req.query("offset"), c.req.query("limit"));
      return c.json(verifier.page(instanceId, seriesId, episodes, offset, limit, c.req.query("flagged") === "1"));
    }
    if (c.req.method === "DELETE") return c.json({ ok: verifier.cancel(instanceId, seriesId) });
    const connection = instance.enabled && instance.secret
      ? { url: instance.url, apiKey: decryptSecret(secret, instance.secret) } : undefined;
    const page = verifier.start(instanceId, seriesId, episodes, connection);
    if (!page) return c.json({ error: "Another series scan is running. Wait for it to finish." }, 409);
    return c.json(page, 202);
  });

  app.get("/api/library/series/:instanceId/:seriesId/episodes", (c) => {
    const seriesId = Number(c.req.param("seriesId"));
    if (!Number.isSafeInteger(seriesId) || seriesId < 0) {
      return c.json({ error: "That series id is invalid." }, 400);
    }
    const { offset, limit } = pageRequest(c.req.query("offset"), c.req.query("limit"));
    return c.json(library.episodes(c.req.param("instanceId"), seriesId, offset, limit, c.req.query("work") === "1", c.req.query("q")));
  });
  app.get("/api/inspect/status", (c) => {
    const state = store.getInspectState();
    const now = Date.now();
    if (!state.walking && now - lastLeftoverCheckAt >= LEFTOVER_CHECK_INTERVAL_MS) {
      lastLeftoverCheckAt = now;
      if (inspections.leftoverCount() > 0) void inspections.inspectPending();
    }
    return c.json(state);
  });
  app.get("/api/errors", (c) => {
    const { offset, limit } = pageRequest(c.req.query("offset"), c.req.query("limit"));
    return c.json(store.errorPage(offset, limit, c.req.query("q")?.trim()));
  });

  app.post("/api/library/items/:id/recheck", async (c) => {
    const item = store.getItem(c.req.param("id"));
    if (!item) return c.json({ error: "This title is no longer in the library." }, 404);
    if (!store.fileErrorReason(item.path)) return c.json({ error: "This file no longer has an error. Refresh the list." }, 409);
    if (store.activeJobForPath(item.path, item.instanceId) || store.pendingReviewForPath(item.path, item.instanceId)) {
      return c.json({ error: "Finish the work in Queue or Review before checking this file." }, 409);
    }
    if (checkingPaths.has(item.path)) return c.json({ error: "Polisharr is already checking this file." }, 409);
    checkingPaths.add(item.path);
    try {
      const result = await rechecks.inspectOne(item.id);
      if (!store.fileStillCurrent(item)) return c.json({ error: "The library file changed. Refresh the list." }, 409);
      const state = store.getInspectState();
      if (!state.walking) {
        const { total, failed } = store.inspectionCounts();
        store.setInspectState({ ...state, failed, inspected: Math.max(0, total - state.pending - failed) });
      }
      const reason = store.fileErrorReason(item.path);
      if (reason) return c.json({ error: reason }, 422);
      if (!result.ok) return c.json({ error: result.warning }, 422);
      return c.json({ ok: true });
    } finally {
      checkingPaths.delete(item.path);
    }
  });

  app.post("/api/library/items/:id/force", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    const item = store.getItem(c.req.param("id"));
    if (!item) return c.json({ error: "That title is not in the library." }, 404);
    const report = store.getInspection(item.id);
    if (!report) return c.json({ error: "This file has not been inspected yet, or the path is unreadable." }, 400);
    const settings = store.getSettings();
    const suggestion = buildSuggestion({
      item,
      report,
      settings,
      sizeExempt: false,
      excluded: false,
      forceTranscode: true,
      videoTarget: encodeTargetFor(item),
      av1Available: clusterAv1(),
      hardwareAvailable: clusterHardware(),
    });
    if (!suggestion) return c.json({ error: "Force did not create work for this title." }, 400);
    const saved = store.saveSuggestion(item.id, suggestion, "manual");
    return c.json({ ok: true, onSuggestions: true, suggestion: saved });
  });

  app.post("/api/library/items/:id/stereo", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    const item = store.getItem(c.req.param("id"));
    if (!item) return c.json({ error: "That title is not in the library." }, 404);
    const report = store.getInspection(item.id);
    if (!report) return c.json({ error: "This file has not been inspected yet, or the path is unreadable." }, 400);
    const settings = store.getSettings();
    const suggestion = buildSuggestion({
      item,
      report,
      settings,
      sizeExempt: item.sizeExempt,
      excluded: false,
      forceStereo: true,
      videoTarget: encodeTargetFor(item),
      av1Available: clusterAv1(),
      hardwareAvailable: clusterHardware(),
    });
    if (!suggestion?.actions.includes("add_stereo")) {
      return c.json({ error: stereoUnavailable(report) }, 400);
    }
    return c.json({ ok: true, onSuggestions: true, suggestion: store.saveSuggestion(item.id, suggestion, "manual") });
  });

  app.post("/api/library/items/:id/exempt", async (c) => {
    const body = await c.req.json<{ exempt?: boolean }>();
    store.setExempt(c.req.param("id"), Boolean(body.exempt));
    recomputeSuggestion(c.req.param("id"));
    return c.json({ ok: true, item: library.item(c.req.param("id"))! });
  });

  app.post("/api/library/items/:id/video-target", async (c) => {
    const item = store.getItem(c.req.param("id"));
    if (!item) return c.json({ error: "That title is not in the library." }, 404);
    if (item.type !== "movie") {
      return c.json({ error: "Set encode target on the series header for TV." }, 400);
    }
    const body: unknown = await c.req.json();
    const raw = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).videoTarget : undefined;
    const target = raw === null || raw === "" ? null : parseVideoTarget(raw);
    if (raw !== null && raw !== "" && !target) return c.json({ error: "Encode target must be HEVC, AV1, or house default." }, 400);
    store.setItemVideoTarget(item.id, target);
    recomputeSuggestion(item.id);
    return c.json({ ok: true, item: titleDetails(item.id), ...store.movieHealth() });
  });

  app.post("/api/library/series/:instanceId/:seriesId/video-target", async (c) => {
    const seriesId = Number(c.req.param("seriesId"));
    if (!Number.isSafeInteger(seriesId) || seriesId < 0) return c.json({ error: "That series id is invalid." }, 400);
    const instanceId = c.req.param("instanceId");
    const episodes = store.listSeriesEpisodes(instanceId, seriesId);
    if (episodes.length === 0) return c.json({ error: "That series is not in the library." }, 404);
    const body: unknown = await c.req.json();
    const raw = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).videoTarget : undefined;
    const target = raw === null || raw === "" ? null : parseVideoTarget(raw);
    if (raw !== null && raw !== "" && !target) return c.json({ error: "Encode target must be HEVC, AV1, or house default." }, 400);
    store.setSeriesVideoTarget(instanceId, seriesId, target);
    const context = suggestionContext();
    store.transaction(() => {
      for (const episode of episodes) recomputeSuggestion(episode.id, context);
    });
    return c.json({ ok: true, videoTarget: target, ...store.seriesHealth(instanceId, seriesId) });
  });

  app.post("/api/library/series/:instanceId/:seriesId/audio-mix", async (c) => {
    const seriesId = Number(c.req.param("seriesId"));
    if (!Number.isSafeInteger(seriesId) || seriesId < 0) return c.json({ error: "That series id is invalid." }, 400);
    const instanceId = c.req.param("instanceId");
    const episodes = store.listSeriesEpisodes(instanceId, seriesId);
    if (episodes.length === 0) return c.json({ error: "That series is not in the library." }, 404);
    const body: unknown = await c.req.json();
    const raw = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).audioMix : undefined;
    const mix = raw === null || raw === "" ? null : parseAudioMix(raw);
    if (raw !== null && raw !== "" && !mix) return c.json({ error: "Audio mix must be stereo, surround, or house default." }, 400);
    store.setSeriesAudioMix(instanceId, seriesId, mix);
    const context = suggestionContext();
    store.transaction(() => {
      for (const episode of episodes) recomputeSuggestion(episode.id, context);
    });
    return c.json({ ok: true, audioMix: mix, ...store.seriesHealth(instanceId, seriesId) });
  });

  // Use the same plan as enqueue. A stereo replacement, for example, is not a separate removal and addition.
  function titleDetails(id: string) {
    const detail = library.item(id, true);
    if (!detail) return undefined;
    const mode = store.getSettings().writeMode;
    const suggestion = detail.suggestion && store.getSuggestion(detail.suggestion.id);
    const review = store.pendingReviewForItem(id) ?? store.pendingReviewForPath(detail.path, detail.instanceId);
    const job = review ? store.getJob(review.jobId) : store.activeJobForItem(id) ?? store.activeJobForPath(detail.path, detail.instanceId);
    const destination = review ? "review" : job ? "queue" : null;
    const queuedPlan = job && isExecutablePlan(job.plan)
      ? { ...job.plan, approvedInput: undefined, writeMode: job.status === "running" || review ? job.writeMode : effectiveWriteMode(job.plan, mode) }
      : null;
    return {
      ...detail,
      videoTarget: store.videoTargetForItem(detail),
      existingWork: destination ? { destination, status: review?.status ?? job?.status, plan: queuedPlan } : null,
      suggestedPlan: !destination && suggestion && !isArrSearchOnly(suggestion.actions) ? planFromSuggestion(suggestion, mode) : null,
    };
  }

  app.get("/api/library/items/:id", async (c) => {
    const item = store.getItem(c.req.param("id"));
    if (!item) return c.json({ error: "That title is not in the library." }, 404);
    const detail = titleDetails(item.id);
    const fast = c.req.query("fast") === "1";
    const links = fast ? instantTitleLinks(item) : await resolveTitleLinks(item);
    const settings = store.getSettings();
    return c.json({
      item: { ...detail, links },
      hardware: lastHardware,
      av1Available: clusterAv1(),
      settings: {
        writeMode: settings.writeMode,
        movieVideoTarget: settings.movieVideoTarget,
        tvVideoTarget: settings.tvVideoTarget,
        preferredLanguage: settings.preferredLanguage,
        additionalLanguages: settings.additionalLanguages,
      },
      languageId: { available: Boolean(opts.runLanguageLid || opts.env.whisperLid) },
      pgsOcr: { available: Boolean(opts.runPgsOcr || opts.env.pgsOcr) },
      playback: playbackDiagnostics.titleSummary(item.id),
    });
  });

  app.get("/api/library/items/:id/links", async (c) => {
    const item = store.getItem(c.req.param("id"));
    if (!item) return c.json({ error: "That title is not in the library." }, 404);
    return c.json({ links: await resolveTitleLinks(item) });
  });

  app.post("/api/library/items/:id/plan", async (c) => {
    const item = store.getItem(c.req.param("id"));
    if (!item) return c.json({ error: "That title is not in the library." }, 404);
    const report = store.getInspection(item.id);
    if (!report) return c.json({ error: "This file has not been inspected yet, or the path is unreadable." }, 400);
    const body = await c.req.json<{ draft?: CustomPlanDraft }>();
    const result = validateCustomPlan({
      item,
      report,
      settings: store.getSettings(),
      hardware: lastHardware,
      draft: body.draft ?? {},
      av1Available: clusterAv1(),
    });
    if (!result.ok) return c.json({ ok: false, errors: result.errors }, 400);
    return c.json({ ok: true, plan: result.plan });
  });

  app.post("/api/library/items/:id/queue", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    const item = store.getItem(c.req.param("id"));
    if (!item) return c.json({ error: "That title is not in the library." }, 404);
    const report = store.getInspection(item.id);
    if (!report) return c.json({ error: "This file has not been inspected yet, or the path is unreadable." }, 400);
    const body = await c.req.json<{ draft?: CustomPlanDraft; runNow?: boolean; assignedNodeId?: string; playbackDiagnosticId?: string }>();
    if (typeof body.playbackDiagnosticId === "string" && body.playbackDiagnosticId) {
      const evidence = await playbackDiagnostics.revalidate(body.playbackDiagnosticId);
      if (!("ok" in evidence)) return c.json({ error: evidence.error }, evidence.status);
      if (evidence.item.id !== item.id) {
        return c.json({ error: "That repair draft belongs to a different title." }, 409);
      }
    }
    const result = validateCustomPlan({
      item,
      report,
      settings: store.getSettings(),
      hardware: lastHardware,
      draft: body.draft ?? {},
      av1Available: clusterAv1(),
    });
    if (!result.ok) return c.json({ ok: false, errors: result.errors }, 400);
    const queued = jobs.enqueueCustom(item.id, result.plan, {
      runNow: Boolean(body.runNow),
      assignedNodeId: typeof body.assignedNodeId === "string" ? body.assignedNodeId : undefined,
    });
    if ("error" in queued) return c.json({ error: queued.error }, queued.status as 400 | 404 | 409);
    return c.json({ ok: true, id: queued.id, plan: result.plan });
  });

  const confirmBody = async (c: Context): Promise<boolean> => {
    const body = await c.req.json<{ confirm?: boolean }>().catch(() => ({} as { confirm?: boolean }));
    return body.confirm === true;
  };

  const arrConnection = (item: { instanceId: string }) => {
    const inst = store.getInstance(item.instanceId);
    if (!inst || (inst.kind !== "radarr" && inst.kind !== "sonarr") || !inst.secret) return null;
    return { kind: inst.kind, url: inst.url, apiKey: decryptSecret(secret, inst.secret) };
  };

  const replaceAndSearch = async (c: Context) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    if (!await confirmBody(c)) {
      return c.json({ error: "Confirm that Radarr or Sonarr should remove this file and search again." }, 400);
    }
    const item = store.getItem(c.req.param("id") ?? "");
    if (!item) return c.json({ error: "That title is not in the library." }, 404);
    if (store.activeJobForPath(item.path, item.instanceId) || store.pendingReviewForPath(item.path, item.instanceId)) {
      return c.json({ error: "Finish or cancel the current work on this title first." }, 409);
    }
    const inst = arrConnection(item);
    if (!inst) return c.json({ error: "This title has no Radarr or Sonarr connection to search with." }, 400);
    const result = await deleteArrFileAndSearch({
      kind: inst.kind,
      url: inst.url,
      apiKey: inst.apiKey,
      arrId: item.arrId,
      episodeFileId: item.arrEpisodeFileId,
    }, httpFetch);
    if (!result.ok && !result.removed) return c.json({ error: result.error }, 502);
    const siblings = store.deleteItemsForPath(item.path, item.instanceId);
    if (!result.ok) {
      store.rememberSearchRetry(item);
      store.addHistory(item.id, "failed", 0, Date.now(), { title: displayTitle(item), error: result.error });
      return c.json({ error: result.error, removed: true }, 502);
    }
    for (const row of siblings) store.addHistory(row.id, "searched", 0, Date.now(), { title: displayTitle(row) });
    return c.json({ ok: true, ...store.movieHealth(), ...item.type === "episode" && item.arrSeriesId != null
      ? store.seriesHealth(item.instanceId, item.arrSeriesId)
      : {} });
  };

  app.post("/api/library/items/:id/search-preferred", replaceAndSearch);
  app.post("/api/library/items/:id/replace-search", replaceAndSearch);

  app.post("/api/library/items/:id/retry-search", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    if (!await confirmBody(c)) return c.json({ error: "Confirm the search retry." }, 400);
    const id = c.req.param("id");
    const retry = store.searchRetry(id);
    if (!retry || store.getItem(id)) return c.json({ error: "This title no longer needs a search retry." }, 409);
    const connection = arrConnection(retry);
    if (!connection) return c.json({ error: "Reconnect Radarr or Sonarr to retry the search." }, 400);
    const result = await searchAfterRemoval({ ...connection, arrId: retry.arrId }, httpFetch);
    if (!result.ok) return c.json({ error: result.error }, 502);
    store.forgetSearchRetry(id);
    store.addHistory(id, "searched", 0, Date.now(), { title: retry.title });
    return c.json({ ok: true });
  });

  const untrackTitle = async (c: Context, itemId: string) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    if (!await confirmBody(c)) {
      return c.json({ error: "Confirm that Radarr or Sonarr should delete this title and stop tracking it." }, 400);
    }
    const item = store.getItem(itemId);
    if (!item) return c.json({ error: "That title is not in the library." }, 404);
    const inst = arrConnection(item);
    if (!inst) return c.json({ error: "This title has no Radarr or Sonarr connection to stop tracking with." }, 400);
    if (item.type === "episode") {
      if (item.arrSeriesId == null) return c.json({ error: "This episode has no series in Sonarr." }, 400);
      if (store.seriesHasOpenWork(item.instanceId, item.arrSeriesId)) {
        return c.json({ error: "Finish or cancel the current work on this series first." }, 409);
      }
      const result = await deleteArrTrackedTitle({
        kind: "sonarr",
        url: inst.url,
        apiKey: inst.apiKey,
        seriesId: item.arrSeriesId,
      }, httpFetch);
      if (!result.ok) return c.json({ error: result.error }, 502);
      const episodes = store.listSeriesEpisodes(item.instanceId, item.arrSeriesId);
      for (const row of episodes) store.addHistory(row.id, "removed", 0, Date.now(), { title: displayTitle(row) });
      store.deleteSeries(item.instanceId, item.arrSeriesId);
      return c.json({ ok: true, episodeCount: 0, healthyCount: 0, suggestionCount: 0 });
    }
    if (store.activeJobForItem(item.id) || store.pendingReviewForItem(item.id)) {
      return c.json({ error: "Finish or cancel the current work on this title first." }, 409);
    }
    const result = await deleteArrTrackedTitle({
      kind: "radarr",
      url: inst.url,
      apiKey: inst.apiKey,
      movieId: item.arrId,
    }, httpFetch);
    if (!result.ok) return c.json({ error: result.error }, 502);
    store.addHistory(item.id, "removed", 0);
    store.deleteLibraryItem(item.id);
    return c.json({ ok: true, ...store.movieHealth() });
  };

  app.post("/api/library/items/:id/untrack", (c) => untrackTitle(c, c.req.param("id") ?? ""));

  app.post("/api/library/series/:instanceId/:seriesId/untrack", async (c) => {
    const seriesId = Number(c.req.param("seriesId"));
    if (!Number.isSafeInteger(seriesId) || seriesId < 0) return c.json({ error: "That series id is invalid." }, 400);
    const episodes = store.listSeriesEpisodes(c.req.param("instanceId"), seriesId);
    if (episodes.length === 0) return c.json({ error: "That series is not in the library." }, 404);
    return untrackTitle(c, episodes[0]!.id);
  });

  const extractLanguageClip = opts.extractLanguageClip ?? (async (args: string[]) => {
    await execFileAsync(opts.env.ffmpeg, args, { timeout: 120_000, env: toolLocaleEnv() });
  });
  const runLanguageLid = opts.runLanguageLid ?? (async (clipPath: string) => {
    if (!opts.env.whisperLid) throw new Error("Language identification is not installed.");
    const { stdout } = await execFileAsync(opts.env.whisperLid, [clipPath], {
      timeout: 120_000,
      maxBuffer: 64 * 1024,
      env: languageLidProcessEnv(toolLocaleEnv(), opts.env.configDir),
    });
    return stdout;
  });

  app.post("/api/library/items/:id/detect-language", async (c) => {
    const item = store.getItem(c.req.param("id"));
    if (!item) return c.json({ error: "That title is not in the library." }, 404);
    const report = store.getInspection(item.id);
    if (!report) return c.json({ error: "This file has not been inspected yet, or the path is unreadable." }, 400);
    const body = await c.req.json<{ trackIndex?: number; startSec?: number }>().catch(() => ({} as { trackIndex?: number; startSec?: number }));
    const trackIndex = body.trackIndex;
    if (typeof trackIndex !== "number" || !Number.isSafeInteger(trackIndex)) {
      return c.json({ error: "Pick an audio track to identify." }, 400);
    }
    const input = isIsoPath(item.path)
      ? isoRemuxInputs(item.path, report)[0] ?? ["-i", item.path]
      : ["-i", item.path];
    const result = await detectLanguageClip({
      report,
      trackIndex,
      startSec: typeof body.startSec === "number" ? body.startSec : undefined,
      input,
      whisperAvailable,
      extract: extractLanguageClip,
      runLid: runLanguageLid,
    });
    if (!result.ok) {
      if (result.status === 200) return c.json(result);
      const status = result.status === 501 ? 501 : 502;
      return c.json({ error: result.reason, ...result }, status);
    }
    return c.json(result);
  });

  app.post("/api/library/items/:id/apply-language", async (c) => {
    const item = store.getItem(c.req.param("id"));
    if (!item) return c.json({ error: "That title is not in the library." }, 404);
    const report = store.getInspection(item.id);
    if (!report) return c.json({ error: "This file has not been inspected yet, or the path is unreadable." }, 400);
    const body = await c.req.json<{ trackIndex?: number; language?: string; probability?: number }>().catch(
      () => ({} as { trackIndex?: number; language?: string; probability?: number }),
    );
    const trackIndex = body.trackIndex;
    if (typeof trackIndex !== "number" || !Number.isSafeInteger(trackIndex) || typeof body.language !== "string") {
      return c.json({ error: "Confirm the language for this soundtrack." }, 400);
    }
    if (typeof body.probability !== "number" || body.probability < LID_MIN_PROBABILITY) {
      return c.json({ error: "That sample was not confident enough to save." }, 400);
    }
    const next = applyLanguageToReport(report, trackIndex, body.language);
    if ("error" in next) return c.json({ error: next.error }, 400);
    store.saveInspection(item.id, next);
    recomputeSuggestion(item.id);
    const language = next.audio.find((track) => track.index === trackIndex)?.language ?? body.language;
    return c.json({
      ok: true,
      language,
      languageName: languageDisplayName(language),
      item: titleDetails(item.id),
    });
  });

  const extractSubtitleSample = opts.extractSubtitleSample ?? (async (args: string[]) => {
    await execFileAsync(opts.env.ffmpeg, args, { timeout: 120_000, env: toolLocaleEnv() });
    const dest = args.at(-1);
    if (!dest) throw new Error("ffmpeg could not extract subtitle text from this track.");
    return readFile(dest, "utf8");
  });
  const extractSubtitleSup = opts.extractSubtitleSup ?? (async (args: string[]) => {
    await execFileAsync(opts.env.ffmpeg, args, { timeout: 120_000, env: toolLocaleEnv() });
  });
  const runPgsOcr = opts.runPgsOcr ?? (async (supPath: string) => {
    if (!opts.env.pgsOcr) throw new Error("PGS language identification is not installed.");
    const { stdout } = await execFileAsync(opts.env.pgsOcr, [supPath], {
      timeout: 120_000,
      maxBuffer: 256 * 1024,
      env: toolLocaleEnv(),
    });
    return stdout;
  });
  markLanguageToolsReady();

  app.post("/api/library/items/:id/detect-subtitle-language", async (c) => {
    const item = store.getItem(c.req.param("id"));
    if (!item) return c.json({ error: "That title is not in the library." }, 404);
    const report = store.getInspection(item.id);
    if (!report) return c.json({ error: "This file has not been inspected yet, or the path is unreadable." }, 400);
    const body = await c.req.json<{ trackIndex?: number; startSec?: number }>().catch(() => ({} as { trackIndex?: number; startSec?: number }));
    const trackIndex = body.trackIndex;
    if (typeof trackIndex !== "number" || !Number.isSafeInteger(trackIndex)) {
      return c.json({ error: "Pick a subtitle track to identify." }, 400);
    }
    const input = isIsoPath(item.path)
      ? isoRemuxInputs(item.path, report)[0] ?? ["-i", item.path]
      : ["-i", item.path];
    const result = await detectSubtitleLanguageSample({
      report,
      trackIndex,
      startSec: typeof body.startSec === "number" ? body.startSec : undefined,
      input,
      extract: extractSubtitleSample,
      extractSup: extractSubtitleSup,
      ocrPgs: runPgsOcr,
      pgsOcrAvailable,
    });
    if (!result.ok) {
      if (result.status === 200) return c.json(result);
      const status = result.status === 400 ? 400 : result.status === 501 ? 501 : 502;
      return c.json({ error: result.reason, ...result }, status);
    }
    return c.json(result);
  });

  app.post("/api/library/items/:id/apply-subtitle-language", async (c) => {
    const item = store.getItem(c.req.param("id"));
    if (!item) return c.json({ error: "That title is not in the library." }, 404);
    const report = store.getInspection(item.id);
    if (!report) return c.json({ error: "This file has not been inspected yet, or the path is unreadable." }, 400);
    const body = await c.req.json<{ trackIndex?: number; language?: string; probability?: number }>().catch(
      () => ({} as { trackIndex?: number; language?: string; probability?: number }),
    );
    const trackIndex = body.trackIndex;
    if (typeof trackIndex !== "number" || !Number.isSafeInteger(trackIndex) || typeof body.language !== "string") {
      return c.json({ error: "Confirm the language for this subtitle track." }, 400);
    }
    if (typeof body.probability !== "number" || body.probability < LID_MIN_PROBABILITY) {
      return c.json({ error: "That sample was not confident enough to save." }, 400);
    }
    const next = applySubtitleLanguageToReport(report, trackIndex, body.language);
    if ("error" in next) return c.json({ error: next.error }, 400);
    store.saveInspection(item.id, next);
    recomputeSuggestion(item.id);
    const language = next.subtitles.find((track) => track.index === trackIndex)?.language ?? body.language;
    return c.json({
      ok: true,
      language,
      languageName: languageDisplayName(language),
      item: titleDetails(item.id),
    });
  });

  app.post("/api/library/series/:instanceId/:seriesId/optimize", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    const seriesId = Number(c.req.param("seriesId"));
    if (!Number.isSafeInteger(seriesId) || seriesId < 0) return c.json({ error: "That series id is invalid." }, 400);
    const ids = store.seriesSuggestionIds(c.req.param("instanceId"), seriesId);
    const body = await c.req.json<{ assignedNodeId?: string }>().catch(() => ({} as { assignedNodeId?: string }));
    const assignedNodeId = typeof body.assignedNodeId === "string" ? body.assignedNodeId : undefined;
    return c.json(jobs.enqueueSuggestions(ids, { assignedNodeId }));
  });

  app.get("/api/suggestions", (c) => {
    const { offset, limit } = pageRequest(c.req.query("offset"), c.req.query("limit"));
    const parsed = suggestionFiltersFromQuery((name) => c.req.query(name));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const sort = c.req.query("sort") === "savings" ? "savings" : "title";
    return c.json(store.suggestionPage(offset, limit, c.req.query("q") ?? "", parsed.filters, sort));
  });

  app.post("/api/suggestions/queue-filtered", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    const body: unknown = await c.req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "The filtered queue request is invalid." }, 400);
    const raw = body as Record<string, unknown>;
    const parsed = parseSuggestionFilters(raw.filters);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    if (raw.q !== undefined && typeof raw.q !== "string") return c.json({ error: "The suggestion search is invalid." }, 400);
    const sort = readSuggestionSort(raw.sort);
    if (!sort.ok) return c.json({ error: sort.error }, 400);
    const limit = readSuggestionLimit(raw.limit);
    if (!limit.ok) return c.json({ error: limit.error }, 400);
    const node = readAssignedNode(raw.assignedNodeId);
    if (!node.ok) return c.json({ error: node.error }, 400);
    return c.json(jobs.enqueueSuggestions(
      store.suggestionIds(typeof raw.q === "string" ? raw.q : "", parsed.filters, sort.sort),
      { assignedNodeId: node.assignedNodeId, limit: limit.limit },
    ));
  });

  app.post("/api/suggestions/queue-selected", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    const body: unknown = await c.req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "The selected queue request is invalid." }, 400);
    const raw = body as Record<string, unknown>;
    const ids = readSuggestionIds(raw.ids);
    if (!ids.ok) return c.json({ error: ids.error }, 400);
    const node = readAssignedNode(raw.assignedNodeId);
    if (!node.ok) return c.json({ error: node.error }, 400);
    return c.json(jobs.enqueueSuggestions(ids.ids, { assignedNodeId: node.assignedNodeId }));
  });

  app.post("/api/suggestions/:id/dismiss", (c) => {
    if (!store.getSuggestion(c.req.param("id"))) return c.json({ error: "That suggestion does not exist." }, 404);
    store.dismissSuggestion(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.get("/api/exclusions", (c) => c.json({ exclusions: store.listExclusions() }));

  app.post("/api/exclusions", async (c) => {
    const body: unknown = await c.req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "An exclusion kind and value are required." }, 400);
    const raw = body as Record<string, unknown>;
    if (raw.kind !== "path" && raw.kind !== "profile" && raw.kind !== "tag" && raw.kind !== "title") {
      return c.json({ error: "That exclusion kind is invalid." }, 400);
    }
    if (typeof raw.value !== "string" || !raw.value.trim()) return c.json({ error: "Enter a value to exclude." }, 400);
    const id = store.addExclusion(raw.kind, raw.value.trim());
    await recomputeAllSuggestions();
    return c.json({ ok: true, id, exclusions: store.listExclusions() });
  });

  app.delete("/api/exclusions/:id", async (c) => {
    if (!store.listExclusions().some((rule) => rule.id === c.req.param("id"))) {
      return c.json({ error: "That exclusion does not exist." }, 404);
    }
    store.deleteExclusion(c.req.param("id"));
    await recomputeAllSuggestions();
    return c.json({ ok: true, exclusions: store.listExclusions() });
  });

  app.post("/api/queue", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    const body = await c.req.json<{ suggestionId?: string; itemId?: string; runNow?: boolean; assignedNodeId?: string }>();
    const suggestion = body.suggestionId ? store.getSuggestion(body.suggestionId) : body.itemId ? store.openSuggestionForItem(body.itemId) : undefined;
    if (!suggestion || suggestion.dismissed) return c.json({ error: "There is no open suggestion to queue." }, 400);
    const result = jobs.enqueue(suggestion.itemId, suggestion, {
      runNow: Boolean(body.runNow),
      assignedNodeId: typeof body.assignedNodeId === "string" ? body.assignedNodeId : undefined,
    });
    if ("error" in result) return c.json({ error: result.error }, result.status as 400 | 404 | 409);
    return c.json({ ok: true, id: result.id });
  });

  app.get("/api/jobs", (c) => {
    const { offset, limit } = pageRequest(c.req.query("offset"), c.req.query("limit"));
    const view = c.req.query("view");
    if (view !== undefined && view !== "auto" && !isQueueFilter(view)) {
      return c.json({ error: "Choose active, queued, finished or failed jobs." }, 400);
    }
    return c.json(publicJobPage(offset, limit, view));
  });

  app.post("/api/jobs/:id/assign", async (c) => {
    const body = await readJson(c);
    const nodeId = body && typeof body === "object" && !Array.isArray(body) && typeof (body as Record<string, unknown>).nodeId === "string"
      ? (body as Record<string, unknown>).nodeId as string
      : "";
    if (!nodeId) return c.json({ error: "Pick an encode node." }, 400);
    const result = jobs.reassign(c.req.param("id"), nodeId);
    if ("error" in result) return c.json({ error: result.error }, result.status as 400 | 404 | 409);
    return c.json({ ok: true });
  });

  app.post("/api/jobs/:id/move-open", (c) => {
    const result = jobs.moveToOpenNode(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, result.status as 400 | 404 | 409);
    return c.json({ ok: true, nodeId: result.nodeId, nodeName: result.nodeName });
  });

  app.post("/api/jobs/move-open", (c) => {
    return c.json({ ok: true, ...jobs.moveWaitingToOpenNodes() });
  });

  app.post("/api/jobs/cancel-all", (c) => {
    const result = jobs.cancelAll();
    return c.json({ ok: true, cancelled: result.cancelled });
  });

  app.delete("/api/jobs/finished", (c) => {
    const result = jobs.clearFinished();
    return c.json({ ok: true, removed: result.removed });
  });

  app.delete("/api/jobs/:id", (c) => {
    const result = jobs.remove(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, result.status as 404 | 409);
    return c.json({ ok: true });
  });

  app.post("/api/jobs/:id/cancel", (c) => {
    const result = jobs.cancel(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, result.status as 400 | 404 | 409);
    return c.json({ ok: true });
  });

  app.post("/api/jobs/:id/run-now", (c) => {
    const job = store.getJob(c.req.param("id"));
    if (!job) return c.json({ error: "That job does not exist." }, 404);
    if (job.status !== "queued" && job.status !== "held" && job.status !== "paused") {
      return c.json({ error: "Only waiting jobs can run now." }, 409);
    }
    store.updateJob(job.id, { runNow: true, status: "queued", phase: "queued" });
    return c.json({ ok: true });
  });

  app.post("/api/jobs/reorder", async (c) => {
    const body = await c.req.json<{ ids?: string[] }>();
    (body.ids ?? []).forEach((id, index) => store.updateJob(id, { position: index + 1 }));
    return c.json({ ok: true });
  });

  app.post("/api/jobs/:id/pause", (c) => {
    const job = store.getJob(c.req.param("id"));
    if (!job || (job.status !== "queued" && job.status !== "held")) return c.json({ error: "Only waiting jobs can be paused." }, 409);
    store.updateJob(job.id, { status: "paused", phase: "paused" });
    return c.json({ ok: true });
  });

  app.post("/api/jobs/:id/resume", (c) => {
    const job = store.getJob(c.req.param("id"));
    if (!job || job.status !== "paused") return c.json({ error: "Only paused jobs can resume." }, 409);
    store.updateJob(job.id, { status: "queued", phase: "queued" });
    return c.json({ ok: true });
  });

  app.get("/api/jobs/:id/logs", (c) => {
    const log = store.jobLog(c.req.param("id"));
    if (log == null) return c.json({ error: "That job does not exist." }, 404);
    return c.json({ log });
  });

  app.get("/api/review", (c) => {
    const { offset, limit } = pageRequest(c.req.query("offset"), c.req.query("limit"));
    return c.json(store.reviewPage(offset, limit));
  });

  app.post("/api/review/:id/keep", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    const result = await jobs.keep(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, result.status as 400 | 404 | 409);
    return c.json({ ok: true, accepted: true, disposition: result.disposition }, 202);
  });

  app.post("/api/review/:id/cancel-keep", async (c) => {
    const result = await jobs.cancelKeep(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, result.status as 400 | 404 | 409);
    return c.json({ ok: true });
  });

  app.post("/api/review/keep-selected", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    const body = await c.req.json<{ ids?: string[] }>();
    let started = 0;
    let waiting = 0;
    let skipped = 0;
    for (const id of body.ids ?? []) {
      const result = await jobs.keep(id);
      if ("error" in result) skipped += 1;
      else if (result.disposition === "waiting") waiting += 1;
      else started += 1;
    }
    return c.json({ accepted: started + waiting, skipped, started, waiting }, 202);
  });

  app.post("/api/review/keep-all", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    const result = await jobs.keepPending();
    return c.json(result, 202);
  });

  app.post("/api/review/:id/discard", async (c) => {
    const result = await jobs.discard(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, result.status as 400 | 404 | 409);
    return c.json({ ok: true }, 202);
  });

  app.post("/api/review/:id/previews", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    const result = await previews.request(c.req.param("id"), await readJson(c));
    if ("error" in result) return c.json({ error: result.error }, result.status as 400 | 404 | 409);
    const node = result.task.nodeId ? store.getNode(result.task.nodeId) : undefined;
    const body = publicPreviewStatus(result.task, node?.name ?? null);
    return c.json(body, result.task.status === "ready" ? 200 : 202);
  });

  app.get("/api/review/:id/previews/:taskId", (c) => {
    const review = store.getReview(c.req.param("id"));
    if (!review) return c.json({ error: "That review item is gone." }, 404);
    const task = previews.status(c.req.param("taskId"));
    if (!task || task.reviewId !== review.id) return c.json({ error: "That preview task does not exist." }, 404);
    return c.json(publicPreviewStatus(task, task.nodeName));
  });

  app.delete("/api/review/:id/previews/:previewId", (c) => {
    const review = store.getReview(c.req.param("id"));
    if (!review) return c.json({ error: "That review item is gone." }, 404);
    const task = store.getPreviewTask(c.req.param("previewId"));
    if (!task || task.reviewId !== review.id) return c.json({ error: "That preview task does not exist." }, 404);
    const result = task.status === "ready" ? previews.evict(task.id) : previews.cancel(task.id);
    if ("error" in result) return c.json({ error: result.error }, result.status as 404 | 409);
    return c.json({ ok: true });
  });

  app.post("/api/review/:id/previews/:taskId/cancel", (c) => {
    const review = store.getReview(c.req.param("id"));
    if (!review) return c.json({ error: "That review item is gone." }, 404);
    const task = store.getPreviewTask(c.req.param("taskId"));
    if (!task || task.reviewId !== review.id) return c.json({ error: "That preview task does not exist." }, 404);
    const result = previews.cancel(task.id);
    if ("error" in result) return c.json({ error: result.error }, result.status as 404 | 409);
    return c.json({ ok: true });
  });

  const servePreviewClip = async (c: Context) => {
    const user = await currentUser(c);
    if (!user) return c.json({ error: "Sign in to continue." }, 401);
    const handle = previews.openClip(c.req.param("id") ?? "", c.req.param("previewId") ?? "", c.req.param("side") ?? "");
    if ("error" in handle) return c.json({ error: handle.error }, handle.status as 404 | 409 | 429);
    const range = parseByteRange(c.req.header("range"), handle.size);
    if (!range.ok) {
      handle.release();
      return c.body(null, 416, {
        "Content-Range": `bytes */${handle.size}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store",
      });
    }
    const length = range.end - range.start + 1;
    const headers: Record<string, string> = {
      "Content-Type": "video/mp4",
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store",
      "Content-Length": String(length),
    };
    const partial = Boolean(c.req.header("range"));
    if (partial) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${handle.size}`;
    if (c.req.method === "HEAD") {
      handle.release();
      return c.body(null, partial ? 206 : 200, headers);
    }
    const file = createReadStream(handle.path, { start: range.start, end: range.end });
    const release = () => handle.release();
    file.on("close", release);
    file.on("error", release);
    c.req.raw.signal?.addEventListener("abort", () => {
      file.destroy();
      release();
    });
    return new Response(Readable.toWeb(file) as ReadableStream, { status: partial ? 206 : 200, headers });
  };

  app.get("/api/review/:id/previews/:previewId/clips/:side", (c) => servePreviewClip(c));
  app.on("HEAD", "/api/review/:id/previews/:previewId/clips/:side", (c) => servePreviewClip(c));

  app.post("/api/review/:id/requeue", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    const result = await jobs.requeueFlagged(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, result.status as 400 | 404 | 409);
    return c.json({ ok: true, id: result.id });
  });

  app.post("/api/review/:id/encode-again", async (c) => {
    const blocked = gateOptimize();
    if (blocked) return c.json({ error: blocked }, 403);
    const result = await jobs.encodeAgain(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, result.status as 400 | 404 | 409);
    return c.json({ ok: true, id: result.id });
  });

  app.get("/api/history", (c) => {
    const { offset, limit } = pageRequest(c.req.query("offset"), c.req.query("limit"));
    const outcome = activityOutcomes.find((name) => name === c.req.query("outcome"));
    const from = Number(c.req.query("from"));
    const until = Number(c.req.query("until"));
    const dated = c.req.query("from") != null || c.req.query("until") != null;
    if (dated && (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from < 0 || until <= from)) {
      return c.json({ error: "Choose a valid date range." }, 400);
    }
    return c.json(store.historyPage(offset, limit, {
      outcome, query: c.req.query("q")?.trim(), range: dated ? { from, until } : undefined,
    }));
  });

  app.get("/api/work", (c) => {
    const work = store.workSummary();
    return c.json({
      queued: work.queued,
      queueActive: work.queueActive,
      review: work.review,
      suggestions: work.suggestions,
      movieSuggestions: work.movieSuggestions,
      seriesSuggestions: work.seriesSuggestions,
      errors: work.errors,
      runningTitle: work.running?.displayTitle ?? null,
      nodes: publicWorkNodes(),
    });
  });

  app.get("/api/home", (c) => {
    const sav = store.savings();
    const work = store.workSummary();
    const activity = store.activityWindow(opts.clock?.() ?? Date.now());
    return c.json({
      filesOptimized: sav.filesOptimized,
      spaceSavedBytes: sav.spaceSavedBytes,
      suggestions: work.suggestions,
      queued: work.queued,
      queueActive: work.queueActive,
      review: work.review,
      errors: work.errors,
      recent: store.historyPage(0, 8, { summary: true }).items,
      status: homeStatus(work),
      nodes: publicWorkNodes(),
      savingsByWeek: activity.savingsByWeek,
      activityByDay: activity.activityByDay,
      outcomes: activity.outcomes,
    });
  });

  app.get("/api/search", (c) => {
    const q = c.req.query("q") ?? "";
    const hits = store.searchTitles(q, 20).map((hit) => ({
      ...hit,
      href: `${hit.type === "movie" ? "/movies" : "/series/episodes"}/${encodeURIComponent(hit.itemId)}`,
    }));
    return c.json({ items: hits });
  });

  app.post("/api/settings/widget-key", (c) => {
    const raw = randomBytes(24).toString("hex");
    store.setWidgetKeyHash(createHash("sha256").update(raw).digest("hex"));
    return c.json({ key: raw });
  });

  app.post("/api/settings/mcp-token", (c) => {
    const raw = randomBytes(24).toString("hex");
    store.setMcpTokenHash(createHash("sha256").update(raw).digest("hex"));
    return c.json({ token: raw });
  });

  app.post("/api/settings/webhook-token", (c) => {
    const raw = randomBytes(24).toString("hex");
    store.setWebhookTokenHash(createHash("sha256").update(raw).digest("hex"));
    return c.json({ token: raw, url: "/api/hooks/arr" });
  });

  app.post("/api/settings/cluster-token", (c) => {
    const raw = randomBytes(24).toString("hex");
    store.setClusterTokenHash(createHash("sha256").update(raw).digest("hex"));
    return c.json({ token: raw });
  });

  app.post("/api/hooks/arr", async (c) => {
    const presented = presentedWebhookToken({
      apiKey: c.req.header("x-api-key") ?? undefined,
      authorization: c.req.header("authorization") ?? undefined,
      queryKey: c.req.query("apikey") ?? undefined,
    });
    if (!webhookTokenMatches(presented, store.webhookTokenHash())) {
      return c.json({ error: "The webhook token is wrong." }, 401);
    }
    let payload: unknown = {};
    try {
      payload = await c.req.json();
    } catch {
      payload = {};
    }
    const event = parseArrWebhook(payload);
    if (event.syncsLibrary) {
      void sync.notifyFromWebhook(payload).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "unknown error";
        console.error(`The Arr webhook could not refresh the library because ${message}`);
      });
    }
    return c.json({ ok: true });
  });

  const widget = async (c: Context) => {
    const settings = store.getSettings();
    const ip = requestAddress(clientAddress(c), c.req.header("x-forwarded-for"), opts.env.trustProxy);
    const presented = c.req.header("x-api-key") ?? c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
    const envKey = opts.env.widgetKeyEnv;
    const hash = store.widgetKeyHash();
    const keyOk =
      (envKey && presented === envKey) ||
      (hash && presented && createHash("sha256").update(presented).digest("hex") === hash);
    if (!keyOk && !(settings.localAuthBypass && isLocalAddress(ip))) {
      return c.json({ error: "A widget key is required." }, 401);
    }
    const work = store.workSummary();
    return c.json({
      status: homeStatus(work),
      queued: work.queued,
      review: work.review,
      suggestions: work.suggestions,
      failed: work.failed,
      runningTitle: work.running?.displayTitle ?? null,
      runningPhase: work.running?.phase ?? null,
      runningProgress: work.running?.progress ?? null,
    });
  };

  app.get("/api/widget", widget);
  app.get("/api/homepage", widget);

  app.get("/api/library/:id/poster", async (c) => {
    const user = await currentUser(c);
    if (!user) return c.json({ error: "Sign in to continue." }, 401);
    const id = c.req.param("id");
    const item = store.getItem(id);
    if (!item?.posterRemoteUrl) return c.body(null, 404);
    const inst = store.getInstance(item.instanceId);
    if (!inst?.secret) return c.body(null, 404);
    let posterUrl: URL;
    let arrOrigin: string;
    try {
      posterUrl = new URL(item.posterRemoteUrl, `${trimUrl(inst.url)}/`);
      arrOrigin = new URL(inst.url).origin;
    } catch {
      return c.body(null, 404);
    }
    const cacheKey = `${inst.id}|${posterUrl.toString()}`;
    const respond = (poster: CachedPoster) => {
      if (c.req.header("if-none-match") === poster.etag) {
        return new Response(null, { status: 304, headers: { ETag: poster.etag, "Cache-Control": "private, max-age=604800" } });
      }
      return new Response(new Uint8Array(poster.bytes), {
        headers: {
          "Content-Type": poster.contentType,
          ETag: poster.etag,
          "Cache-Control": "private, max-age=604800",
        },
      });
    };
    const memHit = posterCache.get(cacheKey);
    if (memHit) return respond(memHit);
    const stored = store.getPosterBytes(id);
    if (stored?.bytes && stored.bytes.length > 0) {
      const poster: CachedPoster = {
        bytes: stored.bytes,
        contentType: sniffImageType(stored.bytes),
        etag: `"${createHash("sha256").update(stored.bytes).digest("hex").slice(0, 16)}"`,
      };
      cachePoster(cacheKey, poster);
      return respond(poster);
    }
    let pending = posterInFlight.get(cacheKey);
    if (!pending) {
      const headers = posterUrl.origin === arrOrigin ? { "X-Api-Key": decryptSecret(secret, inst.secret) } : undefined;
      pending = (async () => {
        try {
          const res = await httpFetch(posterUrl, { headers });
          if (!res.ok) return null;
          const bytes = Buffer.from(await res.arrayBuffer());
          const contentType = res.headers.get("content-type") ?? sniffImageType(bytes);
          const etag = `"${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}"`;
          const poster = { bytes, contentType, etag };
          if (bytes.length > 0 && bytes.length <= 2 * 1024 * 1024) {
            cachePoster(cacheKey, poster);
            try {
              store.savePosterBytes(id, bytes);
            } catch {
              // Poster persistence is best-effort; memory cache still serves it.
            }
          }
          return poster;
        } catch {
          return null;
        } finally {
          posterInFlight.delete(cacheKey);
        }
      })();
      posterInFlight.set(cacheKey, pending);
    }
    const fetched = await pending;
    if (!fetched) return c.body(null, 404);
    return respond(fetched);
  });

  if (opts.env.webRoot && existsSync(opts.env.webRoot)) {
    app.use("/assets/*", async (c, next) => {
      await next();
      if (c.res.ok) c.header("Cache-Control", "public, max-age=31536000, immutable");
    });
    app.use("/*", serveStatic({ root: opts.env.webRoot }));
    app.get("*", serveStatic({ path: join(opts.env.webRoot, "index.html") }));
  }

  function publicInstances() {
    return store.listInstances().map((i) => {
      const full = store.getInstance(i.id)!;
      const base = { id: full.id, kind: full.kind, name: full.name, url: full.url, enabled: full.enabled };
      if (full.kind === "radarr" || full.kind === "sonarr") return { ...base, hasApiKey: Boolean(full.secret) };
      return { ...base, hasToken: Boolean(full.secret) };
    });
  }

  if (!isWorker) {
    resumeImportQueueWaits();
    sync.start();
    void inspections.inspectPending();
  }
  function resolvedDefaultEncodeNodeId(thisNodeId: string): string {
    const stored = store.getSettings().defaultEncodeNodeId;
    if (isAnyOpenNode(stored)) return ANY_OPEN_NODE_ID;
    if (stored && (store.getNode(stored) || stored === thisNodeId)) return stored;
    return thisNodeId;
  }

  function publicNode(node: ClusterNode, thisNodeId: string, activity?: ReturnType<Store["nodeActivity"]>[number]) {
    const now = opts.clock?.() ?? Date.now();
    const load = activity ?? store.nodeActivity().find((row) => row.id === node.id);
    const playback = publicPlaybackHold(playbackPolicy.nodeAdmission(node.id, store.getPlaybackSettings()));
    return {
      ...node,
      thisNode: node.id === thisNodeId,
      hardwareLabel: nodeHardwareLabel(node.hardware),
      roleLabel: nodeRoleLabel(node.role, node.id === thisNodeId),
      online: nodeIsOnline(node.lastSeen, now),
      runningCount: load?.running ?? 0,
      waitingCount: load?.waiting ?? 0,
      runningTitles: load?.jobs.map((job) => job.title) ?? [],
      playbackHold: playback,
    };
  }

  function publicWorkNodes() {
    const now = clusterNow();
    return store.nodeActivity().map((node) => ({
      id: node.id,
      name: node.name,
      online: nodeIsOnline(node.lastSeen, now),
      enabled: node.enabled,
      running: node.running,
      concurrency: node.concurrency,
      waiting: node.waiting,
      jobs: node.jobs,
    }));
  }

  function nodesPayload(thisNodeId: string) {
    const activity = store.nodeActivity();
    const byId = new Map(activity.map((row) => [row.id, row]));
    const nodes = store.listNodes().map((node) => publicNode(node, thisNodeId, byId.get(node.id)));
    return {
      thisNodeId,
      defaultEncodeNodeId: resolvedDefaultEncodeNodeId(thisNodeId),
      av1Available: clusterAv1(),
      nodes,
    };
  }

  async function refreshLocalNode(): Promise<ClusterNode> {
    const id = store.localNodeId();
    const running = store.listJobs(["running"]).find((job) => job.nodeId === id);
    const nodeHardware = await hardware();
    const preview = await resolvePreviewCapability();
    const existing = store.getNode(id);
    const node: ClusterNode = {
      id,
      name: opts.env.nodeName || localHostname(),
      role: opts.env.role,
      lastSeen: clusterNow(),
      hardware: nodeHardware,
      concurrency: Math.max(1, store.getSettings().concurrency),
      enabled: existing?.enabled ?? true,
      version,
      ffmpegVersion: opts.ffmpegVersion ?? "",
      currentJobId: running?.id ?? null,
      preview,
    };
    store.upsertNode(node);
    return node;
  }

  let nodePresenceStopped = false;

  function notePresenceFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : "unknown error";
    console.error(`The master skipped a node heartbeat because ${message}`);
  }

  async function publishLocalNode(): Promise<ClusterNode> {
    const node = await refreshLocalNode();
    if (!nodePresenceStopped) refreshIfAvailabilityChanged();
    return node;
  }

  let nodePresenceTimer: ReturnType<typeof setInterval> | undefined;
  function stopNodePresence(): void {
    nodePresenceStopped = true;
    if (nodePresenceTimer) clearInterval(nodePresenceTimer);
    nodePresenceTimer = undefined;
  }

  if (isWorker) workerLoop.start();
  else {
    const heartbeatMs = opts.nodeHeartbeatMs ?? HEARTBEAT_MS;
    void publishLocalNode().catch(notePresenceFailure);
    if (heartbeatMs > 0) {
      nodePresenceTimer = setInterval(() => {
        void publishLocalNode().catch(notePresenceFailure);
      }, heartbeatMs);
      nodePresenceTimer.unref?.();
    }
  }

  function publicJobPage(offset: number, limit: number, view?: QueueRequest) {
    const page = store.jobPage(offset, limit, view);
    const defaultMode = store.getSettings().writeMode;
    const av1Nodes = new Set(store.listNodes()
      .filter((node) => clusterHasAv1([node], clusterNow()))
      .map((node) => node.id));
    const activity = new Map(store.nodeActivity().map((row) => [row.id, row]));
    const connections = store.getPlaybackSettings();
    const onlineNodes = [...activity.values()].filter((node) => node.enabled && nodeIsOnline(node.lastSeen, clusterNow()));
    const decisions = new Map<string | null, PlaybackDecision>();
    function playbackDecision(id: string | null): PlaybackDecision {
      const existing = decisions.get(id);
      if (existing) return existing;
      const decision = jobPlaybackDecision(id, connections, onlineNodes);
      decisions.set(id, decision);
      return decision;
    }
    const items = page.items.map((job) => {
      const assigned = job.assignedNodeId ? activity.get(job.assignedNodeId) : undefined;
      const runningOn = job.nodeId ? activity.get(job.nodeId) : undefined;
      const node = runningOn ?? assigned;
      const now = opts.clock?.() ?? Date.now();
      const online = assigned ? assigned.enabled && nodeIsOnline(assigned.lastSeen, now) : true;
      const busy = Boolean(assigned && assigned.running >= assigned.concurrency);
      const waiting = (job.status === "queued" || job.status === "held") && Boolean(assigned) && (!online || busy);
      const pending = job.status === "queued" || job.status === "held" || job.status === "paused";
      const missing = pending && Boolean(job.assignedNodeId) && !assigned;
      const needsAv1 = pending && isExecutablePlan(job.plan) && job.plan.video.kind !== "copy" && job.plan.video.codec === "av1";
      const waitingForAv1 = needsAv1 && online && (assigned ? !av1Nodes.has(assigned.id) : av1Nodes.size === 0);
      const playbackHold = pending && !missing
        ? publicPlaybackHold(playbackDecision(job.assignedNodeId ?? null))
        : null;
      const playbackReason = playbackHold?.reason === "playing" ? "playback" as const
        : playbackHold ? "playback-status" as const
        : null;
      return {
        ...job,
        pendingWriteMode: pending ? (isExecutablePlan(job.plan) ? effectiveWriteMode(job.plan, defaultMode) : defaultMode) : undefined,
        assignedNodeName: node?.name ?? null,
        waitingForNode: missing || waiting || waitingForAv1,
        waitingReason: missing ? "missing" as const : waitingForAv1 ? "av1" as const : playbackReason ?? (waiting ? (online ? "busy" as const : "offline" as const) : null),
        playbackHold,
      };
    });
    return { ...page, items };
  }

  function jobPlaybackDecision(
    assignedNodeId: string | null,
    connections: ReturnType<Store["getPlaybackSettings"]>,
    online: Array<{ id: string }>,
  ): PlaybackDecision {
    if (assignedNodeId) return playbackPolicy.nodeAdmission(assignedNodeId, connections);
    const blocked = new Set(playbackPolicy.blockedNodeIds(connections));
    if (online.length === 0) return playbackPolicy.nodeAdmission(store.localNodeId(), connections);
    if (online.some((node) => !blocked.has(node.id))) return { allowed: true, reason: null, connectionIds: [], connectionNames: [], observedAt: null };
    return playbackPolicy.nodeAdmission(online[0]!.id, connections);
  }

  function publicPlaybackHold(decision: PlaybackDecision) {
    if (decision.allowed) return null;
    return {
      reason: decision.reason,
      sentence: playbackHoldSentence(decision),
      detail: playbackHoldDetail(decision),
      observedAt: decision.observedAt,
      connectionIds: decision.connectionIds,
      connectionNames: decision.connectionNames,
    };
  }

  function homeStatus(work: ReturnType<Store["workSummary"]>): string {
    if (work.running) {
      const node = work.running.assignedNodeId ? store.getNode(work.running.assignedNodeId) : undefined;
      if (node && store.listNodes().length > 1) return `Encoding ${work.running.displayTitle} on ${node.name}`;
      return `Working · ${work.running.displayTitle}`;
    }
    if (work.queued) {
      const nodes = new Map(store.listNodes().map((node) => [node.id, node]));
      for (const job of store.listJobs(["queued", "held"])) {
        const node = job.assignedNodeId ? nodes.get(job.assignedNodeId) : undefined;
        if (node && !nodeIsOnline(node.lastSeen, clusterNow())) return `Waiting for ${node.name}`;
      }
      return `${work.queued} waiting`;
    }
    return "Idle";
  }

  function clusterAdmission(c: Context) {
    if (opts.env.role !== "master") return c.json({ error: CLUSTER_NOT_MASTER }, 404);
    const presented = presentedWebhookToken({
      apiKey: c.req.header("x-api-key") ?? undefined,
      authorization: c.req.header("authorization") ?? undefined,
    });
    const envKey = opts.env.clusterTokenEnv;
    const accepted = webhookTokenMatches(presented, store.clusterTokenHash()) || Boolean(envKey && presented === envKey);
    if (!accepted) return c.json({ error: CLUSTER_WRONG_TOKEN }, 401);
    return null;
  }

  function readAlertBody(body: unknown): { ok: true; update: AlertUpdate | null } | { ok: false; error: string } {
    if (body === null || typeof body !== "object" || Array.isArray(body) || !("alerts" in body)) {
      return { ok: true, update: null };
    }
    const parsed = readAlertUpdate(store.loadAlertState().prefs, body.alerts);
    return parsed.ok ? { ok: true, update: parsed.update } : parsed;
  }

  function applyAlertUpdate(update: AlertUpdate): void {
    alerts.replacePrefs(update.prefs);
    if (update.webhookUrl !== undefined) {
      store.setAlertWebhookCipher("url", update.webhookUrl ? encryptSecret(secret, update.webhookUrl) : null);
    }
    if (update.webhookToken !== undefined) {
      store.setAlertWebhookCipher("token", update.webhookToken ? encryptSecret(secret, update.webhookToken) : null);
    }
    if (update.smtpPassword !== undefined) {
      store.setAlertWebhookCipher("smtp", update.smtpPassword ? encryptSecret(secret, update.smtpPassword) : null);
    }
    if (update.discordUrl !== undefined) {
      store.setAlertWebhookCipher("discord", update.discordUrl ? encryptSecret(secret, update.discordUrl) : null);
    }
  }

  return { app, store, jobs, previews, sync, inspectPending: inspections.inspectPending, stopImportQueues, stopNodePresence, secret, workerLoop, playbackMonitor, playbackPolicy, alerts };
}

async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

function localHostname(): string {
  try {
    return hostname().trim() || "polisharr";
  } catch {
    return "polisharr";
  }
}

function dirnameOf(path: string): string {
  return path.replace(/\/[^/]+$/, "") || "/";
}

function stereoUnavailable(report: InspectionReport): string {
  return report.audio.some((t) => !t.commentary && t.channels === 2)
    ? "This file already has a stereo track."
    : "No main surround soundtrack is available for stereo.";
}

function suggestionSettingsChanged(current: Settings, next: Settings): boolean {
  return (
    current.preferredLanguage !== next.preferredLanguage ||
    JSON.stringify(current.additionalLanguages ?? []) !== JSON.stringify(next.additionalLanguages ?? []) ||
    current.movieVideoTarget !== next.movieVideoTarget ||
    current.tvVideoTarget !== next.tvVideoTarget ||
    JSON.stringify(current.sizeCaps) !== JSON.stringify(next.sizeCaps) ||
    JSON.stringify(current.suggestionDefaults) !== JSON.stringify(next.suggestionDefaults)
  );
}

function playbackQuery(c: Context): Record<string, string | undefined> {
  return {
    days: c.req.query("days"),
    offset: c.req.query("offset"),
    limit: c.req.query("limit"),
    connectionId: c.req.query("connectionId"),
    deviceId: c.req.query("deviceId"),
    client: c.req.query("client"),
    reasonFamily: c.req.query("reasonFamily"),
    title: c.req.query("title"),
    itemId: c.req.query("itemId"),
    unmatched: c.req.query("unmatched"),
  };
}

function readSuggestionSort(raw: unknown): { ok: true; sort: "title" | "savings" } | { ok: false; error: string } {
  if (raw === undefined || raw === "title") return { ok: true, sort: "title" };
  if (raw === "savings") return { ok: true, sort: "savings" };
  return { ok: false, error: "That suggestion sort is invalid." };
}

function readSuggestionLimit(raw: unknown): { ok: true; limit?: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
    return { ok: false, error: "That suggestion limit is invalid." };
  }
  return { ok: true, limit: raw };
}

function readSuggestionIds(raw: unknown): { ok: true; ids: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((id) => typeof id !== "string" || id.length === 0)) {
    return { ok: false, error: "Choose at least one suggestion." };
  }
  return { ok: true, ids: raw };
}

function readAssignedNode(raw: unknown): { ok: true; assignedNodeId?: string } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "string") return { ok: false, error: "That encode node is invalid." };
  return { ok: true, assignedNodeId: raw };
}

function pageRequest(rawOffset: string | undefined, rawLimit: string | undefined): { offset: number; limit: number } {
  const parsedOffset = Number(rawOffset ?? 0);
  const parsedLimit = Number(rawLimit ?? 50);
  return {
    offset: Number.isSafeInteger(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0,
    limit: Number.isSafeInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 100) : 50,
  };
}

function suggestionFiltersFromQuery(query: (name: string) => string | undefined) {
  const booleanValue = (name: string): boolean | undefined | "invalid" => {
    const value = query(name);
    if (value === undefined || value === "") return undefined;
    if (value === "true") return true;
    if (value === "false") return false;
    return "invalid";
  };
  const raw: Record<string, unknown> = {
    type: query("type"),
    resolution: query("resolution"),
    hdr: query("hdr"),
    codec: query("codec"),
  };
  for (const name of ["overCap", "extraTracks", "exempt", "hardwareWarning"] as const) {
    const value = booleanValue(name);
    if (value === "invalid") return { ok: false as const, error: `The ${name} suggestion filter is invalid.` };
    if (value !== undefined) raw[name] = value;
  }
  return parseSuggestionFilters(raw);
}

function sniffImageType(bytes: Buffer): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (bytes.length >= 6 && bytes.subarray(0, 3).toString("ascii") === "GIF") return "image/gif";
  return "image/jpeg";
}
