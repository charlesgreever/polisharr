import { memo, useEffect, useState } from "react";
import { EpisodeVerification } from "../components/EpisodeVerification";
import { ListSearch } from "../components/Search";
import { useListParams } from "../use-list-params";
import { api, cachedGet, type ClusterNode, type LibraryRow, type NodesPayload, type SeriesSummary, type SettingsPayload } from "../api";
import { EncodeNodeSelect } from "../components/EncodeNodeSelect";
import { Poster } from "../components/ListControls";
import { Icons } from "../components/icons";
import { PagedListControls } from "../components/PagedListControls";
import { usePagedList } from "../use-paged-list";
import { ANY_OPEN_NODE_ID, capableEncodeNodes } from "../encode-node";
import { PageHead } from "../components/Shell";
import { RefreshLibrary } from "../components/RefreshLibrary";
import { AudioMixSelect } from "../components/AudioMixSelect";
import { EncodeTargetSelect } from "../components/EncodeTargetSelect";
import { LibraryHealthCounts, LibraryWorkFilter } from "../components/LibraryHealthPills";
import { LibraryMediaRow, LibraryMediaHeaders } from "../components/LibraryMediaCells";
import { ActionNote, Tip } from "../components/ui";
import { needsFocusedPage } from "../library-pages";
import { untrackConfirm } from "../library-replace";

export function SeriesPage() {
  const { params, query, setQuery, work, setWork, setSort } = useListParams();
  const requested = params.get("sort");
  const sort = requested === "episodes" || requested === "suggestions" ? requested : "title";
  const focus = query || work ? null : params.get("focus");
  const cacheKey = `/api/library/series?offset=0&limit=50&sort=${sort}${work ? "&work=1" : ""}${query ? `&q=${encodeURIComponent(query)}` : ""}`;
  const list = usePagedList({
    loadPage: (offset, limit, signal) => api.series(offset, limit, sort, work, query, signal),
    keyOf: (row: SeriesSummary) => row.key,
    queryKey: JSON.stringify([sort, work, query]),
    cacheKey,
  });
  const cachedSettings = cachedGet<SettingsPayload>("/api/settings");
  const cachedNodes = cachedGet<NodesPayload>("/api/nodes");
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [houseVideoTarget, setHouseVideoTarget] = useState<"hevc" | "av1">(
    cachedSettings?.tvVideoTarget === "av1" ? "av1" : "hevc",
  );
  const [av1Available, setAv1Available] = useState(Boolean(cachedNodes?.av1Available));
  const [nodes, setNodes] = useState<ClusterNode[]>(cachedNodes?.nodes ?? []);
  const [defaultNodeId, setDefaultNodeId] = useState(cachedNodes?.defaultEncodeNodeId ?? "");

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
    let current = true;
    void api.title(focus).then(({ item }) => {
      if (!current) return;
      if (item.type === "episode" && item.arrSeriesId != null) {
        setFocusKey(`${item.instanceId}:${item.arrSeriesId}`);
      }
    }).catch(() => { if (current) setFocusKey(null); });
    return () => { current = false; };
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
        <ListSearch label="Search series" value={query} onQuery={setQuery} />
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
        <div className="empty">{list.loading ? "Loading series…" : query ? "No shows match this search." : work ? "Every episode is healthy."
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

const SeriesGroup = memo(function SeriesGroup({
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
      await Promise.all([onRefresh(), open && episodes.refresh()]);
    } catch (error) {
      setNote({ tone: "bad", text: error instanceof Error ? error.message : "Could not update the show." });
    } finally {
      setBusy(false);
    }
  }

  const [open, setOpen] = useState(Boolean(focusId));
  const [openedAt, setOpenedAt] = useState<number>();
  const [work, setWork] = useState(false);
  const [query, setQuery] = useState("");
  const episodes = usePagedList({
    enabled: open || openedAt === refreshVersion,
    queryKey: JSON.stringify([refreshVersion, work, query]),
    loadPage: (offset, limit, signal) =>
      api.seriesEpisodes(summary.instanceId, summary.arrSeriesId, offset, limit, work, query, signal),
    keyOf: (item: LibraryRow) => item.id,
  });

  useEffect(() => {
    if (!focusId) return;
    setOpen(true);
    setWork(false);
    setQuery("");
  }, [focusId]);

  useEffect(() => {
    if (open && !work && !query && needsFocusedPage(focusId, episodes.items, episodes.nextOffset)) {
      void episodes.loadMore();
    }
  }, [focusId, open, work, query, episodes.items, episodes.nextOffset, episodes.loadMore]);

  function toggle() {
    setOpenedAt(refreshVersion);
    setOpen(!open);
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
            <button className="btn" type="button" disabled={busy || !summary.suggestionCount}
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
      {optionsOpen && <div className="show-options">
        <div className="option-row">
          <EncodeNodeSelect nodes={nodes} value={encodeNodeId} defaultNodeId={defaultNodeId}
            need={need} onChange={setNodeId} disabled={busy} />
          {summary.links?.map((link) => (
            <a key={link.href} className="btn-secondary" href={link.href} target="_blank" rel="noreferrer">
              {Icons.open()} {link.label}
            </a>
          ))}
          <button className="btn-secondary danger" type="button" disabled={busy} onClick={() => {
            if (!window.confirm(untrackConfirm("Sonarr", summary.showTitle, "series"))) return;
            void change(async () => {
              await api.untrackSeries(summary.instanceId, summary.arrSeriesId);
              return "Sonarr removed this series and deleted its files.";
            });
          }}>
            {Icons.trash()} Remove this series from Sonarr
          </button>
        </div>
      </div>}
      {open && (
        <div className="episode-list">
          <EpisodeVerification instance={summary.instanceId} series={summary.arrSeriesId} />
          <div className="episode-toolbar list-toolbar">
            <LibraryWorkFilter work={work} noun="episodes" onWorkChange={setWork} />
            <ListSearch label={`Search episodes of ${summary.showTitle}`} placeholder="Episode title or S01E02"
              value={query} onQuery={setQuery} />
            {query && episodes.loaded && <span role="status">{episodes.total.toLocaleString()} matching</span>}
          </div>
          <table className="library-table">
            <thead>
              <tr>
                <th>Episode</th>
                <LibraryMediaHeaders actionsTip="Exempt keeps that file off the size cap so Polisharr only offers language cleanup and stereo." />
              </tr>
            </thead>
            <tbody>
              {episodes.items.map((item) => (
                <LibraryMediaRow
                  key={item.id}
                  item={item}
                  onDone={() => { void episodes.refresh(); void onRefresh(); }}
                />
              ))}
            </tbody>
          </table>
          {episodes.items.length === 0 && !episodes.error && (
            <div className="p-3 text-sm text-muted">
              {episodes.loading ? "Loading episodes…" : query ? "No episodes match this search."
                : work ? "Every episode is healthy." : "No episodes in this show."}
            </div>
          )}
          <PagedListControls loading={episodes.loading} error={episodes.error} nextOffset={episodes.nextOffset}
            noun="episodes" onLoadMore={episodes.loadMore} onRetry={episodes.refresh} />
        </div>
      )}
    </article>
  );
});
