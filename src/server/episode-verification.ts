import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { evidenceMethods, type EpisodeFinding, type EvidenceMethod, type VerificationPage } from "../episode-verification.ts";
import type { Store } from "./store.ts";
import type { Env } from "./env.ts";
import type { LibraryItem } from "./types.ts";
import { languageLidProcessEnv } from "./language-id.ts";
import { verificationCatalog, type ArrHttpAuth } from "./arr.ts";

type CatalogEntry = Awaited<ReturnType<typeof verificationCatalog>>[number];
type Signals = { matches: Partial<Record<EvidenceMethod, number>>; unavailable: EvidenceMethod[]; peers: number[] };
type Scan = { key: string; controller: AbortController; page: VerificationPage };

function label(row: { season: number | null; episode: number | null }, title: string) {
  return `S${String(row.season).padStart(2, "0")}E${String(row.episode).padStart(2, "0")} · ${title}`;
}

function revision(episodes: LibraryItem[]) {
  return createHash("sha256").update(JSON.stringify(episodes.map((e) =>
    [e.id, e.arrId, e.arrEpisodeFileId, e.path, e.sizeBytes, e.fileChangedAt, e.season, e.episode, e.episodeTitle],
  ))).digest("hex");
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseSignals(raw: unknown, size: number, catalog: Map<number, CatalogEntry>): Signals[] {
  if (!Array.isArray(raw) || raw.length !== size) throw Error("Incomplete verification.");
  return raw.map((row: unknown, index) => {
    if (!record(row) || !record(row.matches) || !Array.isArray(row.peers) || !Array.isArray(row.unavailable)) {
      throw Error("Invalid result.");
    }
    const matches: Signals["matches"] = {};
    for (const method of evidenceMethods) {
      const id = row.matches[method];
      if (id === undefined) continue;
      if (typeof id !== "number" || !catalog.has(id) || method === "audio") throw Error("Unknown episode.");
      matches[method] = id;
    }
    const peers = row.peers.map((id: unknown) => {
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0 || id >= size || id === index) throw Error("Invalid audio match.");
      return id;
    });
    const unavailable = evidenceMethods.filter((method) => (row.unavailable as unknown[]).includes(method));
    return { matches, peers, unavailable };
  });
}

function findings(groups: LibraryItem[][], results: Signals[], catalog: Map<number, CatalogEntry>): EpisodeFinding[] {
  const title = (id: number) => {
    const candidate = catalog.get(id)!;
    return label(candidate, candidate.title);
  };
  return groups.flatMap((group, i) => {
    const { matches, peers, unavailable } = results[i]!;
    const evidence: EpisodeFinding["evidence"] = {};
    for (const method of evidenceMethods) {
      const id = matches[method];
      if (id !== undefined) evidence[method] = title(id);
    }
    const own = Object.values(matches);
    const linked = peers.flatMap((index) => Object.values(results[index]!.matches));
    const ids = new Set([...own, ...linked]);
    const candidate = ids.size === 1 ? [...ids][0] : undefined;
    const duplicates = peers.flatMap((index) => groups[index]!.map((item) => label(item, item.episodeTitle ?? "Episode")));
    if (linked.length && new Set(linked).size === 1) evidence.audio = title(linked[0]!);
    return group.map((item): EpisodeFinding => {
      const status = group.length > 1 ? "shared" : unavailable.length === evidenceMethods.length ? "unreadable"
        : ids.size > 1 ? "conflict" : !candidate ? "uncertain" : candidate === item.arrId ? "match" : "mismatch";
      return {
        id: item.id, label: label(item, item.episodeTitle ?? "Episode"), status,
        likely: candidate ? title(candidate) : null, evidence, duplicates, unavailable,
        confidence: !candidate || group.length > 1 ? "low" : own.length > 1 || (own.length && linked.length) ? "high"
          : matches.speech && !linked.length ? "low" : "medium",
      };
    });
  });
}

function analyze(env: Env, scan: Scan, catalog: Map<number, CatalogEntry>, paths: string[]) {
  return new Promise<Signals[]>((resolve, reject) => {
    if (!env.episodeVerifier) return reject(Error("Missing verification tool."));
    const child = execFile(env.episodeVerifier, [], {
      env: languageLidProcessEnv({
        PATH: process.env.PATH, FFMPEG: env.ffmpeg, FFPROBE: env.ffprobe, WHISPER_LID_MODEL: process.env.WHISPER_LID_MODEL,
        WHISPER_LID_CACHE: process.env.WHISPER_LID_CACHE, OMP_THREAD_LIMIT: "1", OPENBLAS_NUM_THREADS: "1",
        HF_HUB_DISABLE_TELEMETRY: "1", HF_HUB_DISABLE_PROGRESS_BARS: "1",
      }, env.configDir),
      signal: scan.controller.signal, maxBuffer: 16 * 1024 * 1024,
    }, (error) => {
      if (error || !results) reject(Error("Verification did not finish."));
      else resolve(results);
    });
    let results: Signals[] | undefined;
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (line) => {
      try {
        const msg: unknown = JSON.parse(line);
        if (!record(msg)) throw Error("Invalid progress.");
        if (typeof msg.done === "number" && Number.isSafeInteger(msg.done) && msg.done <= paths.length && msg.done >= 0) {
          scan.page.done = msg.done;
        } else {
          results = parseSignals(msg.results, paths.length, catalog);
        }
      } catch (error) {
        child.kill();
        reject(error);
      }
    });
    child.stdin!.on("error", reject);
    child.stdin!.end(JSON.stringify({ paths, episodes: [...catalog.values()] }));
  });
}

function initial(total: number): VerificationPage {
  return { status: "idle", items: [], total, done: 0, flagged: 0, nextOffset: null };
}

export class EpisodeVerifier {
  private active?: Scan;
  private last?: Scan;

  constructor(private store: Store, private env: Env, private httpFetch: typeof fetch) {}

  page(instance: string, series: number, episodes: LibraryItem[], offset: number, limit: number, flaggedOnly: boolean) {
    const key = JSON.stringify([instance, series]);
    if (this.active?.key === key) return this.active.page;
    if (this.last?.key === key) return this.last.page;
    const page = this.store.verification(instance, series, revision(episodes)) ?? initial(episodes.length);
    const rows = flaggedOnly ? page.items.filter(needsReview) : page.items;
    return { ...page, items: rows.slice(offset, offset + limit), nextOffset: rows.length > offset + limit ? offset + limit : null };
  }

  start(instance: string, series: number, episodes: LibraryItem[], connection?: ArrHttpAuth) {
    if (this.active) return null;
    const groups = new Map<string, LibraryItem[]>();
    for (const item of episodes) {
      const group = groups.get(item.path) ?? [];
      group.push(item);
      groups.set(item.path, group);
    }
    const scan: Scan = {
      key: JSON.stringify([instance, series]), controller: new AbortController(),
      page: { ...initial(groups.size), status: "running" },
    };
    this.active = scan;
    this.last = undefined;
    void this.run(scan, instance, series, episodes, groups, connection).catch(() => {
      if (!scan.controller.signal.aborted) {
        scan.page.status = "failed";
        scan.page.message = "Polisharr could not finish verification. Check the episode tools and try again.";
        this.last = scan;
      }
    }).finally(() => {
      if (this.active === scan) this.active = undefined;
    });
    return scan.page;
  }

  cancel(instance: string, series: number) {
    if (this.active?.key !== JSON.stringify([instance, series])) return false;
    this.active.page.status = "cancelled";
    this.last = this.active;
    this.active.controller.abort();
    return true;
  }

  private async run(scan: Scan, instance: string, series: number, episodes: LibraryItem[],
    groups: Map<string, LibraryItem[]>, connection?: ArrHttpAuth) {
    const catalog = new Map<number, CatalogEntry>();
    if (connection) {
      try {
        const signal = AbortSignal.any([scan.controller.signal, AbortSignal.timeout(15000)]);
        const rows = await verificationCatalog(connection, series, (url, init) => this.httpFetch(url, { ...init, signal }));
        for (const row of rows) catalog.set(row.id, row);
      } catch {
        scan.page.message = "Sonarr did not return episode descriptions. Polisharr used saved titles.";
      }
    }
    for (const item of episodes) {
      if (!catalog.has(item.arrId)) catalog.set(item.arrId, {
        id: item.arrId, title: item.episodeTitle ?? "", overview: "", season: item.season!, episode: item.episode!,
      });
    }
    scan.controller.signal.throwIfAborted();
    const data = await analyze(this.env, scan, catalog, [...groups.keys()]);
    scan.controller.signal.throwIfAborted();
    const items = findings([...groups.values()], data, catalog);
    const report: VerificationPage = {
      ...scan.page, status: "complete", completedAt: Date.now(), items,
      done: episodes.length, total: episodes.length, flagged: items.filter(needsReview).length,
    };
    const current = this.store.listSeriesEpisodes(instance, series);
    if (revision(current) !== revision(episodes)) {
      this.last = { ...scan, page: { ...initial(current.length), status: "stale" } };
      return;
    }
    this.store.saveVerification(instance, series, revision(episodes), report);
  }
}

function needsReview(item: EpisodeFinding) {
  return item.duplicates.length > 0 || ["mismatch", "conflict", "shared", "unreadable"].includes(item.status);
}
