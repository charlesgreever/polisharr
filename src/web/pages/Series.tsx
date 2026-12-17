import { isRestoration, restorationLabels, type Restoration, type RestorationMode, type ScanDepth } from "../../restoration";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type ClusterNode, type LibraryRow, type SeriesSummary } from "../api";
import { EncodeNodeSelect } from "../components/EncodeNodeSelect";
import { PageHead } from "../components/Shell";
import { forceRestorationWarning, RestorationModeSelect, restorationPresetLabel, ScanDepthSelect } from "../components/RestorationControls";
import { RefreshLibrary } from "../components/RefreshLibrary";
import { AudioMixSelect } from "../components/AudioMixSelect";
import { EncodeTargetSelect } from "../components/EncodeTargetSelect";
import { LibraryHealthCounts, LibraryWorkFilter } from "../components/LibraryHealthPills";
import { LibraryMediaCells, LibraryMediaHeaders } from "../components/LibraryMediaCells";
import { Pill, Tip } from "../components/ui";
import { loadRetainedPages, mergePage, needsFocusedPage } from "../library-pages";
import { untrackConfirm } from "../library-replace";

export function SeriesPage() {
  const [summaries, setSummaries] = useState<SeriesSummary[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(0);
  const [msg, setMsg] = useState("");
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [houseVideoTarget, setHouseVideoTarget] = useState<"hevc" | "av1">("hevc");
  const [av1Available, setAv1Available] = useState(false);
  const [nodes, setNodes] = useState<ClusterNode[]>([]);
  const [defaultNodeId, setDefaultNodeId] = useState("");
  const [encodeNodeId, setEncodeNodeId] = useState("");
  const loadingRef = useRef(false);
  const pendingResetRef = useRef(false);
  const [searchParams] = useSearchParams();
  const focus = searchParams.get("focus");

  async function load(reset = false) {
    if (loadingRef.current) {
      if (reset) pendingResetRef.current = true;
      return;
    }
    const offset = reset ? 0 : nextOffset;
    if (offset == null) return;
    loadingRef.current = true;
    setMsg("");
    try {
      const page = await api.series(offset);
      setSummaries((current) => reset ? page.items : mergePage(current, page.items));
      setNextOffset(page.nextOffset);
    } catch (cause) {
      setMsg(cause instanceof Error ? cause.message : "Series could not be loaded.");
    } finally {
      loadingRef.current = false;
      if (pendingResetRef.current) {
        pendingResetRef.current = false;
        void load(true);
      }
    }
  }

  useEffect(() => {
    void load(true);
    void api.settings().then((settings) => {
      setHouseVideoTarget(settings.tvVideoTarget === "av1" ? "av1" : "hevc");
    }).catch(() => undefined);
    void api.nodes().then((payload) => {
      setAv1Available(Boolean(payload.av1Available));
      setNodes(payload.nodes);
      setDefaultNodeId(payload.defaultEncodeNodeId);
      setEncodeNodeId((current) => current || payload.defaultEncodeNodeId);
    }).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!focus) {
      setFocusKey(null);
      return;
    }
    void api.title(focus).then(({ item }) => {
      if (item.type === "episode" && item.arrSeriesId != null) {
        setFocusKey(`${item.instanceId}:${item.arrSeriesId}`);
      }
    }).catch(() => setFocusKey(null));
  }, [focus]);

  useEffect(() => {
    if (focusKey && !summaries.some((summary) => summary.key === focusKey) && nextOffset != null) {
      void load();
    }
  }, [focusKey, summaries, nextOffset]);

  function refreshed() {
    setRefreshVersion((version) => version + 1);
    void load(true);
  }

  return (
    <section>
      <PageHead title="Series">
        <RefreshLibrary onDone={refreshed} />
      </PageHead>
      {summaries.length === 0 ? (
        <div className="empty">
          <div className="space-y-3">
            <p>No series loaded yet. Refresh pulls episodes from the Sonarr connections in Settings.</p>
            <RefreshLibrary onDone={refreshed} />
          </div>
        </div>
      ) : (
        summaries.map((summary) => (
          <SeriesGroup
            key={summary.key}
            summary={summary}
            focusId={focusKey === summary.key ? focus : null}
            refreshVersion={refreshVersion}
            houseVideoTarget={houseVideoTarget}
            av1Available={av1Available}
            nodes={nodes}
            defaultNodeId={defaultNodeId}
            encodeNodeId={encodeNodeId}
            onEncodeNodeChange={setEncodeNodeId}
            onMsg={setMsg}
            onPatch={(patch) => {
              setSummaries((current) => current.map((row) => (
                row.key === summary.key ? { ...row, ...patch } : row
              )));
            }}
          />
        ))
      )}
      {nextOffset != null && (
        <div className="mt-4 text-center">
          <button className="btn-secondary" type="button" onClick={() => void load()}>
            Load more shows
          </button>
        </div>
      )}
      {msg && <p className="mt-3 text-sm text-muted">{msg}</p>}
    </section>
  );
}

function SeriesGroup({
  summary,
  focusId,
  refreshVersion,
  houseVideoTarget,
  av1Available,
  nodes,
  defaultNodeId,
  encodeNodeId,
  onEncodeNodeChange,
  onMsg,
  onPatch,
}: {
  summary: SeriesSummary;
  focusId: string | null;
  refreshVersion: number;
  houseVideoTarget: "hevc" | "av1";
  av1Available: boolean;
  nodes: ClusterNode[];
  defaultNodeId: string;
  encodeNodeId: string;
  onEncodeNodeChange: (nodeId: string) => void;
  onMsg: (msg: string) => void;
  onPatch: (patch: Partial<SeriesSummary>) => void;
}) {
  const [preset, setPreset] = useState<Restoration>("03");
  const [mode, setMode] = useState<RestorationMode>("auto");
  const [depth, setDepth] = useState<ScanDepth>("quick");
  const [restoreStatus, setRestoreStatus] = useState<"idle" | "scanning" | "preparing">("idle");
  const restoring = restoreStatus !== "idle";
  const scanning = restoreStatus === "scanning";
  const [remaining, setRemaining] = useState<number>();
  const previewRequest = useRef<AbortController>(undefined);
  useEffect(() => () => previewRequest.current?.abort(), []);

  async function restoreSeries() {
    const controller = new AbortController();
    previewRequest.current = controller;
    setRestoreStatus(mode === "auto" ? "scanning" : "preparing");
    setRemaining(undefined);
    const request = (preview: boolean, retryFailures?: boolean) => api.restoreSeries(summary.instanceId, summary.arrSeriesId,
      { preset, preview, mode, depth, retryFailures }, preview ? controller.signal : undefined);
    try {
      let counts = await request(true, mode === "auto" ? true : undefined);
      while (!controller.signal.aborted && counts.pending > 0) {
        setRemaining(counts.pending);
        counts = await request(true);
      }
      if (controller.signal.aborted) return;
      setRestoreStatus("preparing");
      const scans = mode === "auto"
        ? ` Scans found ${counts.progressive} progressive files and ${counts.inconclusive} inconclusive files. ${counts.failed} scans failed.`
        : "";
      const skipped = `Skipped ${counts.skipped} episodes. ${counts.busy} files are busy or in Review. ${counts.shared} additional episodes share files already counted.${scans}`;
      if (!counts.eligible) {
        const files = mode === "auto" ? "interlaced files" : "eligible files";
        onMsg(`No ${files} are ready for restoration. ${skipped}`);
        return;
      }
      const action = mode === "upscale" ? "Upscale" : "Restore";
      const files = mode === "auto" ? "interlaced files" : "files";
      const warning = mode === "force" ? forceRestorationWarning : "";
      if (!window.confirm([
        `${action} ${counts.eligible} ${files} from ${summary.showTitle} with ${restorationPresetLabel(preset, mode)} in ${counts.codec.toUpperCase()}?`,
        skipped,
        warning,
        "This run covers current files only. Each full copy goes to Review. Check free space before you start.",
      ].filter(Boolean).join("\n\n"))) return;
      const result = await request(false);
      onMsg(`Queued ${result.queued} files with preset ${preset} in ${result.codec.toUpperCase()}. Skipped ${result.skipped} episodes. ${result.shared} additional episodes share files already counted.`);
      if (open) await refreshLoaded();
    } catch (cause) {
      if (!controller.signal.aborted) onMsg(cause instanceof Error ? cause.message : "Could not queue the series.");
    } finally {
      if (previewRequest.current === controller) {
        setRestoreStatus("idle");
      }
    }
  }

  function cancelScan() {
    previewRequest.current?.abort();
    previewRequest.current = undefined;
    setRestoreStatus("idle");
    onMsg("Canceled the interlace scan.");
  }

  const [open, setOpen] = useState(Boolean(focusId));
  const [work, setWork] = useState(false);
  const [episodes, setEpisodes] = useState<LibraryRow[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(0);
  const [error, setError] = useState("");
  const loadingRef = useRef(false);
  const loadedRefreshRef = useRef(refreshVersion);
  const pendingRefreshResetRef = useRef(false);
  const pendingRetainRef = useRef(false);
  const episodesRef = useRef<LibraryRow[]>([]);
  const workRef = useRef(work);
  episodesRef.current = episodes;
  workRef.current = work;

  async function loadEpisodes(reset = false) {
    if (loadingRef.current) {
      if (reset) pendingRefreshResetRef.current = true;
      return;
    }
    const offset = reset ? 0 : nextOffset;
    if (offset == null) return;
    loadingRef.current = true;
    const requestedRefresh = loadedRefreshRef.current;
    setError("");
    try {
      const page = await api.seriesEpisodes(summary.instanceId, summary.arrSeriesId, offset, 50, workRef.current);
      if (requestedRefresh === loadedRefreshRef.current) {
        setEpisodes((current) => {
          const next = reset ? page.items : mergePage(current, page.items);
          episodesRef.current = next;
          return next;
        });
        setNextOffset(page.nextOffset);
      }
    } catch (cause) {
      if (requestedRefresh === loadedRefreshRef.current) {
        setError(cause instanceof Error ? cause.message : "Episodes could not be loaded.");
      }
    } finally {
      loadingRef.current = false;
      if (pendingRefreshResetRef.current) {
        pendingRefreshResetRef.current = false;
        pendingRetainRef.current = false;
        void loadEpisodes(true);
      } else if (pendingRetainRef.current) {
        pendingRetainRef.current = false;
        void refreshLoaded();
      }
    }
  }

  async function refreshLoaded() {
    if (loadingRef.current) {
      pendingRetainRef.current = true;
      return;
    }
    const loadedCount = Math.max(episodesRef.current.length, 1);
    loadingRef.current = true;
    const requestedRefresh = loadedRefreshRef.current;
    setError("");
    try {
      const page = await loadRetainedPages(
        (offset) => api.seriesEpisodes(summary.instanceId, summary.arrSeriesId, offset, 50, workRef.current),
        loadedCount,
      );
      if (requestedRefresh === loadedRefreshRef.current) {
        episodesRef.current = page.items;
        setEpisodes(page.items);
        setNextOffset(page.nextOffset);
      }
    } catch (cause) {
      if (requestedRefresh === loadedRefreshRef.current) {
        setError(cause instanceof Error ? cause.message : "Episodes could not be loaded.");
      }
    } finally {
      loadingRef.current = false;
      if (pendingRefreshResetRef.current) {
        pendingRefreshResetRef.current = false;
        pendingRetainRef.current = false;
        void loadEpisodes(true);
      } else if (pendingRetainRef.current) {
        pendingRetainRef.current = false;
        void refreshLoaded();
      }
    }
  }

  useEffect(() => {
    if (!focusId) return;
    setOpen(true);
    void loadEpisodes(true);
  }, [focusId]);

  useEffect(() => {
    if (open && needsFocusedPage(focusId, episodes, nextOffset)) void loadEpisodes();
  }, [focusId, open, episodes, nextOffset]);

  useEffect(() => {
    if (loadedRefreshRef.current === refreshVersion) return;
    loadedRefreshRef.current = refreshVersion;
    setEpisodes([]);
    setNextOffset(0);
    setError("");
    if (!open) return;
    if (loadingRef.current) pendingRefreshResetRef.current = true;
    else void loadEpisodes(true);
  }, [refreshVersion]);

  function toggle() {
    const next = !open;
    setOpen(next);
    if (next && episodes.length === 0) void loadEpisodes(true);
  }

  return (
    <div className="glass series-block mt-5">
      <div className="series-head">
        <button type="button" className="series-toggle" aria-expanded={open} onClick={toggle}>
          <span className="series-chevron" aria-hidden="true">{open ? "▾" : "▸"}</span>
          <span>
            <span className="series-title">{summary.showTitle}</span>
            <span className="series-meta">
              <span>{summary.instanceName} · {summary.episodeCount} episodes</span>
              <span className="mt-1 block">
                <LibraryHealthCounts
                  healthyCount={summary.healthyCount}
                  suggestionCount={summary.suggestionCount}
                />
              </span>
            </span>
          </span>
        </button>
        {summary.links?.map((link) => (
          <a
            key={link.href}
            className="btn-secondary"
            href={link.href}
            target="_blank"
            rel="noreferrer"
          >
            {link.label}
          </a>
        ))}
        <button className="btn-secondary" type="button" onClick={toggle}>
          {open ? "Collapse" : "Expand"}
        </button>
        <EncodeTargetSelect
          value={summary.videoTarget ?? null}
          houseTarget={houseVideoTarget}
          av1Available={av1Available}
          tip="Chooses HEVC or AV1 for automatic Suggestions on every episode, including later imports. House default follows the TV target in Settings."
          onChange={(videoTarget) => {
            void api.setSeriesVideoTarget(summary.instanceId, summary.arrSeriesId, videoTarget).then((result) => {
              onPatch({
                videoTarget,
                healthyCount: result.healthyCount,
                suggestionCount: result.suggestionCount,
              });
              onMsg("Encode target saved.");
              if (open) void refreshLoaded();
            }).catch((cause: Error) => onMsg(cause.message));
          }}
        />
        <AudioMixSelect
          value={summary.audioMix ?? null}
          tip="Prefer stereo replaces surround with AAC stereo built from the surround mix and drops the original mix, including a stereo track that was already on the file. Keep surround turns that off. House default follows Settings. When Add stereo from surround audio is on, Polisharr adds an AAC stereo track and keeps the original mix."
          onChange={(audioMix) => {
            void api.setSeriesAudioMix(summary.instanceId, summary.arrSeriesId, audioMix).then((result) => {
              onPatch({
                audioMix,
                healthyCount: result.healthyCount,
                suggestionCount: result.suggestionCount,
              });
              onMsg("Preferred audio saved.");
              if (open) void refreshLoaded();
            }).catch((cause: Error) => onMsg(cause.message));
          }}
        />
        <EncodeNodeSelect
          nodes={nodes}
          value={encodeNodeId}
          defaultNodeId={defaultNodeId}
          need={summary.videoTarget === "av1" || (!summary.videoTarget && houseVideoTarget === "av1") ? "av1" : "hevc"}
          onChange={onEncodeNodeChange}
        />
        <button
          className="btn whitespace-nowrap"
          type="button"
          onClick={() => {
            void api.optimizeShow(summary.instanceId, summary.arrSeriesId, encodeNodeId || undefined).then((result) => {
              const counts = result as { queued: number; skipped: number };
              onMsg(`Queued ${counts.queued}. Skipped ${counts.skipped}.`);
              if (open) void refreshLoaded();
            }).catch((cause: Error) => onMsg(cause.message));
          }}
        >
          Optimize all episodes
        </button>
        <Tip label="Optimize all episodes">Queues that show without expanding it.</Tip>
        <button
          className="btn-secondary danger whitespace-nowrap"
          type="button"
          onClick={() => {
            if (!window.confirm(untrackConfirm("Sonarr", summary.showTitle, "series"))) return;
            void api.untrackSeries(summary.instanceId, summary.arrSeriesId).then(() => {
              onMsg("Sonarr removed this series and deleted its files.");
              onPatch({ episodeCount: 0, healthyCount: 0, suggestionCount: 0 });
              setEpisodes([]);
              setNextOffset(null);
            }).catch((cause: Error) => onMsg(cause.message));
          }}
        >
          Remove this series from Sonarr
        </button>
        <Tip label="Remove this series from Sonarr">Deletes its files and stops Sonarr from keeping the show.</Tip>
      </div>
      <div className="space-y-2 px-3 pb-3">
        <div className="flex max-w-full flex-wrap items-end gap-2">
          <RestorationModeSelect mode={mode} onChange={setMode} disabled={restoring} />
          {mode === "auto" && <ScanDepthSelect depth={depth} onChange={setDepth} disabled={restoring} />}
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-muted">Restoration preset</span>
            <select aria-label={`Restoration preset for ${summary.showTitle}`} className="max-w-full" disabled={restoring}
              value={preset} onChange={(event) => {
                if (isRestoration(event.target.value)) setPreset(event.target.value);
              }}>
              {Object.keys(restorationLabels).filter(isRestoration).map((id) =>
                <option key={id} value={id}>{restorationPresetLabel(id, mode)}</option>)}
            </select>
          </label>
          <button className="btn" type="button" disabled={restoring} onClick={() => void restoreSeries()}>
            {scanning ? (remaining == null ? "Checking video…" : `Checking ${remaining} remaining…`)
              : restoring ? "Preparing restoration…" : "Restore series"}
          </button>
          {scanning && <button type="button" className="btn-secondary" onClick={cancelScan}>Cancel scan</button>}
        </div>
        {mode === "force" && <p className="help text-warn">{forceRestorationWarning}</p>}
        {mode === "upscale" && <p className="help">Polisharr scales eligible smaller files to 1080p without deinterlacing.</p>}
      </div>
      {open && (
        <div className="series-table-wrap">
          <div className="px-3 pb-2 pt-1">
            <LibraryWorkFilter
              work={work}
              noun="episodes"
              onWorkChange={(next) => {
                setWork(next);
                setEpisodes([]);
                setNextOffset(0);
                workRef.current = next;
                void loadEpisodes(true);
              }}
            />
          </div>
          {error && (
            <div className="p-3 text-sm text-rose-400">
              {error} <button className="btn-secondary ml-2" type="button" onClick={() => void loadEpisodes(true)}>Retry</button>
            </div>
          )}
          <table className="dense">
            <thead>
              <tr>
                <th>Episode</th>
                <LibraryMediaHeaders actionsTip="Exempt keeps that file off the size cap so Polisharr only offers language cleanup and stereo." />
              </tr>
            </thead>
            <tbody>
              {episodes.map((item) => (
                <tr key={item.id} id={item.id}>
                  <td className="min-w-52">
                    <Link className="font-medium leading-snug text-ink hover:text-accent" to={item.href || `/series/episodes/${item.id}`}>
                      {item.displayTitle}
                    </Link>
                    {item.sharedFileLabel ? (
                      <div className="mt-1">
                        <Pill>{item.sharedFileLabel}</Pill>
                      </div>
                    ) : null}
                  </td>
                  <LibraryMediaCells
                    item={item}
                    onDone={() => void refreshLoaded()}
                    onHealth={(health) => onPatch({
                      healthyCount: health.healthyCount,
                      suggestionCount: health.suggestionCount,
                    })}
                  />
                </tr>
              ))}
            </tbody>
          </table>
          {episodes.length === 0 && !error && (
            <div className="p-3 text-sm text-muted">
              {nextOffset === 0 ? "Loading episodes…" : work ? "Nothing needs work. Every episode is healthy." : "No episodes in this show."}
            </div>
          )}
          {nextOffset != null && episodes.length > 0 && (
            <div className="p-3 text-center">
              <button className="btn-secondary" type="button" onClick={() => void loadEpisodes()}>Load more episodes</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
