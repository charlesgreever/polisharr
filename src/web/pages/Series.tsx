import { isRestoration, restorationLabels, type Restoration, type RestorationMode, type ScanDepth } from "../../restoration";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, type ClusterNode, type LibraryRow, type SeriesSummary, type SeriesSort } from "../api";
import { EncodeNodeSelect } from "../components/EncodeNodeSelect";
import { Poster } from "../components/ListControls";
import { Icons } from "../components/icons";
import { PagedListControls } from "../components/PagedListControls";
import { usePagedList } from "../use-paged-list";
import { ANY_OPEN_NODE_ID, capableEncodeNodes } from "../encode-node";
import { PageHead } from "../components/Shell";
import { forceRestorationWarning, RestorationModeSelect, restorationPresetLabel, ScanDepthSelect } from "../components/RestorationControls";
import { RefreshLibrary } from "../components/RefreshLibrary";
import { AudioMixSelect } from "../components/AudioMixSelect";
import { EncodeTargetSelect } from "../components/EncodeTargetSelect";
import { LibraryHealthCounts, LibraryWorkFilter } from "../components/LibraryHealthPills";
import { LibraryMediaRow, LibraryMediaHeaders } from "../components/LibraryMediaCells";
import { ActionNote, Tip } from "../components/ui";
import { loadRetainedPages, mergePage, needsFocusedPage } from "../library-pages";
import { untrackConfirm } from "../library-replace";

export function SeriesPage() {
  const [sort, setSort] = useState<SeriesSort>("title");
  const [work, setWork] = useState(false);
  const list = usePagedList({
    loadPage: (offset, limit) => api.series(offset, limit, sort, work),
    keyOf: (row: SeriesSummary) => row.key,
    queryKey: `${sort}-${work}`,
  });
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [houseVideoTarget, setHouseVideoTarget] = useState<"hevc" | "av1">("hevc");
  const [av1Available, setAv1Available] = useState(false);
  const [nodes, setNodes] = useState<ClusterNode[]>([]);
  const [defaultNodeId, setDefaultNodeId] = useState("");
  const [searchParams] = useSearchParams();
  const focus = searchParams.get("focus");

  useEffect(() => {
    void api.settings().then((settings) => {
      setHouseVideoTarget(settings.tvVideoTarget === "av1" ? "av1" : "hevc");
    }).catch(() => undefined);
    void api.nodes().then((payload) => {
      setAv1Available(Boolean(payload.av1Available));
      setNodes(payload.nodes);
      setDefaultNodeId(payload.defaultEncodeNodeId);
    }).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!focus) {
      setFocusKey(null);
      return;
    }
    setWork(false);
    void api.title(focus).then(({ item }) => {
      if (item.type === "episode" && item.arrSeriesId != null) {
        setFocusKey(`${item.instanceId}:${item.arrSeriesId}`);
      }
    }).catch(() => setFocusKey(null));
  }, [focus]);

  useEffect(() => {
    if (focusKey && !work && !list.items.some((row) => row.key === focusKey) && list.nextOffset != null) {
      void list.loadMore();
    }
  }, [focusKey, work, list.items, list.nextOffset]);

  function refreshed() {
    setRefreshVersion((version) => version + 1);
    void list.reload();
  }

  return (
    <section className="collection">
      <PageHead title="Series">
        <RefreshLibrary onDone={refreshed} />
      </PageHead>
      <div className="list-toolbar">
        <strong>{list.total.toLocaleString()} {list.total === 1 ? "show" : "shows"}</strong>
        <LibraryWorkFilter noun="series" work={work} onWorkChange={setWork} />
        <label className="list-sort">Sort by
          <select value={sort} onChange={(event) => {
            const next = event.target.value;
            if (next === "title" || next === "episodes" || next === "suggestions") setSort(next);
          }}>
            <option value="title">Title (A–Z)</option>
            <option value="suggestions">Most suggestions</option>
            <option value="episodes">Most episodes</option>
          </select>
        </label>
      </div>
      {list.items.length === 0 && !list.error && (
        <div className="empty">{list.loading ? "Loading series…" : work ? "Every episode is healthy."
          : "Refresh the library to load shows from Sonarr."}</div>
      )}
      {list.items.length > 0 && (
        <div className="list-panel series-list">
          <div className="show-grid list-head">
            <span>Series</span>
            <span>Episode health</span>
            <span>Encode target<Tip label="Encode target">This format applies to all episodes, including future imports. Default follows the TV target in Settings.</Tip></span>
            <span>Preferred audio<Tip label="Preferred audio">Prefer stereo replaces the surround mix and existing stereo. Keep surround skips that change. House default uses Settings.</Tip></span>
            <span>Actions<Tip label="Optimize all episodes">Queue episodes with suggestions. Polisharr skips healthy files and work already in progress or in Review.</Tip></span>
          </div>
          {list.items.map((summary) => (
            <SeriesGroup
              key={summary.key}
              summary={summary}
              focusId={focusKey === summary.key ? focus : null}
              refreshVersion={refreshVersion}
              houseVideoTarget={houseVideoTarget}
              av1Available={av1Available}
              nodes={nodes}
              defaultNodeId={defaultNodeId}
              onRefresh={list.refresh}
            />
          ))}
        </div>
      )}
      <PagedListControls loading={list.loading} error={list.error} nextOffset={list.nextOffset}
        noun="shows" onLoadMore={list.loadMore} onRetry={list.reload} />
    </section>
  );
}

function SeriesGroup({
  summary, focusId, refreshVersion, houseVideoTarget, av1Available, nodes, defaultNodeId, onRefresh,
}: {
  summary: SeriesSummary;
  focusId: string | null;
  refreshVersion: number;
  houseVideoTarget: "hevc" | "av1";
  av1Available: boolean;
  nodes: ClusterNode[];
  defaultNodeId: string;
  onRefresh: () => Promise<void>;
}) {
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [nodeId, setNodeId] = useState("");
  const need = summary.videoTarget ?? houseVideoTarget;
  const capable = capableEncodeNodes(nodes, need);
  const selected = nodeId || defaultNodeId;
  const encodeNodeId = selected === ANY_OPEN_NODE_ID || capable.some((node) => node.id === selected)
    ? selected : capable[0]?.id ?? ANY_OPEN_NODE_ID;
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  function onMsg(text: string) {
    setNote({ tone: "ok", text });
  }

  async function change(action: () => Promise<string>) {
    setNote(null);
    setBusy(true);
    try {
      onMsg(await action());
      await onRefresh();
      if (open) await refreshLoaded();
    } catch (error) {
      setNote({ tone: "bad", text: error instanceof Error ? error.message : "Could not update the show." });
    } finally {
      setBusy(false);
    }
  }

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
      if (!controller.signal.aborted) setNote({ tone: "bad", text: cause instanceof Error ? cause.message : "Could not queue the series." });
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
    <article className="show-row">
      <div className="show-grid">
        <button type="button" className="series-toggle media-title" aria-expanded={open} onClick={toggle}>
          {Icons.chevron({ className: "show-chevron" })}
          <Poster itemId={summary.posterItemId} series />
          <span>{summary.showTitle}
            <small>{summary.instanceName} · {summary.episodeCount} {summary.episodeCount === 1 ? "episode" : "episodes"}</small>
          </span>
        </button>
        <div className="episode-health">
          <LibraryHealthCounts healthyCount={summary.healthyCount} suggestionCount={summary.suggestionCount} />
          <div className="health-track" aria-hidden="true">
            <span style={{ width: `${100 * summary.healthyCount / Math.max(1, summary.episodeCount)}%` }} />
            <span style={{ width: `${100 * summary.suggestionCount / Math.max(1, summary.episodeCount)}%` }} />
          </div>
        </div>
        <EncodeTargetSelect
          compact
          value={summary.videoTarget ?? null}
          houseTarget={houseVideoTarget}
          av1Available={av1Available}
          disabled={busy}
          onChange={(videoTarget) => void change(async () => {
            await api.setSeriesVideoTarget(summary.instanceId, summary.arrSeriesId, videoTarget);
            return "Encode target saved.";
          })}
        />
        <AudioMixSelect
          value={summary.audioMix ?? null}
          disabled={busy}
          onChange={(audioMix) => void change(async () => {
            await api.setSeriesAudioMix(summary.instanceId, summary.arrSeriesId, audioMix);
            return "Preferred audio saved.";
          })}
        />
        <div className="show-actions">
          <div className="button-row">
            <button className="btn" type="button" disabled={busy || restoring || !summary.suggestionCount}
              onClick={() => void change(async () => {
                const result = await api.optimizeShow(summary.instanceId, summary.arrSeriesId, nodes.length > 1 ? encodeNodeId : undefined);
                return `Queued ${result.queued}. Skipped ${result.skipped}.`;
              })}>
              {Icons.queue()} Optimize all episodes
            </button>
            <button className="btn-secondary show-options-toggle" type="button" aria-expanded={optionsOpen}
              aria-label={`Options for ${summary.showTitle}`} title="Series options" onClick={() => setOptionsOpen(!optionsOpen)}>
              {Icons.sliders()}
            </button>
          </div>
          {nodes.length > 1 && <small>{nodes.find((node) => node.id === encodeNodeId)?.name ?? "Any open node"}</small>}
        </div>
      </div>
      {note && <div className="show-note"><ActionNote tone={note.tone}>{note.text}</ActionNote></div>}
      <div className="show-options" hidden={!optionsOpen}>
        <div className="option-row">
          <EncodeNodeSelect nodes={nodes} value={encodeNodeId} defaultNodeId={defaultNodeId}
            need={need} onChange={setNodeId} disabled={busy} />
          {summary.links?.map((link) => (
            <a key={link.href} className="btn-secondary" href={link.href} target="_blank" rel="noreferrer">
              {Icons.open()} {link.label}
            </a>
          ))}
          <button className="btn-secondary danger" type="button" disabled={busy || restoring} onClick={() => {
            if (!window.confirm(untrackConfirm("Sonarr", summary.showTitle, "series"))) return;
            void change(async () => {
              await api.untrackSeries(summary.instanceId, summary.arrSeriesId);
              return "Sonarr removed this series and deleted its files.";
            });
          }}>
            {Icons.trash()} Remove this series from Sonarr
          </button>
        </div>
        <div className="option-row">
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
        <div className="episode-list">
          <div className="episode-toolbar">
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
          <table className="library-table">
            <thead>
              <tr>
                <th>Episode</th>
                <LibraryMediaHeaders actionsTip="Exempt keeps that file off the size cap so Polisharr only offers language cleanup and stereo." />
              </tr>
            </thead>
            <tbody>
              {episodes.map((item) => (
                <LibraryMediaRow
                  key={item.id}
                  item={item}
                  onDone={() => { void refreshLoaded(); void onRefresh(); }}
                />
              ))}
            </tbody>
          </table>
          {episodes.length === 0 && !error && (
            <div className="p-3 text-sm text-muted">
              {nextOffset === 0 ? "Loading episodes…" : work ? "Every episode is healthy." : "No episodes in this show."}
            </div>
          )}
          {nextOffset != null && episodes.length > 0 && (
            <div className="p-3 text-center">
              <button className="btn-secondary" type="button" onClick={() => void loadEpisodes()}>Load more episodes</button>
            </div>
          )}
        </div>
      )}
    </article>
  );
}
