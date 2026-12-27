import { readStageTimes, type StageTimes } from "./stage-timing.ts";
import type { QueueCounts, QueueRequest, QueueSummary } from "../queue-view.ts";
import { extname } from "node:path";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { isArrSearchOnly } from "./arr-search.ts";
import { defaultAlertState, parseAlertState, type AlertState } from "./alerts.ts";
import type {
  ActivityDay,
  ActivityOutcome,
  ActivityOutcomes,
  ActivityWeek,
  ExclusionKind,
  ExecutablePlan,
  FileError,
  HistoryRow,
  InspectionReport,
  Job,
  JobPhase,
  JobStatus,
  LibraryItem,
  PlaybackConnectionSettings,
  PlaybackDismissal,
  PlaybackFileRevision,
  PlaybackMatchOutcome,
  PlaybackOccurrence,
  PreviewAdmissionKind,
  PreviewArtifact,
  PreviewRequest,
  PreviewTask,
  PreviewTaskStatus,
  PreviewWaitReason,
  RecoveredSizes,
  ReplacementOrigin,
  ReviewItem,
  ReviewStatus,
  SeriesSort,
  Settings,
  Suggestion,
  SuggestionListing,
  VideoTarget,
} from "./types.ts";
import { activityOutcomes, PLAYBACK_HISTORY_DAYS, PLAYBACK_HISTORY_MAX } from "./types.ts";
import { suggestionWorkKey } from "./suggest.ts";
import { isTrustedRevision, parseFileRevision, readVerifiedFileRevision } from "./file-revision.ts";
import { parseAudioMix, parseVideoTarget, type AudioMix } from "./types.ts";
import { normalizeInspection } from "./inspect.ts";
import { displayTitle, displayTitleForFile, foldSearchText, titleSearchKey, titleSearchText, tokenize } from "./titles.ts";
import { parseStoredSettings } from "./settings.ts";
import type { SuggestionFilters } from "./suggestion-filters.ts";
import { suggestionTrackComparison } from "./tracks.ts";
import {
  encodeNeedFromPlan,
  nodeCanEncode,
  nodeIsOnline,
  parseHardwareInfo,
  parseNodeRole,
  parsePreviewCapability,
  parsePreviewRequest,
  poolSpreadLimit,
  PREVIEW_LEASE_SAFETY_MARGIN_MS,
  type ClusterNode,
  type EncodeNeed,
} from "./cluster.ts";

export type Page<T> = {
  items: T[];
  nextOffset: number | null;
  total: number;
  pendingCount?: number;
  waitingCount?: number;
  keepingCount?: number;
  finishedCount?: number;
};

export type LibrarySnapshot = {
  item: LibraryItem;
  report: InspectionReport | null;
  suggestion: Suggestion | null;
  error: string | null;
};

export type FileTitle = Pick<LibraryItem, "id" | "type" | "title" | "showTitle" | "season" | "episode" | "episodeTitle">;

type JobPlan = Suggestion | ExecutablePlan;

export type SeriesSummaryRecord = {
  instanceId: string;
  instanceName: string;
  arrSeriesId: number;
  showTitle: string;
  posterItemId: string | null;
  episodeCount: number;
  healthyCount: number;
  suggestionCount: number;
  videoTarget: VideoTarget | null;
  audioMix: AudioMix | null;
  instanceUrl: string;
  tvdbId: number | null;
  titleSlug: string | null;
};

export type StoredInstance = {
  id: string;
  kind: "radarr" | "sonarr" | "plex" | "jellyfin";
  name: string;
  url: string;
  secret: string | null;
  enabled: boolean;
};

export class Store {
  readonly db: Database.Database;
  private settingsCache: Settings | null = null;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("cache_size = -32000");
    this.db.pragma("temp_store = MEMORY");
    this.db.pragma("mmap_size = 134217728");
    this.db.pragma("busy_timeout = 5000");
    this.db.function("search_fold", { deterministic: true }, (text) => text == null ? null : foldSearchText(String(text)));
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS instances (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT,
        enabled INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS library_items (
        id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL,
        arr_id INTEGER NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        show_title TEXT,
        season INTEGER,
        episode INTEGER,
        episode_title TEXT,
        path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        quality TEXT NOT NULL DEFAULT '',
        resolution TEXT NOT NULL DEFAULT '',
        profile TEXT NOT NULL DEFAULT '',
        tags TEXT NOT NULL DEFAULT '[]',
        poster_remote TEXT,
        poster_bytes BLOB,
        size_exempt INTEGER NOT NULL DEFAULT 0,
        first_seen_at INTEGER NOT NULL DEFAULT 0,
        file_changed_at INTEGER NOT NULL DEFAULT 0,
        kept_size_bytes INTEGER NOT NULL DEFAULT 0,
        UNIQUE(instance_id, type, arr_id)
      );
      CREATE TABLE IF NOT EXISTS inspections (
        item_id TEXT PRIMARY KEY,
        source_sig TEXT NOT NULL,
        report TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS suggestions (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        dismissed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        suggestion_id TEXT,
        status TEXT NOT NULL,
        phase TEXT NOT NULL,
        progress REAL NOT NULL DEFAULT 0,
        error TEXT,
        warning TEXT,
        run_now INTEGER NOT NULL DEFAULT 0,
        position INTEGER NOT NULL,
        plan TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reviews (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        status TEXT NOT NULL,
        flagged INTEGER NOT NULL DEFAULT 0,
        flag_reason TEXT,
        source_path TEXT NOT NULL,
        sidecar_path TEXT NOT NULL,
        compare TEXT NOT NULL,
        error TEXT
      );
      CREATE TABLE IF NOT EXISTS file_errors (
        path TEXT PRIMARY KEY,
        item_id TEXT,
        reason TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS history (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        bytes_saved INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS exclusions (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS library_roots (
        instance_id TEXT NOT NULL,
        path TEXT NOT NULL,
        PRIMARY KEY (instance_id, path)
      );
      CREATE TABLE IF NOT EXISTS inspect_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        walking INTEGER NOT NULL DEFAULT 0,
        pending INTEGER NOT NULL DEFAULT 0,
        inspected INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0
      );
      INSERT OR IGNORE INTO inspect_state (id, walking, pending, inspected, failed) VALUES (1, 0, 0, 0, 0);
      CREATE TABLE IF NOT EXISTS episode_verifications (
        instance_id TEXT NOT NULL,
        arr_series_id INTEGER NOT NULL,
        revision TEXT NOT NULL,
        report TEXT NOT NULL,
        PRIMARY KEY (instance_id, arr_series_id)
      );
      CREATE TABLE IF NOT EXISTS series_preferences (
        instance_id TEXT NOT NULL,
        arr_series_id INTEGER NOT NULL,
        video_target TEXT,
        audio_mix TEXT,
        PRIMARY KEY (instance_id, arr_series_id)
      );
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        last_seen INTEGER NOT NULL,
        hardware TEXT NOT NULL,
        concurrency INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        version TEXT NOT NULL DEFAULT '',
        current_job_id TEXT
      );
      CREATE TABLE IF NOT EXISTS playback_settings (
        connection_id TEXT PRIMARY KEY,
        observe INTEGER NOT NULL DEFAULT 0,
        retain_history INTEGER NOT NULL DEFAULT 1,
        protect_nodes INTEGER NOT NULL DEFAULT 0,
        protected_node_ids TEXT NOT NULL DEFAULT '[]',
        protect_replacement INTEGER NOT NULL DEFAULT 0,
        covered_arr_ids TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS playback_occurrences (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_label TEXT NOT NULL,
        session_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        media_source_id TEXT NOT NULL,
        item_name TEXT NOT NULL,
        play_method TEXT,
        media_type TEXT,
        is_paused INTEGER,
        reasons TEXT NOT NULL,
        raw_reasons TEXT NOT NULL,
        reason_family TEXT,
        audio_stream_index INTEGER,
        subtitle_stream_index INTEGER,
        match_outcome TEXT NOT NULL,
        library_item_ids TEXT NOT NULL,
        path TEXT,
        revision TEXT,
        started_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        ended_at INTEGER,
        gap INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS playback_occurrences_seen ON playback_occurrences (last_seen_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS playback_occurrences_connection ON playback_occurrences (connection_id, last_seen_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS playback_occurrences_open
        ON playback_occurrences (connection_id, session_id, item_id, media_source_id)
        WHERE ended_at IS NULL;
      CREATE TABLE IF NOT EXISTS playback_dismissals (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        reason_family TEXT,
        revision TEXT,
        match_outcome TEXT NOT NULL,
        library_item_ids TEXT NOT NULL,
        path TEXT,
        jellyfin_item_id TEXT NOT NULL,
        dismissed_at INTEGER NOT NULL
      );
    `);
    this.ensureColumn("suggestions", "dismissal_key", "TEXT");
    this.ensureColumn("suggestions", "estimated_savings_bytes", "INTEGER");
    this.db.exec(`
      UPDATE suggestions
      SET estimated_savings_bytes = CAST(json_extract(payload, '$.estimatedSavingsBytes') AS INTEGER)
      WHERE estimated_savings_bytes IS NULL AND json_extract(payload, '$.estimatedSavingsBytes') IS NOT NULL;
    `);
    this.ensureColumn("jobs", "position", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("jobs", "phase", "TEXT NOT NULL DEFAULT 'queued'");
    this.ensureColumn("jobs", "progress", "REAL NOT NULL DEFAULT 0");
    this.ensureColumn("jobs", "warning", "TEXT");
    this.ensureColumn("jobs", "run_now", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("jobs", "plan", "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn("jobs", "suggestion_id", "TEXT");
    this.ensureColumn("jobs", "error", "TEXT");
    this.ensureColumn("jobs", "created_at", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("jobs", "write_mode", "TEXT NOT NULL DEFAULT 'sidecar'");
    this.ensureColumn("jobs", "promote_error", "TEXT");
    this.ensureColumn("jobs", "queue_visible", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("jobs", "log", "TEXT");
    this.ensureColumn("jobs", "assigned_node_id", "TEXT");
    this.ensureColumn("jobs", "node_id", "TEXT");
    this.ensureColumn("jobs", "lease_until", "INTEGER");
    this.ensureColumn("jobs", "lease_token", "TEXT");
    this.ensureColumn("jobs", "started_at", "INTEGER");
    this.ensureColumn("jobs", "dispatched_write_mode", "TEXT");
    this.ensureColumn("jobs", "source_revision", "TEXT");
    this.ensureColumn("jobs", "review_path", "TEXT");
    this.ensureColumn("jobs", "finished_at", "INTEGER");
    this.db.exec(`
      UPDATE jobs SET finished_at = created_at WHERE finished_at IS NULL AND status IN ('succeeded','failed','cancelled');
      UPDATE jobs SET log = NULL WHERE status IN ('succeeded','failed','cancelled') AND log IS NOT NULL;
      CREATE INDEX IF NOT EXISTS jobs_queue_status ON jobs (queue_visible, status);
    `);
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    this.ensureColumn("history", "event_title", "TEXT");
    this.ensureColumn("history", "comparison", "TEXT");
    this.ensureColumn("history", "error", "TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS history_recent ON history(created_at DESC, id)");
    this.ensureColumn("reviews", "intent_origin", "TEXT");
    this.ensureColumn("reviews", "intent_requested_at", "INTEGER");
    this.ensureColumn("reviews", "source_revision", "TEXT");
    this.ensureColumn("reviews", "sidecar_revision", "TEXT");
    this.ensureColumn("reviews", "copy_revision", "TEXT");
    this.ensureColumn("reviews", "wait_reason", "TEXT");
    this.ensureColumn("reviews", "mutation_started", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("nodes", "preview", "TEXT");
    this.ensureColumn("nodes", "ffmpeg_version", "TEXT NOT NULL DEFAULT ''");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS preview_tasks (
        id TEXT PRIMARY KEY,
        review_id TEXT NOT NULL,
        status TEXT NOT NULL,
        wait_reason TEXT,
        node_id TEXT,
        lease_token TEXT,
        lease_until INTEGER,
        publication_allowed INTEGER NOT NULL DEFAULT 1,
        error TEXT,
        request TEXT NOT NULL,
        source_revision TEXT,
        sidecar_revision TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        cache_key TEXT,
        bytes INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER,
        last_used_at INTEGER,
        artifact TEXT
      );
      CREATE INDEX IF NOT EXISTS preview_tasks_review ON preview_tasks (review_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS preview_tasks_status ON preview_tasks (status);
      CREATE TABLE IF NOT EXISTS preview_reservations (
        task_id TEXT NOT NULL,
        path TEXT NOT NULL,
        kind TEXT NOT NULL,
        PRIMARY KEY (task_id, kind)
      );
      CREATE INDEX IF NOT EXISTS preview_reservations_path ON preview_reservations (path);
      CREATE TABLE IF NOT EXISTS node_admission (
        node_id TEXT PRIMARY KEY,
        last_kind TEXT NOT NULL,
        at INTEGER NOT NULL
      );
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS search_retries (
        item_id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL,
        arr_id INTEGER NOT NULL,
        title TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS import_queue_waits (
        item_id TEXT PRIMARY KEY,
        ready_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kept_events (
        sidecar_path TEXT PRIMARY KEY,
        review_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        bytes_saved INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS reviews_active_sidecar
        ON reviews (sidecar_path) WHERE status IN ('waiting', 'keeping');
    `);
    this.ensureColumn("preview_tasks", "cache_key", "TEXT");
    this.ensureColumn("preview_tasks", "bytes", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("preview_tasks", "expires_at", "INTEGER");
    this.ensureColumn("preview_tasks", "last_used_at", "INTEGER");
    this.ensureColumn("preview_tasks", "artifact", "TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS preview_tasks_cache ON preview_tasks (cache_key, status)");
    this.ensureColumn("library_items", "arr_series_id", "INTEGER");
    this.ensureColumn("library_items", "arr_episode_file_id", "INTEGER");
    this.ensureColumn("library_items", "first_seen_at", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("library_items", "file_changed_at", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("library_items", "kept_size_bytes", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("library_items", "video_target", "TEXT");
    this.ensureColumn("library_items", "tmdb_id", "INTEGER");
    this.ensureColumn("library_items", "tvdb_id", "INTEGER");
    this.ensureColumn("library_items", "title_slug", "TEXT");
    this.ensureColumn("series_preferences", "audio_mix", "TEXT");
    this.ensureColumn("library_items", "search_text", "TEXT");
    this.ensureColumn("library_items", "search_title", "TEXT");
    this.backfillSearchText();
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS suggestions_dismissals ON suggestions(item_id, dismissal_key) WHERE dismissed = 1;
      CREATE INDEX IF NOT EXISTS suggestions_open_item ON suggestions(item_id) WHERE dismissed = 0;
      CREATE INDEX IF NOT EXISTS suggestions_savings ON suggestions(estimated_savings_bytes DESC, id) WHERE dismissed = 0;
      CREATE INDEX IF NOT EXISTS library_search_title ON library_items(search_title, season, episode, id);
      CREATE INDEX IF NOT EXISTS movies_title ON library_items(LOWER(title), id) WHERE type = 'movie';
      CREATE INDEX IF NOT EXISTS movies_size ON library_items(size_bytes DESC, LOWER(title), id) WHERE type = 'movie';
      CREATE INDEX IF NOT EXISTS movies_quality ON library_items(LOWER(quality), LOWER(title), id) WHERE type = 'movie';
      CREATE INDEX IF NOT EXISTS library_file ON library_items(path, instance_id, season, episode, id);
      CREATE INDEX IF NOT EXISTS series_groups ON library_items(instance_id, arr_series_id, show_title)
        WHERE type = 'episode' AND arr_series_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS library_series ON library_items(instance_id, arr_series_id, season, episode, id)
        WHERE type = 'episode';
      CREATE INDEX IF NOT EXISTS jobs_active_item ON jobs(item_id)
        WHERE status IN ('queued','held','paused','running');
      CREATE INDEX IF NOT EXISTS jobs_position ON jobs(position);
      CREATE INDEX IF NOT EXISTS jobs_by_status ON jobs(status, position);
      CREATE INDEX IF NOT EXISTS reviews_item ON reviews(item_id);
      CREATE INDEX IF NOT EXISTS reviews_job ON reviews(job_id);
      CREATE INDEX IF NOT EXISTS keeps_by_item ON kept_events(item_id, bytes_saved, created_at);
      CREATE INDEX IF NOT EXISTS history_by_item ON history(item_id, outcome, bytes_saved, created_at);
      CREATE INDEX IF NOT EXISTS file_errors_item ON file_errors(item_id);
    `);
    this.migrateSeriesVideoTargets();
    this.correctMeasuredGrowth();
    this.db.prepare("DELETE FROM settings WHERE key = 'github_token'").run();
  }

  private correctMeasuredGrowth(): void {
    // Older releases clamped growth to zero. Missing measurements cannot establish the size change.
    this.db.exec(`
      UPDATE history
      SET bytes_saved = json_extract(comparison, '$.before.sizeBytes') - json_extract(comparison, '$.after.sizeBytes')
      WHERE outcome = 'kept' AND bytes_saved = 0 AND json_valid(comparison)
        AND json_type(comparison, '$.before.sizeBytes') = 'integer'
        AND json_type(comparison, '$.after.sizeBytes') = 'integer'
        AND json_extract(comparison, '$.before.sizeBytes') > 0
        AND json_extract(comparison, '$.after.sizeBytes') > json_extract(comparison, '$.before.sizeBytes')
    `);
  }

  private backfillSearchText(): void {
    const next = this.db.prepare(
      `SELECT rowid, id, type, title, show_title AS showTitle, episode_title AS episodeTitle, season, episode, quality
       FROM library_items WHERE rowid > ? AND (search_text IS NULL OR search_title IS NULL) ORDER BY rowid LIMIT 500`,
    );
    const save = this.db.prepare("UPDATE library_items SET search_text = ?, search_title = ? WHERE id = ?");
    this.db.transaction(() => {
      let after = 0;
      for (;;) {
        const rows = next.all(after) as Array<FileTitle & { quality: string; rowid: number }>;
        if (!rows.length) break;
        for (const row of rows) save.run(titleSearchText(row), titleSearchKey(row), row.id);
        after = rows[rows.length - 1].rowid;
      }
    })();
  }

  private migrateSeriesVideoTargets(): void {
    const legacy = this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'series_video_targets'",
    ).get() as { name: string } | undefined;
    if (!legacy) return;
    this.db.exec(`
      INSERT OR IGNORE INTO series_preferences (instance_id, arr_series_id, video_target)
      SELECT instance_id, arr_series_id, video_target FROM series_video_targets;
      DROP TABLE series_video_targets;
    `);
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some((row) => row.name === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  probeWrite(value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('probe', ?)").run(value);
  }

  probeRead(): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'probe'").get() as { value: string } | undefined;
    return row?.value;
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  getPosterBytes(id: string): { bytes: Buffer | null; remoteUrl: string | null } | undefined {
    const row = this.db.prepare("SELECT poster_bytes, poster_remote FROM library_items WHERE id = ?").get(id) as
      | { poster_bytes: Buffer | null; poster_remote: string | null }
      | undefined;
    if (!row) return undefined;
    return { bytes: row.poster_bytes ?? null, remoteUrl: row.poster_remote ?? null };
  }

  savePosterBytes(id: string, bytes: Buffer): void {
    this.db.prepare("UPDATE library_items SET poster_bytes = ? WHERE id = ?").run(bytes, id);
  }

  getSettings(): Settings {
    if (this.settingsCache) return this.settingsCache;
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'app'").get() as { value: string } | undefined;
    if (!row) {
      this.settingsCache = parseStoredSettings({});
      return this.settingsCache;
    }
    try {
      this.settingsCache = parseStoredSettings(JSON.parse(row.value));
      return this.settingsCache;
    } catch {
      this.settingsCache = parseStoredSettings({});
      return this.settingsCache;
    }
  }

  saveSettings(next: Settings): void {
    this.db.transaction(() => {
      const previous = this.getSettings().reviewPath;
      if (previous && previous !== next.reviewPath) {
        // Older jobs predate folder capture. Remember the configured location before it changes.
        this.db.prepare(
          `UPDATE jobs SET review_path = ? WHERE review_path IS NULL
           AND (status = 'running' OR id IN (SELECT job_id FROM reviews))`,
        ).run(previous);
      }
      this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify(next));
      this.db.prepare("UPDATE nodes SET concurrency = ? WHERE id = ?").run(next.concurrency, this.localNodeId());
    })();
    this.settingsCache = null;
  }

  userCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  }

  createUser(username: string, passwordHash: string): void {
    this.db.prepare("INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)").run(randomUUID(), username, passwordHash);
  }

  findUser(username: string): { id: string; username: string; passwordHash: string } | undefined {
    const row = this.db.prepare("SELECT id, username, password_hash FROM users WHERE username = ?").get(username) as
      | { id: string; username: string; password_hash: string }
      | undefined;
    return row ? { id: row.id, username: row.username, passwordHash: row.password_hash } : undefined;
  }

  onlyUser(): { id: string; username: string; passwordHash: string } | undefined {
    const row = this.db.prepare("SELECT id, username, password_hash FROM users LIMIT 1").get() as
      | { id: string; username: string; password_hash: string }
      | undefined;
    return row ? { id: row.id, username: row.username, passwordHash: row.password_hash } : undefined;
  }

  updateUser(id: string, username: string, passwordHash: string): void {
    this.db.prepare("UPDATE users SET username = ?, password_hash = ? WHERE id = ?").run(username, passwordHash, id);
  }

  createSession(userId: string, ttlMs: number, now = Date.now()): string {
    const id = randomUUID();
    this.db.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)").run(id, userId, now + ttlMs);
    return id;
  }

  getSession(id: string, now = Date.now()): { userId: string } | undefined {
    const row = this.db.prepare("SELECT user_id, expires_at FROM sessions WHERE id = ?").get(id) as
      | { user_id: string; expires_at: number }
      | undefined;
    if (!row || row.expires_at <= now) return undefined;
    return { userId: row.user_id };
  }

  deleteSession(id: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  deleteUserSessions(userId: string): void {
    this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
  }

  upsertInstance(row: {
    id?: string;
    kind: StoredInstance["kind"];
    name: string;
    url: string;
    secret?: string | null;
    enabled: boolean;
  }): string {
    const id = row.id ?? randomUUID();
    const existing = this.db.prepare("SELECT secret FROM instances WHERE id = ?").get(id) as { secret: string | null } | undefined;
    const secret = row.secret === undefined ? existing?.secret ?? null : row.secret;
    this.db
      .prepare(
        `INSERT INTO instances (id, kind, name, url, secret, enabled) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, name=excluded.name, url=excluded.url, secret=excluded.secret, enabled=excluded.enabled`,
      )
      .run(id, row.kind, row.name, row.url, secret, row.enabled ? 1 : 0);
    return id;
  }

  listInstances(): StoredInstance[] {
    return (this.db.prepare("SELECT * FROM instances").all() as Record<string, unknown>[]).map(mapInstance);
  }

  getInstance(id: string): StoredInstance | undefined {
    const row = this.db.prepare("SELECT * FROM instances WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? mapInstance(row) : undefined;
  }

  deleteInstance(id: string): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM library_roots WHERE instance_id = ?").run(id);
      this.db.prepare("DELETE FROM episode_verifications WHERE instance_id = ?").run(id);
      this.db.prepare("DELETE FROM series_preferences WHERE instance_id = ?").run(id);
      this.db.prepare("DELETE FROM playback_settings WHERE connection_id = ?").run(id);
      this.db.prepare("DELETE FROM playback_occurrences WHERE connection_id = ?").run(id);
      this.db.prepare("DELETE FROM playback_dismissals WHERE connection_id = ?").run(id);
      this.db.prepare("DELETE FROM instances WHERE id = ?").run(id);
    })();
  }

  replaceLibraryRoots(instanceId: string, paths: string[]): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM library_roots WHERE instance_id = ?").run(instanceId);
      const insert = this.db.prepare("INSERT INTO library_roots (instance_id, path) VALUES (?, ?)");
      for (const path of new Set(paths)) insert.run(instanceId, path);
    })();
  }

  listLibraryRoots(instanceId?: string): string[] {
    const rows = instanceId
      ? this.db.prepare("SELECT path FROM library_roots WHERE instance_id = ? ORDER BY path").all(instanceId)
      : this.db.prepare("SELECT path FROM library_roots ORDER BY path").all();
    return (rows as Array<{ path: string }>).map((row) => row.path);
  }

  upsertItem(item: Omit<LibraryItem, "hasPoster" | "instanceName"> & { posterBytes?: Buffer | null }): string {
    const previous = this.getItem(item.id);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO library_items (id, instance_id, arr_id, arr_series_id, arr_episode_file_id, type, title, show_title, season, episode, episode_title, path, size_bytes, quality, resolution, profile, tags, poster_remote, poster_bytes, size_exempt, first_seen_at, file_changed_at, tmdb_id, tvdb_id, title_slug, search_text, search_title)
         VALUES (@id, @instanceId, @arrId, @arrSeriesId, @arrEpisodeFileId, @type, @title, @showTitle, @season, @episode, @episodeTitle, @path, @sizeBytes, @quality, @resolution, @profile, @tags, @posterRemoteUrl, @posterBytes, @sizeExempt, @now, @now, @tmdbId, @tvdbId, @titleSlug, @searchText, @searchTitle)
         ON CONFLICT(instance_id, type, arr_id) DO UPDATE SET
           search_text=excluded.search_text, search_title=excluded.search_title, title=excluded.title, show_title=excluded.show_title, season=excluded.season, episode=excluded.episode,
           episode_title=excluded.episode_title, path=excluded.path, size_bytes=excluded.size_bytes, quality=excluded.quality,
           resolution=excluded.resolution, profile=excluded.profile, tags=excluded.tags, poster_remote=excluded.poster_remote,
           poster_bytes=COALESCE(excluded.poster_bytes, poster_bytes),
           arr_series_id=excluded.arr_series_id, arr_episode_file_id=excluded.arr_episode_file_id,
           tmdb_id=COALESCE(excluded.tmdb_id, library_items.tmdb_id),
           tvdb_id=COALESCE(excluded.tvdb_id, library_items.tvdb_id),
           title_slug=COALESCE(excluded.title_slug, library_items.title_slug),
           file_changed_at=CASE WHEN library_items.path != excluded.path OR library_items.size_bytes != excluded.size_bytes OR (library_items.arr_episode_file_id IS NOT NULL AND excluded.arr_episode_file_id IS NOT NULL AND library_items.arr_episode_file_id != excluded.arr_episode_file_id) THEN excluded.file_changed_at ELSE library_items.file_changed_at END`,
      )
      .run({
        ...item,
        tags: JSON.stringify(item.tags),
        searchText: titleSearchText(item),
        searchTitle: titleSearchKey(item),
        sizeExempt: item.sizeExempt ? 1 : 0,
        posterBytes: item.posterBytes ?? null,
        tmdbId: item.tmdbId ?? null,
        tvdbId: item.tvdbId ?? null,
        titleSlug: item.titleSlug ?? null,
        now,
      });
    if (!previous) this.forgetSearchRetry(item.id);
    const episodeFileReplaced =
      previous?.arrEpisodeFileId != null &&
      item.arrEpisodeFileId != null &&
      previous.arrEpisodeFileId !== item.arrEpisodeFileId;
    if (previous && (previous.path !== item.path || previous.sizeBytes !== item.sizeBytes || episodeFileReplaced)) {
      this.deleteInspection(item.id);
      this.saveSuggestion(item.id, null);
      this.clearFileError(previous.path);
      this.clearFileErrorsForItem(item.id);
    }
    return item.id;
  }

  getItem(id: string): LibraryItem | undefined {
    const row = this.db.prepare(
      `SELECT ${libraryItemColumns("i")}, inst.name AS instance_name FROM library_items i JOIN instances inst ON inst.id = i.instance_id WHERE i.id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    return row ? mapItem(row) : undefined;
  }

  fileStillCurrent(item: Pick<LibraryItem, "id" | "path" | "sizeBytes">): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM library_items WHERE id = ? AND path = ? AND size_bytes = ?",
    ).get(item.id, item.path, item.sizeBytes));
  }

  itemsForPath(path: string, instanceId: string): LibraryItem[] {
    if (!path) return [];
    const rows = this.db.prepare(
      `SELECT ${libraryItemColumns("i")}, inst.name AS instance_name FROM library_items i JOIN instances inst ON inst.id = i.instance_id
       WHERE i.path = ? AND i.instance_id = ?
       ORDER BY i.season, i.episode, i.id`,
    ).all(path, instanceId) as Record<string, unknown>[];
    return rows.map(mapItem);
  }

  itemsForCanonicalPath(path: string): LibraryItem[] {
    if (!path) return [];
    const rows = this.db.prepare(
      `SELECT ${libraryItemColumns("i")}, inst.name AS instance_name FROM library_items i JOIN instances inst ON inst.id = i.instance_id
       WHERE i.path = ?
       ORDER BY i.season, i.episode, i.id`,
    ).all(path) as Record<string, unknown>[];
    return rows.map(mapItem);
  }

  itemsForPathIgnoreCase(path: string): LibraryItem[] {
    if (!path) return [];
    const rows = this.db.prepare(
      `SELECT ${libraryItemColumns("i")}, inst.name AS instance_name FROM library_items i JOIN instances inst ON inst.id = i.instance_id
       WHERE LOWER(i.path) = LOWER(?)
       ORDER BY i.season, i.episode, i.id`,
    ).all(path) as Record<string, unknown>[];
    return rows.map(mapItem);
  }

  fileTitles(itemIds: string[]): Map<string, FileTitle[]> {
    const files = new Map<string, FileTitle[]>();
    if (!itemIds.length) return files;
    const rows = this.db.prepare(
      `SELECT i.id AS itemId, f.id, f.type, f.title, f.show_title AS showTitle,
              f.season, f.episode, f.episode_title AS episodeTitle
       FROM library_items i JOIN library_items f ON f.path = i.path AND f.instance_id = i.instance_id
       WHERE i.id IN (SELECT value FROM json_each(?)) AND i.path != ''`,
    ).all(JSON.stringify(itemIds)) as Array<FileTitle & { itemId: string }>;
    for (const row of rows) {
      const titles = files.get(row.itemId) ?? [];
      titles.push(row);
      files.set(row.itemId, titles);
    }
    return files;
  }

  activePlanReasons(itemIds: string[]): Map<string, string[]> {
    if (!itemIds.length) return new Map();
    const rows = this.db.prepare(
      `SELECT item_id, plan FROM jobs WHERE item_id IN (SELECT value FROM json_each(?))
       AND status IN ('queued','held','paused','running')`,
    ).all(JSON.stringify(itemIds)) as Array<{ item_id: string; plan: string }>;
    return new Map(rows.map((row) => [row.item_id, stringList(JSON.parse(row.plan)?.reasons)]));
  }

  private pageTitles(rows: Record<string, unknown>[]) {
    const files = this.fileTitles(rows.map((row) => String(row.item_id)));
    return (row: Record<string, unknown>) => {
      const itemId = String(row.item_id);
      const titles = files.get(itemId);
      return titles ? displayTitleForFile(titles) : joinedDisplayTitle(row, itemId);
    };
  }

  fileDisplayTitle(itemId: string): string | undefined {
    const item = this.getItem(itemId);
    if (!item) return undefined;
    return displayTitleForFile(this.itemsForPath(item.path, item.instanceId));
  }

  removeItemsNotIn(instanceId: string, type: "movie" | "episode", keepIds: string[]): void {
    const keep = new Set(keepIds);
    const rows = this.db.prepare("SELECT id FROM library_items WHERE instance_id = ? AND type = ?")
      .all(instanceId, type) as { id: string }[];
    for (const item of rows) {
      if (keep.has(item.id)) continue;
      this.deleteLibraryItem(item.id);
    }
  }

  deleteLibraryItem(id: string): void {
    const item = this.getItem(id);
    this.db.prepare("DELETE FROM inspections WHERE item_id = ?").run(id);
    this.db.prepare("DELETE FROM suggestions WHERE item_id = ?").run(id);
    this.clearFileErrorsForItem(id);
    if (item?.path) this.clearFileError(item.path);
    this.db.prepare("DELETE FROM library_items WHERE id = ?").run(id);
  }

  rememberSearchRetry(item: LibraryItem): void {
    this.db.prepare("INSERT OR REPLACE INTO search_retries VALUES (?, ?, ?, ?)")
      .run(item.id, item.instanceId, item.arrId, displayTitle(item));
  }

  searchRetry(id: string): { instanceId: string; arrId: number; title: string } | undefined {
    return this.db.prepare("SELECT instance_id AS instanceId, arr_id AS arrId, title FROM search_retries WHERE item_id = ?")
      .get(id) as { instanceId: string; arrId: number; title: string } | undefined;
  }

  forgetSearchRetry(id: string): void {
    this.db.prepare("DELETE FROM search_retries WHERE item_id = ?").run(id);
  }

  deleteItemsForPath(path: string, instanceId: string): LibraryItem[] {
    const rows = this.itemsForPath(path, instanceId);
    for (const row of rows) this.deleteLibraryItem(row.id);
    return rows;
  }

  listSeriesEpisodes(instanceId: string, arrSeriesId: number): LibraryItem[] {
    const rows = this.db.prepare(
      `SELECT ${libraryItemColumns("i")}, inst.name AS instance_name FROM library_items i JOIN instances inst ON inst.id = i.instance_id
       WHERE i.type = 'episode' AND i.instance_id = ? AND i.arr_series_id = ? ORDER BY i.season, i.episode, i.id`,
    ).all(instanceId, arrSeriesId) as Record<string, unknown>[];
    return rows.map(mapItem);
  }

  saveVerification(instanceId: string, seriesId: number, revision: string, report: import("../episode-verification.ts").VerificationPage): void {
    this.db.prepare("INSERT OR REPLACE INTO episode_verifications (instance_id, arr_series_id, revision, report) VALUES (?, ?, ?, ?)")
      .run(instanceId, seriesId, revision, JSON.stringify(report));
  }

  verification(instanceId: string, seriesId: number, revision: string): import("../episode-verification.ts").VerificationPage | undefined {
    const row = this.db.prepare("SELECT revision, report FROM episode_verifications WHERE instance_id = ? AND arr_series_id = ?")
      .get(instanceId, seriesId) as { revision: string; report: string } | undefined;
    if (!row) return undefined;
    if (row.revision !== revision) return { status: "stale", items: [], done: 0, total: 0, flagged: 0, nextOffset: null };
    return JSON.parse(row.report);
  }

  deleteSeries(instanceId: string, arrSeriesId: number): LibraryItem[] {
    this.db.prepare("DELETE FROM episode_verifications WHERE instance_id = ? AND arr_series_id = ?").run(instanceId, arrSeriesId);
    const rows = this.listSeriesEpisodes(instanceId, arrSeriesId);
    for (const row of rows) this.deleteLibraryItem(row.id);
    this.db.prepare("DELETE FROM series_preferences WHERE instance_id = ? AND arr_series_id = ?").run(instanceId, arrSeriesId);
    return rows;
  }

  seriesHasOpenWork(instanceId: string, arrSeriesId: number): boolean {
    return this.listSeriesEpisodes(instanceId, arrSeriesId).some((episode) => (
      Boolean(this.activeJobForItem(episode.id)) || Boolean(this.pendingReviewForItem(episode.id))
    ));
  }

  listItems(type?: "movie" | "episode"): LibraryItem[] {
    const sql = type
      ? `SELECT ${libraryItemColumns("i")}, inst.name AS instance_name FROM library_items i JOIN instances inst ON inst.id = i.instance_id WHERE i.type = ?`
      : `SELECT ${libraryItemColumns("i")}, inst.name AS instance_name FROM library_items i JOIN instances inst ON inst.id = i.instance_id`;
    const rows = type ? this.db.prepare(sql).all(type) : this.db.prepare(sql).all();
    return (rows as Record<string, unknown>[]).map(mapItem);
  }

  searchTitles(query: string, limit: number) {
    const tokens = tokenize(query);
    if (!tokens.length) return [];
    const prefix = foldSearchText(query).trim().replace(/\s+/g, " ");
    const select = `SELECT i.id, i.type, i.title, i.show_title AS showTitle, i.season, i.episode,
              i.episode_title AS episodeTitle, i.quality, n.name AS instanceName,
              COALESCE(json_extract(ins.report, '$.sizeBytes'), i.size_bytes) AS sizeBytes,
              json_extract(ins.report, '$.videoCodec') AS codec
       FROM library_items i JOIN instances n ON n.id = i.instance_id
       LEFT JOIN inspections ins ON ins.item_id = i.id`;
    type Hit = FileTitle & { quality: string; instanceName: string; sizeBytes: number; codec: string | null };
    // The index puts an exact title before longer titles with the same prefix.
    const rows = this.db.prepare(`${select}
       WHERE i.search_title >= ? AND i.search_title < ? AND instr(i.search_title, ?) = 1
       ORDER BY i.search_title, i.season, i.episode, i.id LIMIT ?`,
    ).all(prefix, prefix + "\u{10ffff}", prefix, limit) as Hit[];
    if (rows.length < limit) {
      const match = titleMatch(tokens);
      const others = this.db.prepare(`${select}
         WHERE ${match.where} AND instr(i.search_title, ?) <> 1
         ORDER BY i.rowid LIMIT ?`).all(...match.params, prefix, limit - rows.length) as Hit[];
      rows.push(...others);
    }
    return rows.map((row) => ({
      itemId: row.id, type: row.type, displayTitle: displayTitle(row), instanceName: row.instanceName,
      quality: row.quality, sizeBytes: row.sizeBytes, codec: row.codec,
    }));
  }

  libraryPage(opts: {
    type: "movie" | "episode";
    offset: number;
    limit: number;
    sort?: "title" | "size" | "quality";
    instanceId?: string;
    arrSeriesId?: number;
    work?: boolean;
    query?: string;
  }): { rows: LibrarySnapshot[]; total: number } {
    const where = [opts.type === "movie" ? "i.type = 'movie'" : "i.type = 'episode'"];
    const match = titleMatch(tokenize(opts.query ?? ""));
    if (match.where) where.push(match.where);
    if (opts.instanceId !== undefined) where.push("i.instance_id = @instanceId");
    if (opts.arrSeriesId !== undefined) where.push("i.arr_series_id = @arrSeriesId");
    if (opts.work) where.push(NEEDS_WORK_SQL);
    const params = {
      offset: opts.offset,
      limit: opts.limit,
      instanceId: opts.instanceId ?? "",
      arrSeriesId: opts.arrSeriesId ?? -1,
    };
    const clause = where.join(" AND ");
    const movieOrder = opts.sort === "size"
      ? "i.size_bytes DESC, LOWER(i.title), i.id"
      : opts.sort === "quality"
        ? "LOWER(i.quality), LOWER(i.title), i.id"
        : "LOWER(i.title), i.id";
    const order = opts.type === "movie" ? movieOrder : "i.season, i.episode, i.id";
    const rows = this.db.prepare(
      `SELECT ${libraryItemColumns("i")}, inst.name AS instance_name, ins.report AS inspection_report,
              sug.payload AS suggestion_payload,
              (SELECT err.reason FROM file_errors err WHERE err.path = i.path LIMIT 1) AS error_reason
       FROM library_items i
       JOIN instances inst ON inst.id = i.instance_id
       LEFT JOIN inspections ins ON ins.item_id = i.id
       LEFT JOIN suggestions sug ON sug.item_id = i.id AND sug.dismissed = 0
       WHERE ${clause}
       ORDER BY ${order}
       LIMIT @limit OFFSET @offset`,
    ).all(params, ...match.params) as Record<string, unknown>[];
    const total = Number(
      (this.db.prepare(`SELECT COUNT(*) AS n FROM library_items i WHERE ${clause}`).get(params, ...match.params) as { n: number }).n,
    );
    return { rows: rows.map(mapLibrarySnapshot), total };
  }

  movieHealth(): { total: number; healthyCount: number; suggestionCount: number } {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM inspections ins WHERE ins.item_id = i.id)
                    AND NOT EXISTS (SELECT 1 FROM suggestions s WHERE s.item_id = i.id AND s.dismissed = 0)
                    AND NOT EXISTS (SELECT 1 FROM file_errors err WHERE err.path = i.path)
                  THEN 1 ELSE 0 END) AS healthy_count,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM suggestions s WHERE s.item_id = i.id AND s.dismissed = 0)
                  THEN 1 ELSE 0 END) AS suggestion_count
       FROM library_items i WHERE i.type = 'movie'`,
    ).get() as { total: number; healthy_count: number | null; suggestion_count: number | null };
    return {
      total: Number(row.total),
      healthyCount: Number(row.healthy_count ?? 0),
      suggestionCount: Number(row.suggestion_count ?? 0),
    };
  }

  seriesHealth(instanceId: string, arrSeriesId: number): { episodeCount: number; healthyCount: number; suggestionCount: number } {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS episode_count,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM suggestions s WHERE s.item_id = i.id AND s.dismissed = 0)
                  THEN 1 ELSE 0 END) AS suggestion_count,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM inspections ins WHERE ins.item_id = i.id)
                    AND NOT EXISTS (SELECT 1 FROM suggestions s WHERE s.item_id = i.id AND s.dismissed = 0)
                    AND NOT EXISTS (SELECT 1 FROM file_errors err WHERE err.path = i.path)
                  THEN 1 ELSE 0 END) AS healthy_count
       FROM library_items i
       WHERE i.type = 'episode' AND i.instance_id = ? AND i.arr_series_id = ?`,
    ).get(instanceId, arrSeriesId) as {
      episode_count: number;
      suggestion_count: number | null;
      healthy_count: number | null;
    };
    return {
      episodeCount: Number(row.episode_count),
      healthyCount: Number(row.healthy_count ?? 0),
      suggestionCount: Number(row.suggestion_count ?? 0),
    };
  }

  librarySnapshot(id: string): LibrarySnapshot | undefined {
    const row = this.db.prepare(
      `SELECT ${libraryItemColumns("i")}, inst.name AS instance_name, ins.report AS inspection_report,
              sug.payload AS suggestion_payload,
              (SELECT err.reason FROM file_errors err WHERE err.path = i.path LIMIT 1) AS error_reason
       FROM library_items i
       JOIN instances inst ON inst.id = i.instance_id
       LEFT JOIN inspections ins ON ins.item_id = i.id
       LEFT JOIN suggestions sug ON sug.item_id = i.id AND sug.dismissed = 0
       WHERE i.id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    return row ? mapLibrarySnapshot(row) : undefined;
  }

  seriesPage(offset: number, limit: number, sort: SeriesSort = "title", work = false, query = ""): { rows: SeriesSummaryRecord[]; total: number } {
    const order = sort === "suggestions" ? "suggestion_count DESC," : sort === "episodes" ? "episode_count DESC," : "";
    const filter = work ? `HAVING MAX(${NEEDS_WORK_SQL})` : "";
    const match = titleMatch(tokenize(query), "i.search_title");
    const shows = `i.type = 'episode' AND i.arr_series_id IS NOT NULL
       AND i.instance_id IN (SELECT id FROM instances) ${match.where ? "AND " + match.where : ""}
       GROUP BY i.instance_id, i.arr_series_id, i.show_title ${filter}`;
    const rows = this.db.prepare(
      `WITH selected AS MATERIALIZED (
         SELECT i.instance_id, i.arr_series_id, i.show_title, COUNT(*) AS episode_count
                ${sort === "suggestions" ? ", SUM(EXISTS (SELECT 1 FROM suggestions s WHERE s.item_id = i.id AND s.dismissed = 0)) AS suggestion_count" : ""}
         FROM library_items i WHERE ${shows}
         ORDER BY ${order} LOWER(i.show_title), i.instance_id, i.arr_series_id
         LIMIT ? OFFSET ?
       )
       SELECT i.instance_id, inst.name AS instance_name, inst.url AS instance_url, i.arr_series_id, i.show_title,
              MAX(i.tvdb_id) AS tvdb_id, MAX(i.title_slug) AS title_slug,
              MIN(CASE WHEN i.poster_remote IS NOT NULL OR i.poster_bytes IS NOT NULL THEN i.id END) AS poster_item_id,
              COUNT(*) AS episode_count,
              SUM(CASE WHEN EXISTS (
                    SELECT 1 FROM suggestions s WHERE s.item_id = i.id AND s.dismissed = 0
                  ) THEN 1 ELSE 0 END) AS suggestion_count,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM inspections ins WHERE ins.item_id = i.id)
                    AND NOT EXISTS (SELECT 1 FROM suggestions s WHERE s.item_id = i.id AND s.dismissed = 0)
                    AND NOT EXISTS (SELECT 1 FROM file_errors err WHERE err.path = i.path)
                  THEN 1 ELSE 0 END) AS healthy_count,
              svt.video_target AS video_target,
              svt.audio_mix AS audio_mix
       FROM selected g
       JOIN library_items i ON i.instance_id = g.instance_id AND i.arr_series_id = g.arr_series_id
         AND i.show_title IS g.show_title AND i.type = 'episode'
       JOIN instances inst ON inst.id = i.instance_id
       LEFT JOIN series_preferences svt ON svt.instance_id = i.instance_id AND svt.arr_series_id = i.arr_series_id
       GROUP BY i.instance_id, i.arr_series_id, i.show_title
       ORDER BY ${order} LOWER(i.show_title), i.instance_id, i.arr_series_id`,
    ).all(...match.params, limit, offset) as Record<string, unknown>[];
    const total = Number((this.db.prepare(
      `SELECT COUNT(*) AS n FROM (
         SELECT 1 FROM library_items i WHERE ${shows}
       )`,
    ).get(...match.params) as { n: number }).n);
    return {
      rows: rows.map((row) => ({
        instanceId: String(row.instance_id),
        instanceName: String(row.instance_name),
        arrSeriesId: Number(row.arr_series_id),
        showTitle: String(row.show_title ?? "Untitled series"),
        posterItemId: row.poster_item_id == null ? null : String(row.poster_item_id),
        episodeCount: Number(row.episode_count),
        healthyCount: Number(row.healthy_count),
        suggestionCount: Number(row.suggestion_count),
        videoTarget: parseVideoTarget(row.video_target),
        audioMix: parseAudioMix(row.audio_mix),
        instanceUrl: String(row.instance_url ?? ""),
        tvdbId: row.tvdb_id == null ? null : Number(row.tvdb_id),
        titleSlug: row.title_slug == null ? null : String(row.title_slug),
      })),
      total,
    };
  }

  setExempt(id: string, exempt: boolean): void {
    this.db.prepare("UPDATE library_items SET size_exempt = ? WHERE id = ?").run(exempt ? 1 : 0, id);
  }

  setItemVideoTarget(id: string, target: VideoTarget | null): void {
    this.db.prepare("UPDATE library_items SET video_target = ? WHERE id = ?").run(target, id);
  }

  getSeriesPreference(instanceId: string, arrSeriesId: number): { videoTarget: VideoTarget | null; audioMix: AudioMix | null } {
    const row = this.db.prepare(
      "SELECT video_target, audio_mix FROM series_preferences WHERE instance_id = ? AND arr_series_id = ?",
    ).get(instanceId, arrSeriesId) as { video_target: string | null; audio_mix: string | null } | undefined;
    return {
      videoTarget: parseVideoTarget(row?.video_target),
      audioMix: parseAudioMix(row?.audio_mix),
    };
  }

  getSeriesVideoTarget(instanceId: string, arrSeriesId: number): VideoTarget | null {
    return this.getSeriesPreference(instanceId, arrSeriesId).videoTarget;
  }

  setSeriesVideoTarget(instanceId: string, arrSeriesId: number, target: VideoTarget | null): void {
    this.upsertSeriesPreference(instanceId, arrSeriesId, { videoTarget: target });
  }

  getSeriesAudioMix(instanceId: string, arrSeriesId: number): AudioMix | null {
    return this.getSeriesPreference(instanceId, arrSeriesId).audioMix;
  }

  setSeriesAudioMix(instanceId: string, arrSeriesId: number, mix: AudioMix | null): void {
    this.upsertSeriesPreference(instanceId, arrSeriesId, { audioMix: mix });
  }

  videoTargetForItem(item: LibraryItem): VideoTarget | null {
    if (item.type === "movie") return parseVideoTarget(item.videoTarget);
    if (item.type === "episode" && item.arrSeriesId != null) {
      return this.getSeriesVideoTarget(item.instanceId, item.arrSeriesId);
    }
    return null;
  }

  audioMixForItem(item: LibraryItem): AudioMix | null {
    if (item.type === "episode" && item.arrSeriesId != null) {
      return this.getSeriesAudioMix(item.instanceId, item.arrSeriesId);
    }
    return null;
  }

  private upsertSeriesPreference(
    instanceId: string,
    arrSeriesId: number,
    patch: { videoTarget?: VideoTarget | null; audioMix?: AudioMix | null },
  ): void {
    const current = this.getSeriesPreference(instanceId, arrSeriesId);
    const videoTarget = patch.videoTarget !== undefined ? patch.videoTarget : current.videoTarget;
    const audioMix = patch.audioMix !== undefined ? patch.audioMix : current.audioMix;
    if (!videoTarget && !audioMix) {
      this.db.prepare("DELETE FROM series_preferences WHERE instance_id = ? AND arr_series_id = ?").run(instanceId, arrSeriesId);
      return;
    }
    this.db.prepare(
      `INSERT INTO series_preferences (instance_id, arr_series_id, video_target, audio_mix) VALUES (?, ?, ?, ?)
       ON CONFLICT(instance_id, arr_series_id) DO UPDATE SET video_target = excluded.video_target, audio_mix = excluded.audio_mix`,
    ).run(instanceId, arrSeriesId, videoTarget, audioMix);
  }

  updateItemFile(id: string, path: string, sizeBytes: number): void {
    this.db.prepare("UPDATE library_items SET path = ?, size_bytes = ? WHERE id = ?").run(path, sizeBytes, id);
  }

  markKeptSize(id: string, sizeBytes: number): void {
    this.db.prepare("UPDATE library_items SET kept_size_bytes = ? WHERE id = ?").run(sizeBytes, id);
  }

  deleteInspection(itemId: string): void {
    this.db.prepare("DELETE FROM inspections WHERE item_id = ?").run(itemId);
  }

  saveInspection(itemId: string, report: InspectionReport): void {
    const inspectedRevision = report.inspectedRevision === undefined
      ? readVerifiedFileRevision(this.getItem(itemId)?.path ?? "")
      : report.inspectedRevision;
    this.db
      .prepare("INSERT OR REPLACE INTO inspections (item_id, source_sig, report) VALUES (?, ?, ?)")
      .run(itemId, report.sourceSig, JSON.stringify({ ...report, inspectedRevision }));
  }

  getInspection(itemId: string): InspectionReport | undefined {
    const row = this.db.prepare("SELECT report FROM inspections WHERE item_id = ?").get(itemId) as { report: string } | undefined;
    if (!row) return undefined;
    const raw = JSON.parse(row.report) as Record<string, unknown>;
    return { ...normalizeInspection(raw), inspectedRevision: parseFileRevision(raw.inspectedRevision) };
  }

  getInspectionSig(itemId: string): string | undefined {
    const row = this.db.prepare("SELECT source_sig FROM inspections WHERE item_id = ?").get(itemId) as { source_sig: string } | undefined;
    return row?.source_sig;
  }

  forInspectedBatch(after: string, limit: number, visit: (id: string) => void): string | null {
    if (!this.db.open) return null;
    const rows = this.db.prepare(
      "SELECT item_id FROM inspections WHERE item_id > ? ORDER BY item_id LIMIT ?",
    ).all(after, limit) as Array<{ item_id: string }>;
    this.db.transaction(() => {
      for (const row of rows) visit(row.item_id);
    })();
    return rows.length === limit ? rows[rows.length - 1].item_id : null;
  }

  updateOpenJobWarnings(itemId: string, warning: string | null): void {
    this.db.prepare(
      `UPDATE jobs SET warning = ? WHERE item_id = ? AND status IN ('queued','held','paused','running')
       AND warning IS NOT ?`,
    ).run(warning, itemId, warning);
  }

  saveSuggestion(itemId: string, suggestion: Suggestion | null, origin: "automatic" | "manual" = "automatic"): Suggestion | undefined {
    if (suggestion && origin === "automatic") {
      const key = suggestionWorkKey(suggestion);
      const dismissed = this.db.prepare(
        `SELECT 1 FROM suggestions s JOIN library_items i ON i.id = s.item_id
         WHERE s.item_id = ? AND s.dismissed = 1 AND s.dismissal_key = i.path || '|' || i.size_bytes || '|' || ?`,
      ).get(itemId, key);
      if (dismissed) suggestion = null;
    }
    this.db.prepare("DELETE FROM suggestions WHERE item_id = ? AND dismissed = 0").run(itemId);
    if (!suggestion) return undefined;
    const id = suggestion.id || randomUUID();
    const stored = { ...suggestion, id, itemId };
    const savings = typeof stored.estimatedSavingsBytes === "number" && Number.isFinite(stored.estimatedSavingsBytes)
      ? Math.round(stored.estimatedSavingsBytes)
      : null;
    this.db
      .prepare("INSERT INTO suggestions (id, item_id, payload, dismissed, estimated_savings_bytes) VALUES (?, ?, ?, 0, ?)")
      .run(id, itemId, JSON.stringify(stored), savings);
    return stored;
  }

  dismissSuggestion(id: string, reason: "user" | "custom-plan" = "user"): void {
    const suggestion = this.getSuggestion(id);
    if (!suggestion || suggestion.dismissed) return;
    const item = this.getItem(suggestion.itemId);
    const key = reason === "user" && item ? `${item.path}|${item.sizeBytes}|${suggestionWorkKey(suggestion)}` : null;
    this.db.prepare("UPDATE suggestions SET dismissed = 1, dismissal_key = ? WHERE id = ?").run(key, id);
  }

  getSuggestion(id: string): Suggestion | undefined {
    const row = this.db.prepare("SELECT payload, dismissed FROM suggestions WHERE id = ?").get(id) as
      | { payload: string; dismissed: number }
      | undefined;
    if (!row) return undefined;
    return { ...(JSON.parse(row.payload) as Suggestion), dismissed: row.dismissed === 1 };
  }

  saveImportQueueWait(itemId: string, readyAt: number): void {
    this.db.prepare(
      "INSERT INTO import_queue_waits (item_id, ready_at) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET ready_at = excluded.ready_at",
    ).run(itemId, readyAt);
  }

  deleteImportQueueWait(itemId: string): void {
    this.db.prepare("DELETE FROM import_queue_waits WHERE item_id = ?").run(itemId);
  }

  listImportQueueWaits(): Array<{ itemId: string; readyAt: number }> {
    return (this.db.prepare("SELECT item_id, ready_at FROM import_queue_waits").all() as Array<{ item_id: string; ready_at: number }>)
      .map((row) => ({ itemId: row.item_id, readyAt: Number(row.ready_at) }));
  }

  openSuggestionForItem(itemId: string): Suggestion | undefined {
    const row = this.db.prepare("SELECT payload FROM suggestions WHERE item_id = ? AND dismissed = 0").get(itemId) as
      | { payload: string }
      | undefined;
    return row ? (JSON.parse(row.payload) as Suggestion) : undefined;
  }

  listSuggestions(): Suggestion[] {
    return (this.db.prepare("SELECT payload FROM suggestions WHERE dismissed = 0").all() as { payload: string }[]).map(
      (r) => JSON.parse(r.payload) as Suggestion,
    );
  }

  suggestionPage(
    offset: number,
    limit: number,
    query = "",
    filters: SuggestionFilters = {},
    sort: "title" | "savings" = "title",
  ): Page<SuggestionListing> {
    const settings = this.getSettings();
    const filtered = suggestionWhere(query, filters, settings);
    const total = Number((this.db.prepare(
      `SELECT COUNT(*) AS n ${filtered.countSource} WHERE ${filtered.where}`,
    ).get(...filtered.params) as { n: number }).n);
    if (offset >= total) return page([], total, offset, limit);
    const order = suggestionOrder(sort);
    // Queue and Review lock every episode stored in the same library file.
    const fileItems = `SELECT f.id FROM library_items f WHERE f.path = i.path AND f.instance_id = i.instance_id
                       AND (i.path <> '' OR f.id = i.id)`;
    const rows = this.db.prepare(
      `WITH selected AS MATERIALIZED (
         SELECT s.rowid AS suggestion_row ${filtered.source} WHERE ${filtered.where}
         ORDER BY ${order} LIMIT ? OFFSET ?
       )
       SELECT s.payload, i.type AS item_type, i.title AS item_title, i.path AS item_path,
              EXISTS(SELECT 1 FROM reviews WHERE item_id IN (${fileItems})) AS in_review,
              EXISTS(SELECT 1 FROM jobs WHERE item_id IN (${fileItems}) AND status IN ('queued','held','paused','running')) AS in_queue,
              (${fileItems} ORDER BY f.season, f.episode, f.id LIMIT 1) AS file_item_id,
              i.show_title AS item_show_title,
              i.season AS item_season, i.episode AS item_episode, i.episode_title AS item_episode_title,
              i.quality AS item_quality, i.poster_bytes IS NOT NULL AS item_poster_bytes, i.poster_remote AS item_poster_remote,
              n.name AS item_instance_name, ins.report AS inspection_report
       FROM selected JOIN suggestions s ON s.rowid = selected.suggestion_row
       LEFT JOIN library_items i ON i.id = s.item_id
       LEFT JOIN instances n ON n.id = i.instance_id
       LEFT JOIN inspections ins ON ins.item_id = i.id
       ORDER BY ${order}`,
    ).all(...filtered.params, limit, offset) as Record<string, unknown>[];
    return page(rows.map((row): SuggestionListing => {
      const suggestion = JSON.parse(String(row.payload)) as Suggestion;
      const report = row.inspection_report == null
        ? null
        : normalizeInspection(JSON.parse(String(row.inspection_report)) as Record<string, unknown>);
      const tracks = suggestionTrackComparison(report, suggestion);
      return {
        ...suggestion,
        writeMode: settings.writeMode,
        fileItemId: String(row.file_item_id ?? suggestion.itemId),
        destination: row.in_review ? "review" : row.in_queue ? "queue" : isArrSearchOnly(suggestion.actions) ? "search" : null,
        now: {
          ...suggestion.now,
          tracks: tracks.nowTracks,
          tracksAvailable: report?.listingState === "complete",
          container: extname(String(row.item_path ?? "")).slice(1).toUpperCase() || undefined,
        },
        after: { ...suggestion.after, tracks: tracks.afterTracks },
        displayTitle: joinedDisplayTitle(row, suggestion.itemId),
        instanceName: row.item_instance_name == null ? undefined : String(row.item_instance_name),
        type: row.item_type === "episode" ? "episode" : row.item_type === "movie" ? "movie" : undefined,
        href: itemHref(row.item_type, suggestion.itemId),
        quality: row.item_quality == null ? undefined : String(row.item_quality),
        hasPoster: Boolean(row.item_poster_bytes || row.item_poster_remote),
      };
    }), total, offset, limit);
  }

  suggestionIds(query = "", filters: SuggestionFilters = {}, sort: "title" | "savings" = "title"): string[] {
    const filtered = suggestionWhere(query, filters, this.getSettings());
    const rows = this.db.prepare(
      `SELECT s.id ${filtered.source} WHERE ${filtered.where}
       ORDER BY ${suggestionOrder(sort)}`,
    ).all(...filtered.params) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  fileErrorReason(path: string): string | null {
    if (!path) return null;
    const row = this.db.prepare(
      `SELECT reason FROM file_errors e WHERE e.path = ? AND ${currentFileErrorSql("e")}`,
    ).get(path) as { reason: string } | undefined;
    return row ? String(row.reason) : null;
  }

  setFileError(path: string, itemId: string | null, reason: string): void {
    this.db.prepare("INSERT OR REPLACE INTO file_errors (path, item_id, reason) VALUES (?, ?, ?)").run(path, itemId, reason);
  }

  clearFileError(path: string): void {
    this.db.prepare("DELETE FROM file_errors WHERE path = ?").run(path);
  }

  clearFileErrorsForItem(itemId: string): void {
    this.db.prepare("DELETE FROM file_errors WHERE item_id = ?").run(itemId);
  }

  listErrors(): FileError[] {
    const rows = this.db.prepare(
      `SELECT path, item_id, reason FROM file_errors e WHERE ${currentFileErrorSql("e")}`,
    ).all() as Array<{
      path: string;
      item_id: string | null;
      reason: string;
    }>;
    return rows.map((r) => {
      const item = r.item_id ? this.getItem(r.item_id) : undefined;
      const fileName = r.path.split("/").pop() || r.path;
      return {
        itemId: r.item_id,
        path: r.path,
        fileName,
        displayTitle: item ? `${item.title}` : fileName,
        reason: r.reason,
        type: item?.type,
        href: item ? itemHref(item.type, item.id) : undefined,
      };
    });
  }

  errorPage(offset: number, limit: number, query = ""): Page<FileError> {
    const source = `FROM file_errors e LEFT JOIN library_items i ON i.id = e.item_id
       WHERE ${currentFileErrorSql("e")}${query ? ` AND NOT EXISTS (SELECT 1 FROM json_each(?) t
         WHERE instr(coalesce(i.search_text, ''), t.value) = 0
           AND instr(search_fold(e.path || char(10) || e.reason), t.value) = 0)` : ""}`;
    const params = query ? [JSON.stringify(tokenize(query))] : [];
    const total = (this.db.prepare(`SELECT COUNT(*) AS n ${source}`).get(...params) as { n: number }).n;
    const rows = this.db.prepare(
      `SELECT e.path, e.item_id, e.reason, i.type AS item_type, i.title AS item_title,
              i.show_title AS item_show_title, i.season AS item_season, i.episode AS item_episode,
              i.episode_title AS item_episode_title
       ${source} ORDER BY e.path LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as Record<string, unknown>[];
    return page(rows.map((row) => {
      const itemId = row.item_id == null ? null : String(row.item_id);
      const fileName = String(row.path).split("/").pop() || String(row.path);
      const type = row.item_type === "episode" ? "episode" as const : row.item_type === "movie" ? "movie" as const : undefined;
      return {
        itemId,
        path: String(row.path),
        fileName,
        displayTitle: joinedDisplayTitle(row, fileName),
        reason: String(row.reason),
        type,
        href: itemId == null ? undefined : itemHref(row.item_type, itemId),
      };
    }), total, offset, limit);
  }

  setInspectState(state: { walking: boolean; pending: number; inspected: number; failed: number }): void {
    this.db
      .prepare("UPDATE inspect_state SET walking=?, pending=?, inspected=?, failed=? WHERE id=1")
      .run(state.walking ? 1 : 0, state.pending, state.inspected, state.failed);
  }

  getInspectState(): { walking: boolean; pending: number; inspected: number; failed: number } {
    const row = this.db.prepare("SELECT * FROM inspect_state WHERE id=1").get() as {
      walking: number;
      pending: number;
      inspected: number;
      failed: number;
    };
    return { walking: row.walking === 1, pending: row.pending, inspected: row.inspected, failed: row.failed };
  }

  insertJob(job: Omit<Job, "displayTitle" | "writeMode" | "promoteError" | "assignedNodeId" | "nodeId" | "startedAt" | "finishedAt"> & {
    plan: unknown;
    position?: number;
    writeMode?: "sidecar" | "direct";
    promoteError?: string | null;
    assignedNodeId?: string | null;
    finishedAt?: number | null;
  }): string {
    const position =
      job.position ??
      ((this.db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS n FROM jobs").get() as { n: number }).n);
    this.db
      .prepare(
        `INSERT INTO jobs (id, item_id, suggestion_id, status, phase, progress, error, warning, run_now, position, plan, created_at, write_mode, promote_error, assigned_node_id, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.id,
        job.itemId,
        job.suggestionId,
        job.status,
        job.phase,
        job.progress,
        job.error,
        job.warning,
        job.runNow ? 1 : 0,
        position,
        JSON.stringify(job.plan),
        job.createdAt,
        job.writeMode === "direct" ? "direct" : "sidecar",
        job.promoteError ?? null,
        job.assignedNodeId ?? null,
        jobFinishedAt(job.status, job.finishedAt, job.createdAt),
      );
    return job.id;
  }

  jobReviewPath(id: string): string {
    const row = this.db.prepare("SELECT review_path FROM jobs WHERE id = ?").get(id);
    return row && typeof row === "object" && "review_path" in row && typeof row.review_path === "string"
      ? row.review_path
      : this.getSettings().reviewPath;
  }

  updateJob(id: string, patch: Partial<{
    status: JobStatus;
    phase: JobPhase;
    progress: number;
    error: string | null;
    warning: string | null;
    runNow: boolean;
    position: number;
    promoteError: string | null;
    writeMode: "sidecar" | "direct";
    nodeId: string | null;
    startedAt: number | null;
    reviewPath: string;
    dispatchedWriteMode: "sidecar" | "direct" | null;
    sourceRevision: PlaybackFileRevision | null;
    finishedAt: number | null;
  }>): void {
    const current = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!current) return;
    const dispatched = patch.dispatchedWriteMode === undefined
      ? current.dispatched_write_mode
      : patch.dispatchedWriteMode;
    const sourceRevision = patch.sourceRevision === undefined
      ? current.source_revision
      : patch.sourceRevision == null ? null : JSON.stringify(patch.sourceRevision);
    this.db
      .prepare(
        "UPDATE jobs SET status=?, phase=?, progress=?, error=?, warning=?, run_now=?, position=?, write_mode=?, promote_error=?, node_id=?, started_at=?, dispatched_write_mode=?, source_revision=?, review_path=?, finished_at=? WHERE id=?",
      )
      .run(
        patch.status ?? current.status,
        patch.phase ?? current.phase,
        patch.progress ?? current.progress,
        patch.error === undefined ? current.error : patch.error,
        patch.warning === undefined ? current.warning : patch.warning,
        (patch.runNow ?? current.run_now === 1) ? 1 : 0,
        patch.position ?? current.position,
        patch.writeMode ?? current.write_mode ?? "sidecar",
        patch.promoteError === undefined ? current.promote_error : patch.promoteError,
        patch.nodeId === undefined ? current.node_id : patch.nodeId,
        patch.startedAt === undefined ? current.started_at : patch.startedAt,
        dispatched ?? null,
        sourceRevision ?? null,
        patch.reviewPath ?? current.review_path ?? null,
        nextJobFinishedAt(patch.status ?? String(current.status), current, patch.finishedAt),
        id,
      );
  }

  replaceWaitingJobPlan(id: string, plan: JobPlan, warning: string | null): boolean {
    const result = this.db.prepare(
      "UPDATE jobs SET plan = ?, warning = ? WHERE id = ? AND status IN ('queued', 'held', 'paused')",
    ).run(JSON.stringify(plan), warning, id);
    return result.changes === 1;
  }

  cancelWaitingJob(id: string, error: string, now = Date.now()): boolean {
    const result = this.db.prepare(
      `UPDATE jobs SET status = 'cancelled', phase = 'idle', error = ?, finished_at = ?
       WHERE id = ? AND status IN ('queued', 'held', 'paused')`,
    ).run(error, now, id);
    return result.changes === 1;
  }

  releaseJobLease(id: string): void {
    this.db.prepare("UPDATE jobs SET lease_until = NULL, lease_token = NULL WHERE id = ?").run(id);
  }

  appendJobLog(id: string, chunk: string): void {
    const row = this.db.prepare("SELECT log FROM jobs WHERE id = ?").get(id) as { log: string | null } | undefined;
    if (!row) return;
    const next = `${row.log ?? ""}${chunk}`.slice(-32_768);
    this.db.prepare("UPDATE jobs SET log = ? WHERE id = ?").run(next, id);
  }

  jobLog(id: string): string | null {
    const row = this.db.prepare("SELECT log FROM jobs WHERE id = ?").get(id) as { log: string | null } | undefined;
    return row ? (row.log ?? "") : null;
  }

  queueBatch<T>(insert: () => T): T {
    return this.db.transaction(insert)();
  }

  seriesSuggestionIds(instanceId: string, seriesId: number): Array<string | null> {
    const rows = this.db.prepare(
      `SELECT s.id FROM library_items i LEFT JOIN suggestions s ON s.item_id = i.id AND s.dismissed = 0
       WHERE i.type = 'episode' AND i.instance_id = ? AND i.arr_series_id = ? ORDER BY i.season, i.episode, i.id`,
    ).all(instanceId, seriesId) as Array<{ id: string | null }>;
    return rows.map((row) => row.id);
  }

  listJobs(statuses: JobStatus[] = []): Array<Job & { plan: JobPlan }> {
    const filter = statuses.length ? ` AND status IN (${statuses.map(() => "?").join(",")})` : "";
    return (this.db.prepare(
      `SELECT ${JOB_ROW_COLUMNS} FROM jobs WHERE queue_visible = 1${filter} ORDER BY position ASC`,
    ).all(...statuses) as Record<string, unknown>[]).map(mapJob);
  }

  queuedJobsForNode(nodeId: string) {
    return (this.db.prepare(
      `SELECT ${jobColumns("j")}, i.type AS media_type,
          CASE WHEN i.type = 'episode' THEN s.video_target ELSE i.video_target END AS target
       FROM jobs j LEFT JOIN library_items i ON i.id = j.item_id
       LEFT JOIN series_preferences s ON s.instance_id = i.instance_id AND s.arr_series_id = i.arr_series_id
       WHERE j.queue_visible = 1 AND j.status = 'queued'
       AND (j.assigned_node_id IS NULL OR j.assigned_node_id = '' OR j.assigned_node_id = ?) ORDER BY j.position`,
    ).all(nodeId) as Record<string, unknown>[]).map((row) => ({
      ...mapJob(row),
      mediaType: row.media_type === "episode" ? "episode" as const : "movie" as const,
      target: parseVideoTarget(row.target),
    }));
  }

  applyQueueWindow(inWindow: boolean): void {
    if (!inWindow) {
      this.db.prepare(
        "UPDATE jobs SET status = 'held', phase = 'held' WHERE status = 'queued' AND run_now = 0 AND queue_visible = 1",
      ).run();
    }
    this.db.prepare(
      "UPDATE jobs SET status = 'queued', phase = 'queued' WHERE status = 'held' AND (? OR run_now = 1) AND queue_visible = 1",
    ).run(inWindow ? 1 : 0);
  }

  pendingInspectionIds(): string[] {
    const rows = this.db.prepare(`SELECT i.id ${PENDING_INSPECTIONS}`).all(...MEDIA_PATTERNS) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  countInspectLeftovers(): number {
    return Number(this.db.prepare(`SELECT COUNT(*) ${PENDING_INSPECTIONS}`).pluck().get(...MEDIA_PATTERNS));
  }

  inspectionCounts(): { total: number; failed: number } {
    return this.db.prepare(
      `SELECT (SELECT COUNT(*) FROM library_items) AS total,
              (SELECT COUNT(*) FROM file_errors e WHERE ${currentFileErrorSql("e")}) AS failed`,
    ).get() as { total: number; failed: number };
  }

  jobPage(offset: number, limit: number, request?: QueueRequest): Page<Job & { plan: JobPlan; reviewStatus?: ReviewStatus }> & { queue?: QueueSummary } {
    const groups = {
      active: "j.status = 'running'",
      queued: "j.status IN ('queued','held','paused')",
      finished: "j.status IN ('succeeded','failed','cancelled')",
      failed: "j.status = 'failed'",
    };
    const counts = this.db.prepare(
      `SELECT COUNT(*) FILTER (WHERE ${groups.active}) AS active,
              COUNT(*) FILTER (WHERE ${groups.queued}) AS queued,
              COUNT(*) FILTER (WHERE ${groups.finished}) AS finished,
              COUNT(*) FILTER (WHERE j.status = 'held') AS held,
              COUNT(*) FILTER (WHERE j.status = 'paused') AS paused,
              COUNT(*) FILTER (WHERE ${groups.failed}) AS failed
       FROM jobs j WHERE j.queue_visible = 1`,
    ).get() as QueueCounts;
    const view = request === "auto"
      ? counts.active ? "active" : counts.queued ? "queued" : counts.finished ? "finished" : "active"
      : request;
    const total = view ? counts[view] : counts.active + counts.queued + counts.finished;
    const orderBy = view === "active" || view === "queued"
      ? "j.position ASC, j.id"
      : view === "finished" || view === "failed"
        ? "COALESCE(j.finished_at, j.created_at) DESC, j.id"
        : `CASE j.status
         WHEN 'running' THEN 0
         WHEN 'queued' THEN 1
         WHEN 'held' THEN 1
         WHEN 'paused' THEN 1
         ELSE 2
       END ASC,
       CASE WHEN j.status IN ('running','queued','held','paused') THEN j.position ELSE 0 END ASC,
       CASE WHEN j.status IN ('succeeded','failed','cancelled') THEN COALESCE(j.finished_at, j.created_at) ELSE 0 END DESC, j.id`;
    const rows = this.db.prepare(
      `SELECT ${jobColumns("j")}, i.type AS item_type, i.title AS item_title, i.show_title AS item_show_title,
              i.season AS item_season, i.episode AS item_episode, i.episode_title AS item_episode_title,
              (SELECT status FROM reviews WHERE job_id = j.id LIMIT 1) AS review_status
       FROM jobs j LEFT JOIN library_items i ON i.id = j.item_id
       WHERE j.queue_visible = 1 ${view ? `AND ${groups[view]}` : ""}
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`,
    ).all(limit, offset) as Record<string, unknown>[];
    const title = this.pageTitles(rows);
    return {
      ...page(rows.map((row) => {
        const itemId = String(row.item_id);
        return {
          ...mapJob(row),
          reviewStatus: row.review_status == null ? undefined : reviewStatus(row.review_status),
          displayTitle: title(row),
          href: row.item_type == null ? undefined : itemHref(row.item_type, itemId),
        };
      }), total, offset, limit),
      finishedCount: counts.finished,
      ...(view ? { queue: { view, counts } } : {}),
    };
  }

  getJob(id: string): (Job & { plan: JobPlan }) | undefined {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? mapJob(row) : undefined;
  }

  activeJobForItem(itemId: string): (Job & { plan: JobPlan }) | undefined {
    const row = this.db
      .prepare("SELECT * FROM jobs WHERE item_id = ? AND status IN ('queued','held','paused','running')")
      .get(itemId) as Record<string, unknown> | undefined;
    return row ? mapJob(row) : undefined;
  }

  activeJobForPath(path: string, instanceId: string): (Job & { plan: JobPlan }) | undefined {
    if (!path) return undefined;
    const row = this.db.prepare(
      `SELECT j.* FROM jobs j JOIN library_items i ON i.id = j.item_id
       WHERE i.path = ? AND i.instance_id = ? AND j.status IN ('queued','held','paused','running')`,
    ).get(path, instanceId) as Record<string, unknown> | undefined;
    return row ? mapJob(row) : undefined;
  }

  cancelActiveJobs(now = Date.now()): string[] {
    const cancel = this.db.transaction(() => {
      const rows = this.db.prepare(
        `SELECT j.id, j.item_id, i.type AS item_type, i.title AS item_title, i.show_title AS item_show_title,
                i.season AS item_season, i.episode AS item_episode, i.episode_title AS item_episode_title
         FROM jobs j LEFT JOIN library_items i ON i.id = j.item_id
         WHERE j.status IN ('queued','held','paused','running') ORDER BY j.position`,
      ).all() as Array<{ id: string; item_id: string }>;
      this.db.prepare(
        "UPDATE jobs SET status = 'cancelled', phase = 'idle', error = 'Cancelled.', finished_at = COALESCE(finished_at, ?) WHERE status IN ('queued','held','paused','running')",
      ).run(now);
      const history = this.db.prepare(
        "INSERT INTO history (id, item_id, outcome, bytes_saved, created_at, event_title) VALUES (?, ?, 'cancelled', 0, ?, ?)",
      );
      for (const row of rows) history.run(randomUUID(), row.item_id, now, joinedDisplayTitle(row, row.item_id));
      return rows.map((row) => row.id);
    });
    return cancel();
  }

  recoverInterruptedJobs(now = Date.now(), localNodeId = ""): number {
    const expired = this.expireLeases(now);
    const local = this.db.prepare(
      `UPDATE jobs SET status = 'queued', phase = 'queued', progress = 0,
         error = 'Recovered after Polisharr restarted.', node_id = NULL, lease_until = NULL, lease_token = NULL
       WHERE status = 'running' AND (lease_token IS NULL OR node_id = ?)`,
    ).run(localNodeId).changes;
    return expired + local;
  }

  expireLeases(now: number): number {
    return this.db.prepare(
      `UPDATE jobs SET status = 'queued', phase = 'queued', progress = 0,
         error = 'The encode node stopped. The job is waiting on that node again.',
         node_id = NULL, lease_until = NULL, lease_token = NULL
       WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until < ?`,
    ).run(now).changes;
  }

  claimLocalJob(id: string, nodeId: string, now: number): boolean {
    const result = this.db.prepare(
      `UPDATE jobs SET status = 'running', phase = 'muxing', progress = 0.05, node_id = ?,
         started_at = COALESCE(started_at, ?)
       WHERE id = ? AND status = 'queued'
         AND NOT EXISTS (SELECT 1 FROM reviews WHERE item_id = jobs.item_id)
         AND (assigned_node_id IS NULL OR assigned_node_id = '' OR assigned_node_id = ?)`,
    ).run(nodeId, now, id, nodeId);
    return result.changes === 1;
  }

  claimQueuedJobs(nodeId: string, limit: number, now: number, leaseMs: number, excludePeerNodeIds: Iterable<string> = [], excludeJobIds: ReadonlySet<string> = new Set()): Array<(Job & { plan: JobPlan; leaseToken: string })> {
    const node = this.getNode(nodeId);
    if (!node?.enabled) return [];
    const slots = Math.max(0, node.concurrency - this.runningCountOnNode(nodeId));
    limit = Math.min(limit, slots);
    if (limit <= 0) return [];
    const claim = this.db.transaction(() => {
      const claimed: Array<(Job & { plan: JobPlan; leaseToken: string })> = [];
      const takePinned = this.db.prepare(
        `UPDATE jobs SET status = 'running', phase = 'muxing', progress = 0.05, error = NULL,
           node_id = ?, lease_until = ?, lease_token = ?, started_at = COALESCE(started_at, ?)
         WHERE id = ? AND status = 'queued' AND assigned_node_id = ?
           AND NOT EXISTS (SELECT 1 FROM reviews WHERE item_id = jobs.item_id)`,
      );
      const takePool = this.db.prepare(
        `UPDATE jobs SET status = 'running', phase = 'muxing', progress = 0.05, error = NULL,
           node_id = ?, lease_until = ?, lease_token = ?, started_at = COALESCE(started_at, ?)
         WHERE id = ? AND status = 'queued' AND (assigned_node_id IS NULL OR assigned_node_id = '')
           AND NOT EXISTS (SELECT 1 FROM reviews WHERE item_id = jobs.item_id)`,
      );
      const takeOne = (id: string, stmt: typeof takePinned, assignedMatch?: string) => {
        const token = randomUUID();
        const result = assignedMatch == null
          ? takePool.run(nodeId, now + leaseMs, token, now, id)
          : stmt.run(nodeId, now + leaseMs, token, now, id, assignedMatch);
        if (result.changes !== 1) return;
        const job = this.getJob(id);
        if (job) claimed.push({ ...job, leaseToken: token });
      };
      const pinned = this.db.prepare(
        "SELECT id, plan FROM jobs WHERE status = 'queued' AND assigned_node_id = ? ORDER BY position ASC",
      ).all(nodeId) as Array<{ id: string; plan: string }>;
      for (const row of pinned) {
        if (claimed.length >= limit) break;
        if (excludeJobIds.has(row.id)) continue;
        const plan = JSON.parse(row.plan) as JobPlan;
        if (!nodeCanEncode(node, encodeNeedFromPlan("video" in plan ? plan : null))) continue;
        takeOne(row.id, takePinned, nodeId);
      }
      const remaining = limit - claimed.length;
      if (remaining <= 0) return claimed;
      const pool = this.db.prepare(
        "SELECT id, plan FROM jobs WHERE status = 'queued' AND (assigned_node_id IS NULL OR assigned_node_id = '') ORDER BY position ASC",
      ).all() as Array<{ id: string; plan: string }>;
      const capable: Array<{ id: string; need: EncodeNeed }> = [];
      for (const row of pool) {
        if (excludeJobIds.has(row.id)) continue;
        const plan = JSON.parse(row.plan) as JobPlan;
        const need = encodeNeedFromPlan("video" in plan ? plan : null);
        if (!nodeCanEncode(node, need)) continue;
        capable.push({ id: row.id, need });
      }
      const budget = this.poolSpreadBudget(nodeId, remaining, now, capable.map((row) => row.need), excludePeerNodeIds);
      const beforePool = claimed.length;
      for (const row of capable) {
        if (claimed.length - beforePool >= budget) break;
        takeOne(row.id, takePool);
      }
      return claimed;
    });
    return claim();
  }

  jobLease(id: string): { token: string | null; until: number | null; nodeId: string | null } | undefined {
    const row = this.db.prepare("SELECT lease_token, lease_until, node_id FROM jobs WHERE id = ?").get(id) as
      | { lease_token: string | null; lease_until: number | null; node_id: string | null }
      | undefined;
    if (!row) return undefined;
    return { token: row.lease_token, until: row.lease_until, nodeId: row.node_id };
  }

  leaseMatches(id: string, token: string, now: number): boolean {
    const lease = this.jobLease(id);
    return Boolean(lease?.token && lease.token === token && lease.until != null && lease.until >= now);
  }

  renewNodeLeases(nodeId: string, jobIds: string[], until: number): void {
    if (jobIds.length === 0) return;
    const stmt = this.db.prepare(
      "UPDATE jobs SET lease_until = ? WHERE id = ? AND node_id = ? AND status = 'running'",
    );
    const tx = this.db.transaction(() => {
      for (const id of jobIds) stmt.run(until, id, nodeId);
    });
    tx();
  }

  cancelledIdsForNode(nodeId: string): string[] {
    return (this.db.prepare(
      "SELECT id FROM jobs WHERE node_id = ? AND status = 'cancelled'",
    ).all(nodeId) as Array<{ id: string }>).map((row) => row.id);
  }

  runningJobCountOnNode(nodeId: string): number {
    return Number((this.db.prepare(
      "SELECT COUNT(*) AS n FROM jobs WHERE node_id = ? AND status = 'running'",
    ).get(nodeId) as { n: number }).n);
  }

  runningPreviewCountOnNode(nodeId: string): number {
    return Number((this.db.prepare(
      "SELECT COUNT(*) AS n FROM preview_tasks WHERE node_id = ? AND status = 'running'",
    ).get(nodeId) as { n: number }).n);
  }

  runningPreviewCount(): number {
    return Number((this.db.prepare(
      "SELECT COUNT(*) AS n FROM preview_tasks WHERE status = 'running'",
    ).get() as { n: number }).n);
  }

  queuedPreviewCount(): number {
    return Number((this.db.prepare(
      "SELECT COUNT(*) AS n FROM preview_tasks WHERE status = 'queued'",
    ).get() as { n: number }).n);
  }

  runningCountOnNode(nodeId: string): number {
    // A preview pair consumes one ordinary encode slot.
    return this.runningJobCountOnNode(nodeId) + this.runningPreviewCountOnNode(nodeId);
  }

  busyCountOnNode(nodeId: string): number {
    return Number((this.db.prepare(
      `SELECT COUNT(*) AS n FROM jobs WHERE
         (status = 'running' AND node_id = ?)
         OR (status IN ('queued', 'held', 'paused') AND assigned_node_id = ?)`,
    ).get(nodeId, nodeId) as { n: number }).n) + this.runningPreviewCountOnNode(nodeId);
  }

  poolSpreadBudget(nodeId: string, freeSlots: number, now: number, needs: EncodeNeed[], excludePeerNodeIds: Iterable<string> = []): number {
    return poolSpreadLimit(freeSlots, needs.length, this.peerCapableFreeSlots(nodeId, needs, now, excludePeerNodeIds));
  }

  peerCapableFreeSlots(claimantId: string, needs: EncodeNeed[], now: number, excludePeerNodeIds: Iterable<string> = []): number {
    if (needs.length === 0) return 0;
    const excluded = new Set(excludePeerNodeIds);
    let total = 0;
    for (const peer of this.listNodes()) {
      if (peer.id === claimantId || excluded.has(peer.id) || !peer.enabled || !nodeIsOnline(peer.lastSeen, now)) continue;
      const free = Math.max(0, peer.concurrency - this.runningCountOnNode(peer.id));
      if (free <= 0) continue;
      if (!needs.some((need) => nodeCanEncode(peer, need))) continue;
      total += free;
    }
    return total;
  }

  setJobAssignedNode(id: string, nodeId: string | null): void {
    this.db.prepare("UPDATE jobs SET assigned_node_id = ? WHERE id = ?").run(nodeId, id);
  }

  removeFinishedJob(id: string): "removed" | "active" | "missing" {
    const row = this.db.prepare("SELECT status FROM jobs WHERE id = ?").get(id) as { status: JobStatus } | undefined;
    if (!row) return "missing";
    if (row.status === "queued" || row.status === "held" || row.status === "paused" || row.status === "running") {
      return "active";
    }
    this.db.prepare("UPDATE jobs SET queue_visible = 0 WHERE id = ?").run(id);
    return "removed";
  }

  clearFinishedJobs(): number {
    return this.db.prepare(
      "UPDATE jobs SET queue_visible = 0 WHERE queue_visible = 1 AND status IN ('succeeded','failed','cancelled')",
    ).run().changes;
  }

  finishJobWithReview(row: ReviewItem, flaggedAt: number | null): void {
    this.db.transaction(() => {
      this.insertReview(row);
      if (flaggedAt != null) this.addReviewHistory(row, "flagged", 0, flaggedAt);
      this.updateJob(row.jobId, { status: "succeeded", phase: "idle", progress: 1 });
      this.releaseJobLease(row.jobId);
    })();
  }

  insertReview(row: ReviewItem): void {
    this.db
      .prepare(
        `INSERT INTO reviews (
           id, job_id, item_id, status, flagged, flag_reason, source_path, sidecar_path, compare, error,
           intent_origin, intent_requested_at, source_revision, sidecar_revision, wait_reason, mutation_started
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.jobId,
        row.itemId,
        row.status,
        row.flagged ? 1 : 0,
        row.flagReason,
        row.sourcePath,
        row.sidecarPath,
        JSON.stringify({
          source: row.source,
          sidecar: row.sidecar,
          nodeName: row.nodeName ?? null,
          encodeApi: row.encodeApi ?? null,
          gpuName: row.gpuName ?? null,
          encodeMs: row.encodeMs ?? null,
          stageMs: row.stageMs,
        }),
        row.error,
        row.intentOrigin ?? null,
        row.intentRequestedAt ?? null,
        row.sourceRevision ? JSON.stringify(row.sourceRevision) : null,
        row.sidecarRevision ? JSON.stringify(row.sidecarRevision) : null,
        row.waitReason ?? null,
        row.mutationStarted ? 1 : 0,
      );
  }

  listReviews(): ReviewItem[] {
    return (this.db.prepare("SELECT * FROM reviews").all() as Record<string, unknown>[]).map(mapReview);
  }

  reviewPage(offset: number, limit: number): Page<ReviewItem & { href?: string }> {
    const total = Number((this.db.prepare("SELECT COUNT(*) AS n FROM reviews").get() as { n: number }).n);
    const rows = this.db.prepare(
      `SELECT r.*, i.type AS item_type, i.title AS item_title, i.show_title AS item_show_title,
              i.season AS item_season, i.episode AS item_episode, i.episode_title AS item_episode_title
       FROM reviews r LEFT JOIN library_items i ON i.id = r.item_id
       ORDER BY r.id LIMIT ? OFFSET ?`,
    ).all(limit, offset) as Record<string, unknown>[];
    const title = this.pageTitles(rows);
    return {
      ...page(rows.map((row) => ({
        ...mapReview(row),
        displayTitle: title(row),
        href: row.item_type ? itemHref(row.item_type, String(row.item_id)) : undefined,
      })), total, offset, limit),
      pendingCount: this.pendingReviewCount(),
      waitingCount: this.reviewCountByStatus("waiting"),
      keepingCount: this.reviewCountByStatus("keeping"),
    };
  }

  pendingReviewIds(): string[] {
    return (this.db.prepare("SELECT id FROM reviews WHERE status = 'pending'").all() as Array<{ id: string }>).map((row) => row.id);
  }

  waitingReviewIds(): string[] {
    return (this.db.prepare(
      "SELECT id FROM reviews WHERE status = 'waiting' ORDER BY COALESCE(intent_requested_at, 0) ASC, id",
    ).all() as Array<{ id: string }>).map((row) => row.id);
  }

  pendingReviewCount(): number {
    return this.reviewCountByStatus("pending");
  }

  reviewAlertSummary(): { count: number; flagged: number } {
    const row = this.db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS count,
              COALESCE(SUM(CASE WHEN status = 'pending' AND flagged = 1 THEN 1 ELSE 0 END), 0) AS flagged
       FROM reviews`,
    ).get() as { count: number; flagged: number };
    return { count: Number(row.count), flagged: Number(row.flagged) };
  }

  loadAlertState(): AlertState {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'alert_state'").get() as { value: string } | undefined;
    if (!row) return defaultAlertState();
    try {
      return parseAlertState(JSON.parse(row.value));
    } catch {
      return defaultAlertState();
    }
  }

  saveAlertState(state: AlertState): void {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('alert_state', ?)").run(JSON.stringify(state));
  }

  alertWebhookCipher(which: "url" | "token" | "smtp" | "discord"): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(alertSecretKey(which)) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setAlertWebhookCipher(which: "url" | "token" | "smtp" | "discord", packed: string | null): void {
    const key = alertSecretKey(which);
    if (!packed) {
      this.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
      return;
    }
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, packed);
  }

  reviewCountByStatus(status: ReviewStatus): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE status = ?").get(status) as { n: number }).n);
  }

  getReview(id: string): ReviewItem | undefined {
    const row = this.db.prepare("SELECT * FROM reviews WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? mapReview(row) : undefined;
  }

  getReviewForJob(jobId: string): ReviewItem | undefined {
    const row = this.db.prepare("SELECT * FROM reviews WHERE job_id = ?").get(jobId) as Record<string, unknown> | undefined;
    return row ? mapReview(row) : undefined;
  }

  pendingReviewForItem(itemId: string): ReviewItem | undefined {
    const row = this.db.prepare("SELECT * FROM reviews WHERE item_id = ?").get(itemId) as Record<string, unknown> | undefined;
    return row ? mapReview(row) : undefined;
  }

  pendingReviewForPath(path: string, instanceId: string): ReviewItem | undefined {
    if (!path) return undefined;
    const row = this.db.prepare(
      `SELECT r.* FROM reviews r JOIN library_items i ON i.id = r.item_id
       WHERE i.path = ? AND i.instance_id = ?`,
    ).get(path, instanceId) as Record<string, unknown> | undefined;
    return row ? mapReview(row) : undefined;
  }

  reviewsForSidecarPath(sidecarPath: string): ReviewItem[] {
    if (!sidecarPath) return [];
    return (this.db.prepare("SELECT * FROM reviews WHERE sidecar_path = ?").all(sidecarPath) as Record<string, unknown>[]).map(mapReview);
  }

  updateReview(id: string, patch: Partial<{
    status: ReviewStatus;
    error: string | null;
    intentOrigin: ReplacementOrigin | null;
    intentRequestedAt: number | null;
    waitReason: string | null;
    sourceRevision: PlaybackFileRevision | null;
    sidecarRevision: PlaybackFileRevision | null;
    mutationStarted: boolean;
  }>): void {
    const current = this.getReview(id);
    if (!current) return;
    const origin = patch.intentOrigin === undefined ? current.intentOrigin ?? null : patch.intentOrigin;
    const requestedAt = patch.intentRequestedAt === undefined ? current.intentRequestedAt ?? null : patch.intentRequestedAt;
    const waitReason = patch.waitReason === undefined ? current.waitReason ?? null : patch.waitReason;
    const sourceRevision = patch.sourceRevision === undefined
      ? current.sourceRevision ?? null
      : patch.sourceRevision;
    const sidecarRevision = patch.sidecarRevision === undefined
      ? current.sidecarRevision ?? null
      : patch.sidecarRevision;
    this.db
      .prepare(
        `UPDATE reviews SET status=?, error=?, intent_origin=?, intent_requested_at=?, wait_reason=?,
           source_revision=?, sidecar_revision=?, mutation_started=? WHERE id=?`,
      )
      .run(
        patch.status ?? current.status,
        patch.error === undefined ? current.error : patch.error,
        origin,
        requestedAt,
        waitReason,
        sourceRevision ? JSON.stringify(sourceRevision) : null,
        sidecarRevision ? JSON.stringify(sidecarRevision) : null,
        (patch.mutationStarted ?? current.mutationStarted) ? 1 : 0,
        id,
      );
  }

  clearReplacementIntent(id: string): void {
    this.updateReview(id, {
      status: "pending",
      intentOrigin: null,
      intentRequestedAt: null,
      waitReason: null,
      mutationStarted: false,
    });
  }

  clearWaitingIntent(id: string): boolean {
    const result = this.db.prepare(
      `UPDATE reviews SET status = 'pending', intent_origin = NULL, intent_requested_at = NULL,
         wait_reason = NULL, mutation_started = 0, error = NULL
       WHERE id = ? AND status = 'waiting' AND mutation_started = 0`,
    ).run(id);
    return result.changes === 1;
  }

  recordKeepCopy(id: string, revision: PlaybackFileRevision): void {
    this.db.prepare("UPDATE reviews SET copy_revision = ? WHERE id = ?").run(JSON.stringify(revision), id);
  }

  keepCopyRevision(id: string): PlaybackFileRevision | null {
    const row = this.db.prepare("SELECT copy_revision FROM reviews WHERE id = ?").get(id);
    return row && typeof row === "object" && "copy_revision" in row ? parseFileRevision(row.copy_revision) : null;
  }

  claimReplacementMutation(id: string): boolean {
    const result = this.db.prepare(
      `UPDATE reviews SET status = 'keeping', mutation_started = 1, copy_revision = NULL, error = NULL
       WHERE id = ? AND mutation_started = 0 AND status IN ('waiting', 'keeping')`,
    ).run(id);
    return result.changes === 1;
  }

  claimReviewDiscard(id: string): ReviewItem | undefined {
    return this.db.transaction(() => {
      const current = this.getReview(id);
      if (!current) return undefined;
      const result = this.db.prepare(
        `UPDATE reviews SET status = 'discarding', intent_origin = NULL, intent_requested_at = NULL,
           wait_reason = NULL, mutation_started = 0
         WHERE id = ? AND mutation_started = 0 AND status IN ('pending', 'waiting')`,
      ).run(id);
      if (result.changes !== 1) return undefined;
      return current;
    })();
  }

  deleteReview(id: string): void {
    this.db.prepare("DELETE FROM reviews WHERE id = ?").run(id);
  }

  finishKeepHistory(id: string, times: StageTimes, warning: string | null): void {
    this.db.prepare("UPDATE history SET comparison=json_set(comparison, '$.stageMs', json(?), '$.warning', ?) WHERE id=?")
      .run(JSON.stringify(times), warning, id);
  }

  recordKeptEvent(review: ReviewItem, bytesSaved: number, now: number): string | undefined {
    return this.db.transaction(() => {
      const result = this.db.prepare(
        "INSERT OR IGNORE INTO kept_events (sidecar_path, review_id, item_id, bytes_saved, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(review.sidecarPath, review.id, review.itemId, bytesSaved, now);
      if (result.changes === 1) return this.addReviewHistory(review, "kept", bytesSaved, now);
    })();
  }

  recordDiscard(review: ReviewItem, now: number): void {
    this.db.transaction(() => {
      this.deleteReview(review.id);
      this.addReviewHistory(review, "discarded", 0, now);
    })();
  }

  private addReviewHistory(review: ReviewItem, outcome: "kept" | "discarded" | "flagged", saved: number, now: number): string {
    return this.addHistory(review.itemId, outcome, saved, now, {
      comparison: {
        before: review.source,
        after: review.sidecar,
        intentOrigin: review.intentOrigin,
        nodeName: review.nodeName,
        encodeMs: review.encodeMs,
        stageMs: review.stageMs,
        flagReason: review.flagReason,
      },
    });
  }

  addHistory(itemId: string, outcome: ActivityOutcome, bytesSaved: number, now = Date.now(),
    details: Pick<HistoryRow, "comparison" | "error"> & { title?: string } = {}): string {
    const id = randomUUID();
    const title = details.title ?? this.fileDisplayTitle(itemId);
    this.db.prepare(
      `INSERT INTO history (id, item_id, outcome, bytes_saved, created_at, event_title, comparison, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, itemId, outcome, bytesSaved, now, title ?? null,
      details.comparison ? JSON.stringify(details.comparison) : null, details.error ?? null);
    return id;
  }

  listHistory(): HistoryRow[] {
    return this.historyPage(0, -1).items;
  }

  historyPage(offset: number, limit: number, filters: {
    outcome?: ActivityOutcome; query?: string; summary?: boolean; range?: { from: number; until: number };
  } = {}): Page<HistoryRow> {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (filters.range) {
      conditions.push("h.created_at >= ? AND h.created_at < ?");
      params.push(filters.range.from, filters.range.until);
    }
    if (filters.outcome) {
      conditions.push("h.outcome = ?");
      params.push(filters.outcome);
    }
    if (filters.query) {
      conditions.push(`NOT EXISTS (SELECT 1 FROM json_each(?) t WHERE instr(
        COALESCE(search_fold(h.event_title), i.search_text, search_fold(h.item_id)), t.value) = 0)`);
      params.push(JSON.stringify(tokenize(filters.query)));
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const join = "LEFT JOIN library_items i ON i.id = h.item_id";
    const total = Number((this.db.prepare(
      `SELECT COUNT(*) AS n FROM history h ${filters.query ? join : ""} ${where}`,
    ).get(...params) as { n: number }).n);
    const rows = this.db.prepare(
      `SELECT h.id, h.item_id, h.outcome, h.bytes_saved, h.created_at, h.event_title,
              ${filters.summary ? "" : "h.comparison, h.error,"}
              i.type AS item_type, i.title AS item_title, i.show_title AS item_show_title,
              i.season AS item_season, i.episode AS item_episode, i.episode_title AS item_episode_title
       FROM history h ${join} ${where}
       ORDER BY h.created_at DESC, h.id LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as Record<string, unknown>[];
    const legacy = filters.summary ? [] : rows.filter((row) => row.outcome === "kept" && row.comparison == null);
    const recovered = this.recoverKeptSizes(legacy.map((row) => String(row.id)));
    return page(rows.map((row) => {
      const itemId = String(row.item_id);
      return {
        id: String(row.id),
        itemId,
        recovered: recovered.get(String(row.id)),
        displayTitle: row.event_title == null ? joinedDisplayTitle(row, itemId) : String(row.event_title),
        outcome: activityOutcome(row.outcome),
        bytesSaved: Number(row.bytes_saved),
        createdAt: Number(row.created_at),
        href: row.item_type == null ? undefined : itemHref(row.item_type, itemId),
        comparison: row.comparison == null ? undefined : JSON.parse(String(row.comparison)) as HistoryRow["comparison"],
        error: row.error == null ? undefined : String(row.error),
      };
    }), total, offset, limit);
  }

  private recoverKeptSizes(ids: string[]): Map<string, RecoveredSizes> {
    const recovered = new Map<string, RecoveredSizes>();
    if (!ids.length) return recovered;

    // Older releases wrote the two rows a few milliseconds apart and named each
    // copy <title>-<job UUID>.mkv. Check uniqueness beyond the current page.
    const candidates = this.db.prepare(`
      SELECT h.id, h.bytes_saved, j.source_revision
      FROM history h
      JOIN kept_events k ON k.item_id = h.item_id AND k.bytes_saved = h.bytes_saved
        AND k.created_at BETWEEN h.created_at - 1000 AND h.created_at
      JOIN jobs j ON j.id = substr(k.sidecar_path, -40, 36) AND j.item_id = k.item_id
        AND substr(k.sidecar_path, -41) = '-' || j.id || '.mkv' AND j.status = 'succeeded'
      WHERE h.id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM kept_events other WHERE other.item_id = h.item_id
          AND other.bytes_saved = h.bytes_saved AND other.created_at BETWEEN h.created_at - 1000 AND h.created_at
          AND other.sidecar_path != k.sidecar_path)
        AND NOT EXISTS (SELECT 1 FROM history other WHERE other.item_id = k.item_id AND other.outcome = 'kept'
          AND other.bytes_saved = k.bytes_saved AND other.created_at BETWEEN k.created_at AND k.created_at + 1000
          AND other.id != h.id)
    `).all(JSON.stringify(ids)) as Array<{ id: string; bytes_saved: number; source_revision: string | null }>;
    for (const row of candidates) {
      const source = parseFileRevision(row.source_revision);
      if (!source || !isTrustedRevision(source) || source.sizeBytes == null) continue;
      const beforeBytes = source.sizeBytes;
      const saved = row.bytes_saved;
      if (!Number.isSafeInteger(beforeBytes) || !Number.isSafeInteger(saved) || saved < 0 || saved >= beforeBytes) continue;
      // Legacy savings stopped at zero, even when the replacement grew.
      recovered.set(row.id, {
        beforeBytes,
        afterBytes: saved > 0 ? beforeBytes - saved : undefined,
        beforeContainer: MEDIA_FILE_SUFFIXES.find((suffix) => source.canonicalPath.toLowerCase().endsWith(suffix))?.slice(1).toUpperCase(),
        afterContainer: "MKV",
      });
    }
    return recovered;
  }

  activityWindow(now = Date.now()): { savingsByWeek: ActivityWeek[]; activityByDay: ActivityDay[]; outcomes: ActivityOutcomes } {
    const current = mondayStartUtc(now);
    const first = current - 11 * WEEK_MS;
    const today = Math.floor(now / DAY_MS) * DAY_MS;
    const weeks = Array.from({ length: 12 }, (_, index) => ({
      weekStart: first + index * WEEK_MS, bytesSaved: 0, files: 0,
    }));
    const days = Array.from({ length: 30 }, (_, index) => ({
      dayStart: today - (29 - index) * DAY_MS, bytesSaved: 0, outcomes: emptyOutcomes(),
    }));
    const rows = this.db.prepare(
      `SELECT CAST(created_at / ? AS INTEGER) AS day, outcome, COUNT(*) AS n, SUM(bytes_saved) AS saved
       FROM history WHERE created_at BETWEEN ? AND ? GROUP BY day, outcome`,
    ).all(DAY_MS, first, now) as Array<{ day: number; outcome: unknown; n: number; saved: number }>;
    const outcomes = emptyOutcomes();
    for (const row of rows) {
      const time = row.day * DAY_MS;
      const day = days[29 - (today - time) / DAY_MS];
      const week = weeks[Math.floor((time - first) / WEEK_MS)];
      const outcome = activityOutcome(row.outcome);
      outcomes[outcome] += row.n;
      if (day) day.outcomes[outcome] += row.n;
      if (outcome !== "kept") continue;
      if (day) day.bytesSaved += row.saved;
      week.bytesSaved += row.saved;
      week.files += row.n;
    }
    return { savingsByWeek: weeks, activityByDay: days, outcomes };
  }

  workSummary(): {
    suggestions: number;
    movieSuggestions: number;
    seriesSuggestions: number;
    queued: number;
    queueActive: number;
    review: number;
    errors: number;
    failed: number;
    running: (Job & { plan: JobPlan }) | null;
  } {
    const counts = this.db.prepare(
      `SELECT
         (SELECT COUNT(*) FROM suggestions WHERE dismissed = 0) AS suggestions,
         (SELECT COUNT(*) FROM suggestions s JOIN library_items i ON i.id = s.item_id WHERE s.dismissed = 0 AND i.type = 'movie') AS movie_suggestions,
         (SELECT COUNT(*) FROM suggestions s JOIN library_items i ON i.id = s.item_id WHERE s.dismissed = 0 AND i.type = 'episode') AS series_suggestions,
         (SELECT COUNT(*) FROM jobs WHERE queue_visible = 1 AND status IN ('queued', 'held')) AS queued,
         (SELECT COUNT(*) FROM jobs WHERE queue_visible = 1 AND status IN ('queued', 'held', 'paused', 'running')) AS queue_active,
         (SELECT COUNT(*) FROM reviews) AS review,
         (SELECT COUNT(*) FROM file_errors e WHERE ${currentFileErrorSql("e")}) AS errors,
         (SELECT COUNT(*) FROM jobs WHERE queue_visible = 1 AND status = 'failed') AS failed`,
    ).get() as Record<string, number>;
    const row = this.db.prepare(
      `SELECT ${jobColumns("j")}, i.type AS item_type, i.title AS item_title, i.show_title AS item_show_title,
              i.season AS item_season, i.episode AS item_episode, i.episode_title AS item_episode_title
       FROM jobs j LEFT JOIN library_items i ON i.id = j.item_id
       WHERE j.queue_visible = 1 AND j.status = 'running' ORDER BY j.position LIMIT 1`,
    ).get() as Record<string, unknown> | undefined;
    return {
      suggestions: Number(counts.suggestions),
      movieSuggestions: Number(counts.movie_suggestions),
      seriesSuggestions: Number(counts.series_suggestions),
      queued: Number(counts.queued),
      queueActive: Number(counts.queue_active),
      review: Number(counts.review),
      errors: Number(counts.errors),
      failed: Number(counts.failed),
      running: row ? { ...mapJob(row), displayTitle: this.fileDisplayTitle(String(row.item_id)) ?? joinedDisplayTitle(row, String(row.item_id)) } : null,
    };
  }

  nodeActivity(): Array<{
    id: string;
    name: string;
    lastSeen: number;
    enabled: boolean;
    concurrency: number;
    running: number;
    waiting: number;
    jobs: Array<{ id: string; title: string; phase: JobPhase; progress: number; href?: string }>;
  }> {
    const nodes = this.listNodes();
    const jobs = this.db.prepare(
      `SELECT id, item_id, node_id, phase, progress FROM jobs
       WHERE queue_visible = 1 AND status = 'running' ORDER BY position`,
    ).all() as Array<{ id: string; item_id: string; node_id: string; phase: JobPhase; progress: number }>;
    const files = this.fileTitles(jobs.map((row) => row.item_id));
    const counts = this.db.prepare(
      `SELECT assigned_node_id, count(*) AS n FROM jobs
       WHERE queue_visible = 1 AND status IN ('queued','held','paused') GROUP BY assigned_node_id`,
    ).all() as Array<{ assigned_node_id: string; n: number }>;
    const waitingByNode = new Map(counts.map((row) => [row.assigned_node_id, row.n]));
    return nodes.map((node) => {
      const runningJobs = jobs.filter((job) => job.node_id === node.id);
      const waiting = waitingByNode.get(node.id) ?? 0;
      return {
        id: node.id,
        name: node.name,
        lastSeen: node.lastSeen,
        enabled: node.enabled,
        concurrency: node.concurrency,
        running: runningJobs.length,
        waiting,
        jobs: runningJobs.map((job) => {
          const titles = files.get(job.item_id) ?? [];
          const item = titles.find((row) => row.id === job.item_id);
          return {
            id: job.id,
            title: displayTitleForFile(titles),
            phase: job.phase,
            progress: job.progress,
            href: item ? itemHref(item.type, item.id) : undefined,
          };
        }),
      };
    });
  }

  savings(): { filesOptimized: number; spaceSavedBytes: number } {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes_saved), 0) AS b FROM history WHERE outcome = 'kept'")
      .get() as { n: number; b: number };
    return { filesOptimized: row.n, spaceSavedBytes: row.b };
  }

  addExclusion(kind: ExclusionKind, value: string): string {
    const id = randomUUID();
    this.db.prepare("INSERT INTO exclusions (id, kind, value) VALUES (?, ?, ?)").run(id, kind, value);
    return id;
  }

  listExclusions(): Array<{ id: string; kind: ExclusionKind; value: string }> {
    return this.db.prepare("SELECT * FROM exclusions").all() as Array<{ id: string; kind: ExclusionKind; value: string }>;
  }

  deleteExclusion(id: string): void {
    this.db.prepare("DELETE FROM exclusions WHERE id = ?").run(id);
  }

  widgetKeyHash(): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'widget'").get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  setWidgetKeyHash(hash: string): void {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('widget', ?)").run(hash);
  }

  webhookTokenHash(): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'webhook'").get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  setWebhookTokenHash(hash: string): void {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('webhook', ?)").run(hash);
  }

  clusterTokenHash(): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'cluster'").get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  mcpTokenHash(): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'mcp'").get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMcpTokenHash(hash: string): void {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('mcp', ?)").run(hash);
  }

  setClusterTokenHash(hash: string): void {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('cluster', ?)").run(hash);
  }

  localNodeId(): string {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'local_node_id'").get() as { value: string } | undefined;
    if (row?.value) return row.value;
    const id = randomUUID();
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('local_node_id', ?)").run(id);
    return id;
  }

  upsertNode(node: ClusterNode): void {
    this.db.prepare(
      `INSERT INTO nodes (id, name, role, last_seen, hardware, concurrency, enabled, version, current_job_id, preview, ffmpeg_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         role = excluded.role,
         last_seen = excluded.last_seen,
         hardware = excluded.hardware,
         concurrency = excluded.concurrency,
         enabled = excluded.enabled,
         version = excluded.version,
         current_job_id = excluded.current_job_id,
         preview = excluded.preview,
         ffmpeg_version = excluded.ffmpeg_version`,
    ).run(
      node.id,
      node.name,
      node.role,
      node.lastSeen,
      JSON.stringify(node.hardware),
      node.concurrency,
      node.enabled ? 1 : 0,
      node.version,
      node.currentJobId,
      node.preview == null ? null : JSON.stringify(node.preview),
      node.ffmpegVersion ?? "",
    );
  }

  getNode(id: string): ClusterNode | undefined {
    const row = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? mapNode(row) : undefined;
  }

  listNodes(): ClusterNode[] {
    return (this.db.prepare("SELECT * FROM nodes ORDER BY name ASC").all() as Record<string, unknown>[]).map(mapNode);
  }

  deleteNode(id: string): void {
    this.db.prepare("DELETE FROM nodes WHERE id = ?").run(id);
  }

  lastAdmissionKind(nodeId: string): PreviewAdmissionKind | null {
    const row = this.db.prepare("SELECT last_kind FROM node_admission WHERE node_id = ?").get(nodeId) as
      | { last_kind: string }
      | undefined;
    if (row?.last_kind === "optimize" || row?.last_kind === "preview") return row.last_kind;
    return null;
  }

  recordAdmissionKind(nodeId: string, kind: PreviewAdmissionKind, now: number): void {
    this.db.prepare(
      `INSERT INTO node_admission (node_id, last_kind, at) VALUES (?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET last_kind = excluded.last_kind, at = excluded.at`,
    ).run(nodeId, kind, now);
  }

  insertPreviewTask(row: {
    id: string;
    reviewId: string;
    status?: PreviewTaskStatus;
    waitReason?: PreviewWaitReason | null;
    error?: string | null;
    request: PreviewRequest;
    sourceRevision?: PlaybackFileRevision | null;
    sidecarRevision?: PlaybackFileRevision | null;
    cacheKey?: string | null;
    artifact?: PreviewArtifact | null;
    bytes?: number;
    expiresAt?: number | null;
    lastUsedAt?: number | null;
    createdAt: number;
  }): void {
    this.db.prepare(
      `INSERT INTO preview_tasks (
         id, review_id, status, wait_reason, node_id, lease_token, lease_until, publication_allowed,
         error, request, source_revision, sidecar_revision, created_at, started_at, updated_at,
         cache_key, bytes, expires_at, last_used_at, artifact
       ) VALUES (?, ?, ?, ?, NULL, NULL, NULL, 1, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.reviewId,
      row.status ?? "queued",
      row.waitReason ?? null,
      row.error ?? null,
      JSON.stringify(row.request),
      row.sourceRevision ? JSON.stringify(row.sourceRevision) : null,
      row.sidecarRevision ? JSON.stringify(row.sidecarRevision) : null,
      row.createdAt,
      row.createdAt,
      row.cacheKey ?? null,
      row.bytes ?? 0,
      row.expiresAt ?? null,
      row.lastUsedAt ?? null,
      row.artifact ? JSON.stringify(row.artifact) : null,
    );
  }

  getPreviewTask(id: string): PreviewTask | undefined {
    const row = this.db.prepare("SELECT * FROM preview_tasks WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? mapPreviewTask(row) : undefined;
  }

  listPreviewTasks(reviewId?: string): PreviewTask[] {
    const rows = reviewId
      ? this.db.prepare("SELECT * FROM preview_tasks WHERE review_id = ? ORDER BY created_at ASC").all(reviewId)
      : this.db.prepare("SELECT * FROM preview_tasks ORDER BY created_at ASC").all();
    return (rows as Record<string, unknown>[]).map(mapPreviewTask);
  }

  queuedPreviewTasks(): PreviewTask[] {
    return (this.db.prepare(
      "SELECT * FROM preview_tasks WHERE status = 'queued' ORDER BY created_at ASC, id ASC",
    ).all() as Record<string, unknown>[]).map(mapPreviewTask);
  }

  updatePreviewTask(id: string, patch: Partial<{
    status: PreviewTaskStatus;
    waitReason: PreviewWaitReason | null;
    nodeId: string | null;
    leaseToken: string | null;
    leaseUntil: number | null;
    publicationAllowed: boolean;
    error: string | null;
    startedAt: number | null;
    updatedAt: number;
    cacheKey: string | null;
    bytes: number;
    expiresAt: number | null;
    lastUsedAt: number | null;
    artifact: PreviewArtifact | null;
  }>): void {
    const current = this.getPreviewTask(id);
    if (!current) return;
    this.db.prepare(
      `UPDATE preview_tasks SET status=?, wait_reason=?, node_id=?, lease_token=?, lease_until=?,
         publication_allowed=?, error=?, started_at=?, updated_at=?, cache_key=?, bytes=?, expires_at=?,
         last_used_at=?, artifact=? WHERE id=?`,
    ).run(
      patch.status ?? current.status,
      patch.waitReason === undefined ? current.waitReason : patch.waitReason,
      patch.nodeId === undefined ? current.nodeId : patch.nodeId,
      patch.leaseToken === undefined ? current.leaseToken : patch.leaseToken,
      patch.leaseUntil === undefined ? current.leaseUntil : patch.leaseUntil,
      (patch.publicationAllowed ?? current.publicationAllowed) ? 1 : 0,
      patch.error === undefined ? current.error : patch.error,
      patch.startedAt === undefined ? current.startedAt : patch.startedAt,
      patch.updatedAt ?? current.updatedAt,
      patch.cacheKey === undefined ? current.cacheKey : patch.cacheKey,
      patch.bytes === undefined ? current.bytes : patch.bytes,
      patch.expiresAt === undefined ? current.expiresAt : patch.expiresAt,
      patch.lastUsedAt === undefined ? current.lastUsedAt : patch.lastUsedAt,
      (patch.artifact === undefined ? current.artifact : patch.artifact)
        ? JSON.stringify(patch.artifact === undefined ? current.artifact : patch.artifact)
        : null,
      id,
    );
  }

  findReusablePreview(reviewId: string, cacheKey: string): PreviewTask | undefined {
    const row = this.db.prepare(
      `SELECT * FROM preview_tasks
       WHERE review_id = ? AND cache_key = ? AND status IN ('queued', 'running', 'ready')
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    ).get(reviewId, cacheKey) as Record<string, unknown> | undefined;
    return row ? mapPreviewTask(row) : undefined;
  }

  readyPreviewTasks(): PreviewTask[] {
    return (this.db.prepare(
      "SELECT * FROM preview_tasks WHERE status = 'ready' ORDER BY last_used_at ASC, created_at ASC, id ASC",
    ).all() as Record<string, unknown>[]).map(mapPreviewTask);
  }

  previewCacheBytes(): number {
    return Number((this.db.prepare(
      "SELECT COALESCE(SUM(bytes), 0) AS n FROM preview_tasks WHERE bytes > 0",
    ).get() as { n: number }).n);
  }

  recoverInterruptedPreviews(): string[] {
    const rows = this.db.prepare(
      "SELECT id FROM preview_tasks WHERE status = 'running'",
    ).all() as Array<{ id: string }>;
    this.db.prepare(
      `UPDATE preview_tasks SET status = 'queued', wait_reason = NULL, node_id = NULL, lease_token = NULL,
         lease_until = NULL, error = NULL, expires_at = NULL
       WHERE status = 'running'`,
    ).run();
    const release = this.db.prepare("DELETE FROM preview_reservations WHERE task_id = ?");
    const tx = this.db.transaction(() => {
      for (const row of rows) release.run(row.id);
    });
    tx();
    return rows.map((row) => row.id);
  }

  previewLeaseMatches(id: string, token: string): boolean {
    const task = this.getPreviewTask(id);
    return Boolean(task?.leaseToken && token && task.leaseToken === token);
  }

  renewPreviewLeases(nodeId: string, taskIds: string[], until: number): void {
    if (taskIds.length === 0) return;
    const stmt = this.db.prepare(
      "UPDATE preview_tasks SET lease_until = ?, updated_at = ? WHERE id = ? AND node_id = ? AND status = 'running'",
    );
    const tx = this.db.transaction(() => {
      for (const id of taskIds) stmt.run(until, until, id, nodeId);
    });
    tx();
  }

  cancelledPreviewIdsForNode(nodeId: string): string[] {
    return (this.db.prepare(
      "SELECT id FROM preview_tasks WHERE node_id = ? AND status = 'cancelled'",
    ).all(nodeId) as Array<{ id: string }>).map((row) => row.id);
  }

  expirePreviewLeases(now: number): string[] {
    const expired = this.db.prepare(
      "SELECT id FROM preview_tasks WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until < ?",
    ).all(now) as Array<{ id: string }>;
    // Free the slot and drop the token, but keep lease_until and reservations until the master margin.
    const fail = this.db.prepare(
      `UPDATE preview_tasks SET status = 'failed', error = 'The preview node stopped.',
         lease_token = NULL, wait_reason = NULL, updated_at = ?
       WHERE id = ? AND status = 'running'`,
    );
    const stale = this.db.prepare(
      `SELECT DISTINCT r.task_id AS id
       FROM preview_reservations r
       JOIN preview_tasks t ON t.id = r.task_id
       WHERE t.lease_until IS NOT NULL AND t.lease_until < ?`,
    ).all(now - PREVIEW_LEASE_SAFETY_MARGIN_MS) as Array<{ id: string }>;
    const release = this.db.prepare("DELETE FROM preview_reservations WHERE task_id = ?");
    const tx = this.db.transaction(() => {
      for (const row of expired) fail.run(now, row.id);
      for (const row of stale) release.run(row.id);
    });
    tx();
    return expired.map((row) => row.id);
  }

  claimQueuedPreview(
    nodeId: string,
    now: number,
    leaseMs: number,
    paths: { sourcePath: string; sidecarPath: string },
  ): (PreviewTask & { leaseToken: string }) | null {
    const claim = this.db.transaction(() => {
      const row = this.db.prepare(
        "SELECT id FROM preview_tasks WHERE status = 'queued' ORDER BY created_at ASC, id ASC LIMIT 1",
      ).get() as { id: string } | undefined;
      if (!row) return null;
      const token = randomUUID();
      const result = this.db.prepare(
        `UPDATE preview_tasks SET status = 'running', wait_reason = NULL, node_id = ?, lease_token = ?,
           lease_until = ?, started_at = COALESCE(started_at, ?), updated_at = ?, error = NULL
         WHERE id = ? AND status = 'queued'`,
      ).run(nodeId, token, now + leaseMs, now, now, row.id);
      if (result.changes !== 1) return null;
      this.db.prepare("DELETE FROM preview_reservations WHERE task_id = ?").run(row.id);
      this.db.prepare(
        "INSERT INTO preview_reservations (task_id, path, kind) VALUES (?, ?, 'source')",
      ).run(row.id, paths.sourcePath);
      this.db.prepare(
        "INSERT INTO preview_reservations (task_id, path, kind) VALUES (?, ?, 'sidecar')",
      ).run(row.id, paths.sidecarPath);
      const task = this.getPreviewTask(row.id);
      return task ? { ...task, leaseToken: token } : null;
    });
    return claim();
  }

  releasePreviewReservations(taskId: string): void {
    this.db.prepare("DELETE FROM preview_reservations WHERE task_id = ?").run(taskId);
  }

  reservationsForReview(reviewId: string): Array<{ taskId: string; path: string; kind: string }> {
    return this.db.prepare(
      `SELECT r.task_id AS taskId, r.path AS path, r.kind AS kind
       FROM preview_reservations r JOIN preview_tasks t ON t.id = r.task_id
       WHERE t.review_id = ?`,
    ).all(reviewId) as Array<{ taskId: string; path: string; kind: string }>;
  }

  reservationsForPath(path: string): Array<{ taskId: string; reviewId: string }> {
    return this.db.prepare(
      `SELECT r.task_id AS taskId, t.review_id AS reviewId
       FROM preview_reservations r JOIN preview_tasks t ON t.id = r.task_id
       WHERE r.path = ?`,
    ).all(path) as Array<{ taskId: string; reviewId: string }>;
  }

  revokePreviewPublication(reviewId: string, now: number): void {
    this.db.prepare(
      "UPDATE preview_tasks SET publication_allowed = 0, updated_at = ? WHERE review_id = ?",
    ).run(now, reviewId);
  }

  cancelPreviewTasksForReview(reviewId: string, now: number): string[] {
    const rows = this.db.prepare(
      "SELECT id, status FROM preview_tasks WHERE review_id = ? AND status IN ('queued', 'running')",
    ).all(reviewId) as Array<{ id: string; status: string }>;
    const cancelQueued = this.db.prepare(
      `UPDATE preview_tasks SET status = 'cancelled', wait_reason = NULL, lease_token = NULL, lease_until = NULL,
         updated_at = ? WHERE id = ? AND status = 'queued'`,
    );
    const cancelRunning = this.db.prepare(
      "UPDATE preview_tasks SET status = 'cancelled', wait_reason = NULL, updated_at = ? WHERE id = ? AND status = 'running'",
    );
    const release = this.db.prepare("DELETE FROM preview_reservations WHERE task_id = ?");
    const tx = this.db.transaction(() => {
      for (const row of rows) {
        if (row.status === "queued") {
          cancelQueued.run(now, row.id);
          release.run(row.id);
        } else {
          cancelRunning.run(now, row.id);
        }
      }
    });
    tx();
    return rows.map((row) => row.id);
  }

  deletePreviewTasksForReview(reviewId: string): void {
    const ids = (this.db.prepare("SELECT id FROM preview_tasks WHERE review_id = ?").all(reviewId) as Array<{ id: string }>)
      .map((row) => row.id);
    const tx = this.db.transaction(() => {
      for (const id of ids) this.db.prepare("DELETE FROM preview_reservations WHERE task_id = ?").run(id);
      this.db.prepare("DELETE FROM preview_tasks WHERE review_id = ?").run(reviewId);
    });
    tx();
  }

  readerWaitDeadline(reviewId: string, now: number, safetyMarginMs: number): number {
    const rows = this.db.prepare(
      `SELECT t.lease_until AS lease_until
       FROM preview_tasks t
       WHERE t.review_id = ? AND t.lease_until IS NOT NULL
         AND EXISTS (SELECT 1 FROM preview_reservations r WHERE r.task_id = t.id)`,
    ).all(reviewId) as Array<{ lease_until: number }>;
    if (rows.length === 0) return now;
    return Math.max(...rows.map((row) => row.lease_until + safetyMarginMs));
  }

  close(): void {
    this.db.close();
  }

  defaultPlaybackConnectionSettings(connectionId: string): PlaybackConnectionSettings {
    const arrIds = this.listInstances()
      .filter((row) => row.kind === "radarr" || row.kind === "sonarr")
      .map((row) => row.id);
    return {
      connectionId,
      observePlayback: false,
      retainHistory: true,
      protectNodes: false,
      protectedNodeIds: [],
      protectReplacement: false,
      coveredArrInstanceIds: arrIds,
    };
  }

  getPlaybackSettings(): PlaybackConnectionSettings[] {
    const saved = new Map(
      (this.db.prepare("SELECT * FROM playback_settings").all() as Record<string, unknown>[]).map((row) => {
        const mapped = mapPlaybackSettings(row);
        return [mapped.connectionId, mapped] as const;
      }),
    );
    return this.listInstances()
      .filter((row) => row.kind === "jellyfin")
      .map((row) => saved.get(row.id) ?? this.defaultPlaybackConnectionSettings(row.id));
  }

  getPlaybackConnectionSettings(connectionId: string): PlaybackConnectionSettings | undefined {
    return this.getPlaybackSettings().find((row) => row.connectionId === connectionId);
  }

  savePlaybackSettings(connections: PlaybackConnectionSettings[]): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM playback_settings").run();
      const insert = this.db.prepare(
        `INSERT INTO playback_settings (
           connection_id, observe, retain_history, protect_nodes, protected_node_ids, protect_replacement, covered_arr_ids
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of connections) {
        insert.run(
          row.connectionId,
          row.observePlayback ? 1 : 0,
          row.retainHistory ? 1 : 0,
          row.protectNodes ? 1 : 0,
          JSON.stringify(row.protectedNodeIds),
          row.protectReplacement ? 1 : 0,
          JSON.stringify(row.coveredArrInstanceIds),
        );
      }
    })();
  }

  listPlaybackOccurrences(opts: PlaybackOccurrenceQuery = {}): Page<PlaybackOccurrence> {
    const offset = opts.offset ?? 0;
    const limit = opts.limit ?? 50;
    const { clause, params } = playbackOccurrenceWhere(opts);
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM playback_occurrences WHERE ${clause}`).get(...params) as { n: number }).n;
    const rows = this.db.prepare(
      `SELECT * FROM playback_occurrences WHERE ${clause} ORDER BY last_seen_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as Record<string, unknown>[];
    return page(rows.map(mapPlaybackOccurrence), total, offset, limit);
  }

  queryPlaybackOccurrences(opts: PlaybackOccurrenceQuery = {}): PlaybackOccurrence[] {
    const { clause, params } = playbackOccurrenceWhere(opts);
    const limit = Math.min(opts.limit ?? PLAYBACK_HISTORY_MAX, PLAYBACK_HISTORY_MAX);
    const rows = this.db.prepare(
      `SELECT * FROM playback_occurrences WHERE ${clause} ORDER BY last_seen_at DESC, id DESC LIMIT ?`,
    ).all(...params, limit) as Record<string, unknown>[];
    return rows.map(mapPlaybackOccurrence);
  }

  getPlaybackOccurrence(id: string): PlaybackOccurrence | undefined {
    const row = this.db.prepare("SELECT * FROM playback_occurrences WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? mapPlaybackOccurrence(row) : undefined;
  }

  openPlaybackOccurrence(connectionId: string, sessionId: string, itemId: string, mediaSourceId: string): PlaybackOccurrence | undefined {
    const row = this.db.prepare(
      `SELECT * FROM playback_occurrences
       WHERE connection_id = ? AND session_id = ? AND item_id = ? AND media_source_id = ? AND ended_at IS NULL`,
    ).get(connectionId, sessionId, itemId, mediaSourceId) as Record<string, unknown> | undefined;
    return row ? mapPlaybackOccurrence(row) : undefined;
  }

  listOpenPlaybackOccurrences(connectionId?: string): PlaybackOccurrence[] {
    const rows = connectionId
      ? this.db.prepare("SELECT * FROM playback_occurrences WHERE ended_at IS NULL AND connection_id = ?").all(connectionId)
      : this.db.prepare("SELECT * FROM playback_occurrences WHERE ended_at IS NULL").all();
    return (rows as Record<string, unknown>[]).map(mapPlaybackOccurrence);
  }

  savePlaybackOccurrence(row: PlaybackOccurrence): void {
    this.db.prepare(
      `INSERT INTO playback_occurrences (
         id, connection_id, device_id, device_label, session_id, item_id, media_source_id, item_name, play_method,
         media_type, is_paused, reasons, raw_reasons, reason_family, audio_stream_index, subtitle_stream_index,
         match_outcome, library_item_ids, path, revision, started_at, last_seen_at, ended_at, gap
       ) VALUES (
         @id, @connectionId, @deviceId, @deviceLabel, @sessionId, @itemId, @mediaSourceId, @itemName, @playMethod,
         @mediaType, @isPaused, @reasons, @rawReasons, @reasonFamily, @audioStreamIndex, @subtitleStreamIndex,
         @match, @libraryItemIds, @path, @revision, @startedAt, @lastSeenAt, @endedAt, @gap
       )
       ON CONFLICT(id) DO UPDATE SET
         device_id = excluded.device_id,
         device_label = excluded.device_label,
         item_name = excluded.item_name,
         play_method = excluded.play_method,
         media_type = excluded.media_type,
         is_paused = excluded.is_paused,
         reasons = excluded.reasons,
         raw_reasons = excluded.raw_reasons,
         reason_family = excluded.reason_family,
         audio_stream_index = excluded.audio_stream_index,
         subtitle_stream_index = excluded.subtitle_stream_index,
         match_outcome = excluded.match_outcome,
         library_item_ids = excluded.library_item_ids,
         path = excluded.path,
         revision = excluded.revision,
         last_seen_at = excluded.last_seen_at,
         ended_at = excluded.ended_at,
         gap = excluded.gap`,
    ).run({
      ...row,
      playMethod: row.playMethod,
      mediaType: row.mediaType,
      isPaused: row.isPaused == null ? null : row.isPaused ? 1 : 0,
      reasons: JSON.stringify(row.reasons),
      rawReasons: JSON.stringify(row.rawReasons),
      audioStreamIndex: row.selectedTracks.audioStreamIndex,
      subtitleStreamIndex: row.selectedTracks.subtitleStreamIndex,
      libraryItemIds: JSON.stringify(row.libraryItemIds),
      revision: row.revision ? JSON.stringify(row.revision) : null,
      gap: row.gap ? 1 : 0,
    });
  }

  closePlaybackOccurrence(id: string, endedAt: number, gap: boolean): void {
    this.db.prepare("UPDATE playback_occurrences SET ended_at = ?, gap = ? WHERE id = ? AND ended_at IS NULL").run(
      endedAt,
      gap ? 1 : 0,
      id,
    );
  }

  closeOpenPlaybackOccurrences(connectionId: string | null, endedAt: number, gap: boolean): void {
    if (connectionId) {
      this.db.prepare("UPDATE playback_occurrences SET ended_at = ?, gap = ? WHERE connection_id = ? AND ended_at IS NULL").run(
        endedAt,
        gap ? 1 : 0,
        connectionId,
      );
      return;
    }
    this.db.prepare("UPDATE playback_occurrences SET ended_at = ?, gap = ? WHERE ended_at IS NULL").run(endedAt, gap ? 1 : 0);
  }

  clearPlaybackHistory(): void {
    this.db.prepare("DELETE FROM playback_occurrences").run();
    this.db.prepare("DELETE FROM playback_dismissals").run();
  }

  lastKeptAtForItems(itemIds: string[]): number | null {
    if (itemIds.length === 0) return null;
    const placeholders = itemIds.map(() => "?").join(",");
    const row = this.db.prepare(
      `SELECT MAX(created_at) AS n FROM history WHERE outcome = 'kept' AND item_id IN (${placeholders})`,
    ).get(...itemIds) as { n: number | null };
    return row.n == null ? null : Number(row.n);
  }

  savePlaybackDismissal(row: PlaybackDismissal): void {
    this.db.prepare(
      `INSERT INTO playback_dismissals (
         id, connection_id, device_id, reason_family, revision, match_outcome, library_item_ids, path, jellyfin_item_id, dismissed_at
       ) VALUES (
         @id, @connectionId, @deviceId, @reasonFamily, @revision, @match, @libraryItemIds, @path, @jellyfinItemId, @dismissedAt
       )
       ON CONFLICT(id) DO UPDATE SET dismissed_at = excluded.dismissed_at`,
    ).run({
      ...row,
      revision: row.revision ? JSON.stringify(row.revision) : null,
      libraryItemIds: JSON.stringify(row.libraryItemIds),
    });
  }

  getPlaybackDismissal(id: string): PlaybackDismissal | undefined {
    const row = this.db.prepare("SELECT * FROM playback_dismissals WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? mapPlaybackDismissal(row) : undefined;
  }

  listPlaybackDismissals(): PlaybackDismissal[] {
    return (this.db.prepare("SELECT * FROM playback_dismissals").all() as Record<string, unknown>[]).map(mapPlaybackDismissal);
  }

  prunePlaybackHistory(now: number, limits: { maxAgeMs?: number; maxRows?: number } = {}): void {
    const maxAgeMs = limits.maxAgeMs ?? PLAYBACK_HISTORY_DAYS * 24 * 60 * 60 * 1000;
    const maxRows = limits.maxRows ?? PLAYBACK_HISTORY_MAX;
    this.db.prepare("DELETE FROM playback_occurrences WHERE last_seen_at < ?").run(now - maxAgeMs);
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM playback_occurrences").get() as { n: number }).n;
    if (count <= maxRows) return;
    this.db.prepare(
      `DELETE FROM playback_occurrences WHERE id IN (
         SELECT id FROM playback_occurrences ORDER BY last_seen_at ASC, id ASC LIMIT ?
       )`,
    ).run(count - maxRows);
  }
}

function mapItem(row: Record<string, unknown>): LibraryItem {
  return {
    id: String(row.id),
    instanceId: String(row.instance_id),
    instanceName: String(row.instance_name ?? ""),
    arrId: Number(row.arr_id),
    arrSeriesId: row.arr_series_id == null ? null : Number(row.arr_series_id),
    arrEpisodeFileId: row.arr_episode_file_id == null ? null : Number(row.arr_episode_file_id),
    type: mediaType(row.type),
    title: String(row.title),
    showTitle: row.show_title == null ? null : String(row.show_title),
    season: row.season == null ? null : Number(row.season),
    episode: row.episode == null ? null : Number(row.episode),
    episodeTitle: row.episode_title == null ? null : String(row.episode_title),
    path: String(row.path),
    sizeBytes: Number(row.size_bytes),
    quality: String(row.quality ?? ""),
    resolution: String(row.resolution ?? ""),
    profile: String(row.profile ?? ""),
    tags: stringList(JSON.parse(String(row.tags ?? "[]"))),
    posterRemoteUrl: row.poster_remote == null ? null : String(row.poster_remote),
    hasPoster: Boolean(row.poster_bytes || row.poster_remote),
    sizeExempt: Number(row.size_exempt) === 1,
    videoTarget: parseVideoTarget(row.video_target),
    tmdbId: row.tmdb_id == null ? null : Number(row.tmdb_id),
    tvdbId: row.tvdb_id == null ? null : Number(row.tvdb_id),
    titleSlug: row.title_slug == null ? null : String(row.title_slug),
    firstSeenAt: Number(row.first_seen_at ?? 0),
    fileChangedAt: Number(row.file_changed_at ?? 0),
    keptSizeBytes: Number(row.kept_size_bytes ?? 0),
  };
}

function mapLibrarySnapshot(row: Record<string, unknown>): LibrarySnapshot {
  return {
    item: mapItem(row),
    report: row.inspection_report == null
      ? null
      : normalizeInspection(JSON.parse(String(row.inspection_report)) as Record<string, unknown>),
    suggestion: row.suggestion_payload == null
      ? null
      : (JSON.parse(String(row.suggestion_payload)) as Suggestion),
    error: row.error_reason == null ? null : String(row.error_reason),
  };
}

function mapJob(row: Record<string, unknown>): Job & { plan: JobPlan } {
  return {
    id: String(row.id),
    itemId: String(row.item_id),
    suggestionId: row.suggestion_id == null ? null : String(row.suggestion_id),
    displayTitle: "",
    status: jobStatus(row.status),
    phase: jobPhase(row.phase),
    progress: Number(row.progress),
    error: row.error == null ? null : String(row.error),
    warning: row.warning == null ? null : String(row.warning),
    runNow: Number(row.run_now) === 1,
    createdAt: Number(row.created_at),
    writeMode: row.write_mode === "direct" ? "direct" : "sidecar",
    promoteError: row.promote_error == null ? null : String(row.promote_error),
    assignedNodeId: row.assigned_node_id == null || row.assigned_node_id === "" ? null : String(row.assigned_node_id),
    nodeId: row.node_id == null || row.node_id === "" ? null : String(row.node_id),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
    dispatchedWriteMode: row.dispatched_write_mode === "direct" || row.dispatched_write_mode === "sidecar"
      ? row.dispatched_write_mode
      : null,
    sourceRevision: parseFileRevision(row.source_revision),
    plan: JSON.parse(String(row.plan)) as JobPlan,
  };
}

function mapReview(row: Record<string, unknown>): ReviewItem {
  const compare = JSON.parse(String(row.compare)) as {
    source: ReviewItem["source"];
    sidecar: ReviewItem["sidecar"];
    nodeName?: unknown;
    encodeApi?: unknown;
    gpuName?: unknown;
    encodeMs?: unknown;
    stageMs?: unknown;
  };
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    itemId: String(row.item_id),
    displayTitle: "",
    status: reviewStatus(row.status),
    flagged: Number(row.flagged) === 1,
    flagReason: row.flag_reason == null ? null : String(row.flag_reason),
    sourcePath: String(row.source_path),
    sidecarPath: String(row.sidecar_path),
    source: compare.source,
    sidecar: compare.sidecar,
    error: row.error == null ? null : String(row.error),
    nodeName: typeof compare.nodeName === "string" ? compare.nodeName : null,
    encodeApi: typeof compare.encodeApi === "string" ? compare.encodeApi : null,
    gpuName: typeof compare.gpuName === "string" ? compare.gpuName : null,
    stageMs: readStageTimes(compare.stageMs),
    encodeMs: typeof compare.encodeMs === "number" && Number.isFinite(compare.encodeMs) ? compare.encodeMs : null,
    intentOrigin: row.intent_origin === "keep" || row.intent_origin === "direct" ? row.intent_origin : null,
    intentRequestedAt: row.intent_requested_at == null ? null : Number(row.intent_requested_at),
    waitReason: row.wait_reason == null ? null : String(row.wait_reason),
    sourceRevision: parseFileRevision(row.source_revision),
    sidecarRevision: parseFileRevision(row.sidecar_revision),
    mutationStarted: Number(row.mutation_started) === 1,
    cancellable: reviewStatus(row.status) === "waiting" && Number(row.mutation_started) !== 1,
  };
}

function mapNode(row: Record<string, unknown>): ClusterNode {
  let hardwareRaw: unknown = {};
  try {
    hardwareRaw = JSON.parse(String(row.hardware ?? "{}"));
  } catch {
    hardwareRaw = {};
  }
  return {
    id: String(row.id),
    name: String(row.name),
    role: parseNodeRole(row.role),
    lastSeen: Number(row.last_seen),
    hardware: parseHardwareInfo(hardwareRaw),
    concurrency: Number(row.concurrency) || 1,
    enabled: Number(row.enabled) === 1,
    version: String(row.version ?? ""),
    ffmpegVersion: String(row.ffmpeg_version ?? ""),
    currentJobId: row.current_job_id == null ? null : String(row.current_job_id),
    preview: parsePreviewCapability(parseJson(row.preview)),
  };
}

function parseJson(value: unknown): unknown {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function previewStatus(value: unknown): PreviewTaskStatus {
  if (
    value === "queued" || value === "running" || value === "ready"
    || value === "failed" || value === "cancelled" || value === "expired"
  ) {
    return value;
  }
  return "failed";
}

function previewWaitReason(value: unknown): PreviewWaitReason | null {
  if (value === "node" || value === "playback" || value === "input_lock" || value === "cache_capacity") return value;
  return null;
}

function mapPreviewTask(row: Record<string, unknown>): PreviewTask {
  return {
    id: String(row.id),
    reviewId: String(row.review_id),
    status: previewStatus(row.status),
    waitReason: previewWaitReason(row.wait_reason),
    nodeId: row.node_id == null || row.node_id === "" ? null : String(row.node_id),
    leaseToken: row.lease_token == null || row.lease_token === "" ? null : String(row.lease_token),
    leaseUntil: row.lease_until == null ? null : Number(row.lease_until),
    publicationAllowed: Number(row.publication_allowed) === 1,
    error: row.error == null ? null : String(row.error),
    request: parsePreviewRequest(parseJson(row.request)),
    sourceRevision: parseFileRevision(row.source_revision),
    sidecarRevision: parseFileRevision(row.sidecar_revision),
    cacheKey: row.cache_key == null || row.cache_key === "" ? null : String(row.cache_key),
    bytes: Number(row.bytes ?? 0),
    expiresAt: row.expires_at == null ? null : Number(row.expires_at),
    lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
    artifact: parsePreviewArtifact(parseJson(row.artifact)),
    createdAt: Number(row.created_at),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    updatedAt: Number(row.updated_at),
  };
}

function parsePreviewArtifact(value: unknown): PreviewArtifact | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const originalClipId = typeof raw.originalClipId === "string" ? raw.originalClipId : "";
  const finishedClipId = typeof raw.finishedClipId === "string" ? raw.finishedClipId : "";
  const originalFile = typeof raw.originalFile === "string" ? raw.originalFile : "";
  const finishedFile = typeof raw.finishedFile === "string" ? raw.finishedFile : "";
  const intervalRaw = raw.interval && typeof raw.interval === "object" && !Array.isArray(raw.interval)
    ? raw.interval as Record<string, unknown>
    : {};
  const startMs = typeof intervalRaw.startMs === "number" ? intervalRaw.startMs : 0;
  const durationMs = typeof intervalRaw.durationMs === "number" ? intervalRaw.durationMs : 0;
  const labelsRaw = raw.labels && typeof raw.labels === "object" && !Array.isArray(raw.labels)
    ? raw.labels as Record<string, unknown>
    : {};
  if (!originalClipId || !finishedClipId || !originalFile || !finishedFile) return null;
  return {
    originalClipId,
    finishedClipId,
    originalFile,
    finishedFile,
    interval: { startMs, durationMs },
    originalAudioIndex: typeof raw.originalAudioIndex === "number" ? raw.originalAudioIndex : 0,
    sidecarAudioIndex: typeof raw.sidecarAudioIndex === "number" ? raw.sidecarAudioIndex : 0,
    originalVideoIndex: typeof raw.originalVideoIndex === "number" ? raw.originalVideoIndex : undefined,
    sidecarVideoIndex: typeof raw.sidecarVideoIndex === "number" ? raw.sidecarVideoIndex : undefined,
    width: typeof raw.width === "number" ? raw.width : 0,
    height: typeof raw.height === "number" ? raw.height : 0,
    finishedWidth: typeof raw.finishedWidth === "number" ? raw.finishedWidth : 0,
    finishedHeight: typeof raw.finishedHeight === "number" ? raw.finishedHeight : 0,
    tonemap: raw.tonemap === true,
    labels: {
      scale: typeof labelsRaw.scale === "string" ? labelsRaw.scale : "",
      audio: typeof labelsRaw.audio === "string" ? labelsRaw.audio : "",
      color: typeof labelsRaw.color === "string" ? labelsRaw.color : "",
      warnings: Array.isArray(labelsRaw.warnings)
        ? labelsRaw.warnings.filter((row): row is string => typeof row === "string")
        : [],
    },
  };
}

function mapInstance(row: Record<string, unknown>): StoredInstance {
  const kind = row.kind;
  if (kind !== "radarr" && kind !== "sonarr" && kind !== "plex" && kind !== "jellyfin") {
    throw new Error(`The saved integration kind ${String(kind)} is invalid.`);
  }
  return {
    id: String(row.id),
    kind,
    name: String(row.name),
    url: String(row.url),
    secret: row.secret == null ? null : String(row.secret),
    enabled: Number(row.enabled) === 1,
  };
}

function mapPlaybackSettings(row: Record<string, unknown>): PlaybackConnectionSettings {
  return {
    connectionId: String(row.connection_id),
    observePlayback: Number(row.observe) === 1,
    retainHistory: Number(row.retain_history) === 1,
    protectNodes: Number(row.protect_nodes) === 1,
    protectedNodeIds: stringList(JSON.parse(String(row.protected_node_ids ?? "[]"))),
    protectReplacement: Number(row.protect_replacement) === 1,
    coveredArrInstanceIds: stringList(JSON.parse(String(row.covered_arr_ids ?? "[]"))),
  };
}

export type PlaybackOccurrenceQuery = {
  offset?: number;
  limit?: number;
  connectionId?: string;
  deviceId?: string;
  reasonFamily?: string;
  unmatched?: boolean;
  libraryItemId?: string;
  since?: number;
  until?: number;
  itemNameContains?: string;
};

function playbackOccurrenceWhere(opts: PlaybackOccurrenceQuery): { clause: string; params: unknown[] } {
  const where = ["1 = 1"];
  const params: unknown[] = [];
  if (opts.connectionId) {
    where.push("connection_id = ?");
    params.push(opts.connectionId);
  }
  if (opts.deviceId) {
    where.push("device_id = ?");
    params.push(opts.deviceId);
  }
  if (opts.reasonFamily === "unknown") {
    where.push("(reason_family IS NULL OR reason_family = 'unknown') AND IFNULL(play_method, '') <> 'DirectPlay'");
  } else if (opts.reasonFamily) {
    where.push("reason_family = ?");
    params.push(opts.reasonFamily);
  }
  if (opts.unmatched) where.push("match_outcome <> 'matched'");
  if (opts.libraryItemId) {
    where.push("EXISTS (SELECT 1 FROM json_each(library_item_ids) WHERE value = ?)");
    params.push(opts.libraryItemId);
  }
  if (opts.since != null) {
    where.push("last_seen_at >= ?");
    params.push(opts.since);
  }
  if (opts.until != null) {
    where.push("last_seen_at <= ?");
    params.push(opts.until);
  }
  if (opts.itemNameContains) {
    where.push("item_name LIKE ?");
    params.push(`%${opts.itemNameContains}%`);
  }
  return { clause: where.join(" AND "), params };
}

function mapPlaybackDismissal(row: Record<string, unknown>): PlaybackDismissal {
  let revision: PlaybackFileRevision | null = null;
  if (row.revision != null) {
    const raw = JSON.parse(String(row.revision)) as Record<string, unknown>;
    revision = {
      canonicalPath: String(raw.canonicalPath ?? ""),
      sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : null,
      mtimeMs: typeof raw.mtimeMs === "number" ? raw.mtimeMs : null,
      fileId: typeof raw.fileId === "string" ? raw.fileId : null,
    };
  }
  return {
    id: String(row.id),
    connectionId: String(row.connection_id),
    deviceId: String(row.device_id),
    reasonFamily: row.reason_family == null ? null : String(row.reason_family),
    revision,
    match: playbackMatch(row.match_outcome),
    libraryItemIds: stringList(JSON.parse(String(row.library_item_ids ?? "[]"))),
    path: row.path == null ? null : String(row.path),
    jellyfinItemId: String(row.jellyfin_item_id ?? ""),
    dismissedAt: Number(row.dismissed_at),
  };
}

function mapPlaybackOccurrence(row: Record<string, unknown>): PlaybackOccurrence {
  let revision: PlaybackFileRevision | null = null;
  if (row.revision != null) {
    const raw = JSON.parse(String(row.revision)) as Record<string, unknown>;
    revision = {
      canonicalPath: String(raw.canonicalPath ?? ""),
      sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : null,
      mtimeMs: typeof raw.mtimeMs === "number" ? raw.mtimeMs : null,
      fileId: typeof raw.fileId === "string" ? raw.fileId : null,
    };
  }
  return {
    id: String(row.id),
    connectionId: String(row.connection_id),
    deviceId: String(row.device_id),
    deviceLabel: String(row.device_label),
    sessionId: String(row.session_id),
    itemId: String(row.item_id),
    mediaSourceId: String(row.media_source_id),
    itemName: String(row.item_name),
    playMethod: row.play_method == null ? null : String(row.play_method),
    mediaType: row.media_type == null ? null : String(row.media_type),
    isPaused: row.is_paused == null ? null : Number(row.is_paused) === 1,
    reasons: stringList(JSON.parse(String(row.reasons ?? "[]"))),
    rawReasons: stringList(JSON.parse(String(row.raw_reasons ?? "[]"))),
    reasonFamily: row.reason_family == null ? null : String(row.reason_family),
    selectedTracks: {
      audioStreamIndex: row.audio_stream_index == null ? null : Number(row.audio_stream_index),
      subtitleStreamIndex: row.subtitle_stream_index == null ? null : Number(row.subtitle_stream_index),
    },
    match: playbackMatch(row.match_outcome),
    libraryItemIds: stringList(JSON.parse(String(row.library_item_ids ?? "[]"))),
    path: row.path == null ? null : String(row.path),
    revision,
    startedAt: Number(row.started_at),
    lastSeenAt: Number(row.last_seen_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    gap: Number(row.gap) === 1,
  };
}

function alertSecretKey(which: "url" | "token" | "smtp" | "discord"): string {
  if (which === "url") return "alert_webhook_url";
  if (which === "token") return "alert_webhook_token";
  if (which === "smtp") return "alert_smtp_password";
  return "alert_discord_url";
}

function playbackMatch(value: unknown): PlaybackMatchOutcome {
  if (value === "matched" || value === "unmatched" || value === "ambiguous" || value === "remote") return value;
  throw new Error(`The saved playback match ${String(value)} is invalid.`);
}

function mediaType(value: unknown): LibraryItem["type"] {
  if (value === "movie" || value === "episode") return value;
  throw new Error(`The saved media type ${String(value)} is invalid.`);
}

function jobStatus(value: unknown): JobStatus {
  if (value === "queued" || value === "held" || value === "paused" || value === "running" || value === "succeeded" || value === "failed" || value === "cancelled") return value;
  throw new Error(`The saved job status ${String(value)} is invalid.`);
}

function jobPhase(value: unknown): JobPhase {
  if (value === "queued" || value === "held" || value === "paused" || value === "copying" || value === "muxing" || value === "creating_stereo" || value === "transcoding" || value === "finishing" || value === "idle") return value;
  throw new Error(`The saved job phase ${String(value)} is invalid.`);
}

function reviewStatus(value: unknown): ReviewStatus {
  if (value === "pending" || value === "waiting" || value === "keeping" || value === "discarding") return value;
  throw new Error(`The saved review status ${String(value)} is invalid.`);
}

function activityOutcome(value: unknown): ActivityOutcome {
  const outcome = activityOutcomes.find((name) => name === value);
  if (outcome) return outcome;
  throw new Error(`The saved activity outcome ${String(value)} is invalid.`);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

const NEEDS_WORK_SQL = `(
  NOT EXISTS (SELECT 1 FROM inspections insw WHERE insw.item_id = i.id)
  OR EXISTS (SELECT 1 FROM suggestions sw WHERE sw.item_id = i.id AND sw.dismissed = 0)
  OR EXISTS (SELECT 1 FROM file_errors errw WHERE errw.path = i.path)
)`;

function page<T>(items: T[], total: number, offset: number, limit: number): Page<T> {
  const consumed = offset + items.length;
  return { items, total, nextOffset: consumed < total && items.length === limit ? consumed : null };
}

function currentFileErrorSql(alias: string): string {
  return `(${alias}.item_id IS NULL OR EXISTS (SELECT 1 FROM library_items i WHERE i.id = ${alias}.item_id AND i.path = ${alias}.path))`;
}

function itemHref(itemType: unknown, itemId: string): string {
  return itemType === "episode" ? `/series/episodes/${itemId}` : `/movies/${itemId}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

function mondayStartUtc(at: number): number {
  const date = new Date(at);
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const daysFromMonday = (date.getUTCDay() + 6) % 7;
  return midnight - daysFromMonday * 24 * 60 * 60 * 1000;
}

function emptyOutcomes(): ActivityOutcomes {
  return { kept: 0, discarded: 0, flagged: 0, failed: 0, cancelled: 0, searched: 0, removed: 0 };
}

const MEDIA_FILE_SUFFIXES = [".mkv", ".mp4", ".m4v", ".avi", ".mov", ".wmv", ".ts", ".m2ts", ".mts", ".iso", ".mk3d", ".webm"];

const MEDIA_PATTERNS = MEDIA_FILE_SUFFIXES.map((suffix) => `%${suffix}`);
const PENDING_INSPECTIONS = `
  FROM library_items i LEFT JOIN inspections n ON n.item_id = i.id
  WHERE i.path != '' AND (
    (lower(substr(i.path, -4)) = '.iso' AND IFNULL(json_extract(n.report, '$.sourceMethod'), '') != 'iso_ffmpeg')
    OR (
      IFNULL(n.source_sig, '') != (i.path || '|' || i.size_bytes)
      AND (${MEDIA_PATTERNS.map(() => "lower(i.path) LIKE ?").join(" OR ")})
    )
  ) AND NOT EXISTS (SELECT 1 FROM file_errors e WHERE e.path = i.path AND ${currentFileErrorSql("e")})`;

const JOB_ROW_COLUMNS = `
  id, item_id, suggestion_id, status, phase, progress, error, warning, run_now, position, plan, created_at,
  write_mode, promote_error, assigned_node_id, node_id, started_at, dispatched_write_mode, source_revision,
  finished_at, queue_visible, lease_until, lease_token
`.replace(/\s+/g, " ").trim();

// Exclude poster_bytes BLOBs from row queries; only getPosterBytes reads image bytes.
const LIBRARY_ITEM_COLUMNS = `
  id, instance_id, arr_id, arr_series_id, arr_episode_file_id, type, title, show_title, season, episode,
  episode_title, path, size_bytes, quality, resolution, profile, tags, poster_remote, size_exempt,
  video_target, tmdb_id, tvdb_id, title_slug, first_seen_at, file_changed_at, kept_size_bytes
`.replace(/\s+/g, " ").trim();

function libraryItemColumns(alias: string): string {
  const columns = LIBRARY_ITEM_COLUMNS.split(", ").map((column) => `${alias}.${column}`);
  columns.push(`(${alias}.poster_bytes IS NOT NULL) AS poster_bytes`);
  return columns.join(", ");
}

function jobColumns(alias: string): string {
  return JOB_ROW_COLUMNS.split(", ").map((column) => `${alias}.${column}`).join(", ");
}

function jobIsFinished(status: string): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

function jobFinishedAt(status: string, finishedAt: number | null | undefined, createdAt: number): number | null {
  if (!jobIsFinished(status)) return null;
  return finishedAt ?? createdAt;
}

function nextJobFinishedAt(status: string, current: Record<string, unknown>, patch: number | null | undefined): number | null {
  if (patch !== undefined) return patch;
  if (!jobIsFinished(status)) return null;
  if (current.finished_at != null) return Number(current.finished_at);
  return Date.now();
}

function joinedDisplayTitle(row: Record<string, unknown>, fallback: string): string {
  if (row.item_title == null) return fallback;
  return displayTitle({
    type: row.item_type === "episode" ? "episode" : "movie",
    title: String(row.item_title),
    showTitle: row.item_show_title == null ? null : String(row.item_show_title),
    season: row.item_season == null ? null : Number(row.item_season),
    episode: row.item_episode == null ? null : Number(row.item_episode),
    episodeTitle: row.item_episode_title == null ? null : String(row.item_episode_title),
  });
}

function suggestionOrder(sort: "title" | "savings"): string {
  const title = "LOWER(COALESCE(i.show_title, i.title, s.item_id)), i.season, i.episode, s.id";
  if (sort !== "savings") return title;
  return `CASE WHEN s.estimated_savings_bytes IS NULL
              OR s.estimated_savings_bytes <= 0 THEN 1 ELSE 0 END,
         s.estimated_savings_bytes DESC,
         ${title}`;
}

function titleMatch(tokens: string[], column: "i.search_text" | "i.search_title" = "i.search_text") {
  // Keep the SQL expression bounded even when someone pastes a long list of words.
  if (tokens.length > 16) {
    return {
      where: `NOT EXISTS (SELECT 1 FROM json_each(?) t WHERE instr(COALESCE(${column}, ''), t.value) = 0
              AND NOT EXISTS (SELECT 1 FROM instances WHERE id = i.instance_id AND instr(search_fold(name), t.value)))`,
      params: [JSON.stringify(tokens)],
    };
  }
  const predicate = `(instr(${column}, ?) > 0 OR i.instance_id IN (
    SELECT id FROM instances WHERE instr(search_fold(name), ?) > 0))`;
  return { where: tokens.map(() => predicate).join(" AND "), params: tokens.flatMap((word) => [word, word]) };
}

function suggestionWhere(query: string, filters: SuggestionFilters, settings: Settings) {
  const conditions = ["s.dismissed = 0"];
  const params: unknown[] = [];
  const match = titleMatch(tokenize(query));
  if (match.where) conditions.push(match.where);
  params.push(...match.params);
  if (filters.type) {
    conditions.push("i.type = ?");
    params.push(filters.type);
  }
  if (filters.resolution === "4k") {
    conditions.push("(LOWER(i.resolution) LIKE '%2160%' OR LOWER(i.resolution) LIKE '%4k%' OR CAST(json_extract(ins.report, '$.height') AS INTEGER) >= 2160)");
  }
  if (filters.resolution === "1080p") {
    conditions.push("(LOWER(i.resolution) LIKE '%1080%' OR CAST(json_extract(ins.report, '$.height') AS INTEGER) BETWEEN 1000 AND 2159)");
  }
  if (filters.hdr === "hdr") conditions.push("json_extract(ins.report, '$.hdr') <> 'none'");
  if (filters.hdr === "sdr") conditions.push("json_extract(ins.report, '$.hdr') = 'none'");
  if (filters.codec) {
    const codecCondition = filters.codec === "hevc"
      ? "(LOWER(json_extract(ins.report, '$.videoCodec')) LIKE '%hevc%' OR LOWER(json_extract(ins.report, '$.videoCodec')) LIKE '%h265%')"
      : `LOWER(json_extract(ins.report, '$.videoCodec')) LIKE ?`;
    conditions.push(codecCondition);
    if (filters.codec !== "hevc") params.push(`%${filters.codec}%`);
  }
  if (filters.overCap !== undefined) {
    const comparison = filters.overCap ? ">" : "<=";
    conditions.push(`CAST(json_extract(ins.report, '$.sizePerHourGb') AS REAL) ${comparison} CASE json_extract(s.payload, '$.category')
      WHEN 'movie1080p' THEN ? WHEN 'movie4kSdr' THEN ? WHEN 'movie4kHdr' THEN ? WHEN 'tv1080p' THEN ? WHEN 'tv4k' THEN ? WHEN 'tv4kHdr' THEN ? END`);
    params.push(
      settings.sizeCaps.movie1080p,
      settings.sizeCaps.movie4kSdr,
      settings.sizeCaps.movie4kHdr,
      settings.sizeCaps.tv1080p,
      settings.sizeCaps.tv4k,
      settings.sizeCaps.tv4kHdr,
    );
  }
  if (filters.extraTracks !== undefined) {
    conditions.push(`${filters.extraTracks ? "" : "NOT "}EXISTS (SELECT 1 FROM json_each(s.payload, '$.actions') WHERE value = 'tracks')`);
  }
  if (filters.exempt !== undefined) conditions.push(`i.size_exempt = ${filters.exempt ? 1 : 0}`);
  if (filters.hardwareWarning !== undefined) {
    const warning = "COALESCE(json_extract(s.payload, '$.warning'), '')";
    conditions.push(`${filters.hardwareWarning ? "" : "NOT "}(${warning} LIKE 'Hardware encode is unavailable.%' OR ${warning} LIKE 'Waiting for an AV1 encoder.%')`);
  }
  let source = match.where
    ? "FROM library_items i CROSS JOIN suggestions s ON s.item_id = i.id"
    : "FROM suggestions s LEFT JOIN library_items i ON i.id = s.item_id";
  if (filters.resolution || filters.hdr || filters.codec || filters.overCap !== undefined) {
    source += " LEFT JOIN inspections ins ON ins.item_id = i.id";
  }
  const countSource = conditions.length === 1 ? "FROM suggestions s" : source;
  return { source, countSource, where: conditions.join(" AND "), params };
}
