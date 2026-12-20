import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, cachedGet, formatGbHour, formatSize, type ClusterNode, type NodesPayload, type SuggestionFilters, type SuggestionRow } from "../api";
import { ConfirmAll, DetailToggle, LoadedSelection, SizeComparison } from "../components/DecisionControls";
import { EncodeNodeSelect } from "../components/EncodeNodeSelect";
import { Icons } from "../components/icons";
import { Poster, StateLabel } from "../components/ListControls";
import { PagedListControls } from "../components/PagedListControls";
import { ListSearch } from "../components/Search";
import { PageHead } from "../components/Shell";
import { PlanSummary, SuggestionPlan } from "../components/SuggestionPlan";
import { FilterChip, Tip } from "../components/ui";
import { ANY_OPEN_NODE_ID, bulkEncodeNeed, capableEncodeNodes } from "../encode-node";
import { queueAllConfirmCopy, queueBatchCopy, selectLoaded, suggestionViewIsFiltered, toggleRange } from "../suggestion-selection";
import { useListParams } from "../use-list-params";
import { usePagedList } from "../use-paged-list";

type RowAction = "queue" | "dismiss";

export function SuggestionsPage() {
  const { params, query, setQuery, setSort, update } = useListParams();
  const sort = params.get("sort") === "savings" ? "savings" : "title";
  const [typing, setTyping] = useState(false);
  const [searchKey, setSearchKey] = useState(0);
  const filters = useMemo(() => readFilters(params), [params]);
  const [showFilters, setShowFilters] = useState(() => Object.keys(filters).length > 0);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState<{ text: string; id?: string }>();
  const cachedNodes = cachedGet<NodesPayload>("/api/nodes");
  const [nodes, setNodes] = useState<ClusterNode[]>(cachedNodes?.nodes ?? []);
  const [nodeError, setNodeError] = useState("");
  const [defaultNodeId, setDefaultNodeId] = useState(cachedNodes?.defaultEncodeNodeId ?? "");
  const [node, setNode] = useState(cachedNodes?.defaultEncodeNodeId ?? "");

  useEffect(() => {
    void api.nodes().then((payload) => {
      setNodes(payload.nodes);
      setDefaultNodeId(payload.defaultEncodeNodeId);
      setNode(payload.defaultEncodeNodeId);
    }).catch(() => setNodeError("Could not load encode nodes. Jobs will use the default setting."));
  }, []);

  const cacheParams = new URLSearchParams({ q: query, offset: "0", limit: "50", sort });
  for (const [key, value] of Object.entries(filters)) if (value !== undefined) cacheParams.set(key, String(value));
  const list = usePagedList({
    queryKey: JSON.stringify([query, filters, sort]),
    cacheKey: `/api/suggestions?${cacheParams}`,
    loadPage: (offset, limit, signal) => api.suggestions(query, filters, offset, limit, sort, signal),
    keyOf: (row: SuggestionRow) => row.id,
  });
  const { items, total } = list;
  const available = items.filter((item) => !item.destination);
  const loadedIds = available.map((item) => item.id);
  const chosen = available.filter((item) => selected[item.id]);
  const need = bulkEncodeNeed(available.map((item) => item.actions.includes("transcode") ? item.after.codec?.toLowerCase() : null));
  const capable = capableEncodeNodes(nodes, need);
  const nodeId = nodes.length <= 1 ? node || undefined
    : node === ANY_OPEN_NODE_ID || capable.some((n) => n.id === node) ? node : capable[0]?.id ?? ANY_OPEN_NODE_ID;
  const filtered = typing || suggestionViewIsFiltered(query, filters);
  const filterCount = Object.values(filters).filter(Boolean).length;
  const locked = busy || typing;
  const canQueue = !locked && (available.length > 0 || list.nextOffset != null);
  const direct = items[0]?.writeMode === "direct";

  function resetSelection() {
    setSelected((current) => Object.keys(current).length ? {} : current);
    setAnchorId(null);
    setMessage("");
    setError(undefined);
  }

  function clearFilters() {
    setSearchKey((key) => key + 1);
    update({ ...filterParams({}), q: undefined });
    resetSelection();
  }

  function changeSort(value: string) {
    resetSelection();
    setSort(value);
  }

  async function run(action: () => Promise<string>, item?: SuggestionRow) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    setMessage("");
    try {
      const text = await action();
      setMessage(text);
      setSelected((current) => item ? selectLoaded([item.id], current, false) : {});
      setAnchorId(null);
      await list.refresh();
    } catch (cause) {
      setError({ id: item?.id, text: cause instanceof Error ? cause.message : "Could not update suggestions." });
    } finally {
      setBusy(false);
    }
  }

  function queueBatch(which: "selected" | "next" | "all") {
    if (locked) return;
    void run(async () => {
      const result = which === "selected"
        ? await api.queueSelected(chosen.map((row) => row.id), nodeId)
        : await api.queueFiltered(query, filters, nodeId, which === "next" ? { sort, limit: 10 } : { sort });
      return queueBatchCopy(result.queued, result.skipped);
    });
  }

  function apply(item: SuggestionRow, action: RowAction) {
    void run(async () => {
      if (action === "dismiss") {
        await api.dismiss(item.id);
        return `Dismissed the suggestion for ${item.displayTitle}.`;
      }
      await api.queue({ suggestionId: item.id, assignedNodeId: nodeId });
      return `Queued ${item.displayTitle}.`;
    }, item);
  }

  // A disabled fieldset locks the previous results without rendering every row on the first key.
  const rows = useMemo(() => (
    <tbody>
      {items.map((item) => <Suggestion key={item.id} item={item} locked={busy}
        checked={!item.destination && Boolean(selected[item.id])} onSelect={(range) => {
          const checked = !selected[item.id];
          setSelected((current) => range ? toggleRange(loadedIds, current, anchorId, item.id, checked)
            : selectLoaded([item.id], current, checked));
          setAnchorId(item.id);
        }} onAction={(action) => apply(item, action)} error={error?.id === item.id ? error.text : undefined} />)}
    </tbody>
  ), [items, busy, selected, anchorId, error, nodeId]);

  return (
    <>
      <section className="collection decisions">
        <PageHead title="Suggestions">
          <div className="button-row">
            {items.length > 0 && <span className="write-mode">
              <StateLabel tone={direct ? "warn" : "neutral"}>{direct ? "Replace originals automatically" : "Review before replacing"}</StateLabel>
              <Tip label="Finished files">{direct
                ? "Direct write is on. Polisharr checks this setting when a job starts and replaces the original after it checks the finished copy."
                : "Polisharr checks this setting when a job starts. Finished copies go to Review until you choose Keep or Discard."}</Tip>
            </span>}
            <button className="btn-secondary" type="button" aria-label="Refresh" disabled={busy || list.loading} onClick={() => void list.refresh()}>
              {Icons.refresh()}<span>Refresh</span>
            </button>
          </div>
        </PageHead>
        <div className="list-toolbar suggestion-tools">
          <strong>{total.toLocaleString()} {total === 1 ? "suggestion" : "suggestions"}</strong>
          <ListSearch key={searchKey} label="Search suggestions" value={query} onQuery={setQuery}
            onPending={(pending) => { if (pending) resetSelection(); setTyping(pending); }} />
          <button className="btn-secondary" type="button" aria-expanded={showFilters} onClick={() => setShowFilters(!showFilters)}>
            {Icons.sliders()} Filters{filterCount ? ` (${filterCount})` : ""}
          </button>
          <select value={sort} aria-label="Sort suggestions" onChange={(e) => changeSort(e.target.value)}>
            <option value="title">Title A to Z</option><option value="savings">Largest savings</option>
          </select>
          {filtered && <button type="button" className="section-link" onClick={clearFilters}>{Icons.close()} Clear</button>}
        </div>
        {showFilters && <Filters filters={filters} onChange={(next) => { resetSelection(); update(filterParams(next)); }} />}
        {nodeError && <p className="job-warning" role="alert">{nodeError}</p>}
        {message && <p className="decision-message" role="status">{message}</p>}
        {error && !error.id && <p className="form-error" role="alert">{error.text}</p>}
        {!items.length && list.loading && <div className="empty">Loading suggestions…</div>}
        {!items.length && !list.loading && !list.error && <div className="list-panel decision-empty">
          {filtered ? Icons.search() : Icons.check()}
          <strong>{filtered ? "No Matching Suggestions" : "No Open Suggestions"}</strong>
          {filtered ? <button className="btn-secondary" type="button" onClick={clearFilters}>Clear search and filters</button> : <>
            <p>Polisharr lists files here when an inspection finds a change to suggest.</p>
            <div className="button-row">
              <Link className="btn-secondary" to="/movies">{Icons.film()}Movies</Link>
              <Link className="btn-secondary" to="/series">{Icons.series()}Series</Link>
            </div>
          </>}
        </div>}
        {items.length > 0 && (
          <div className="list-panel">
            <div className="decision-bulk">
              <LoadedSelection label="Select loaded suggestions" disabled={locked} total={available.length} count={chosen.length}
                onChange={(on) => { setSelected(selectLoaded(loadedIds, {}, on)); setAnchorId(null); }}>
                <SelectionSummary chosen={chosen} />
              </LoadedSelection>
              <div className="decision-node">
                <EncodeNodeSelect nodes={nodes} value={node} defaultNodeId={defaultNodeId} need={need} onChange={setNode} disabled={busy} />
              </div>
              <div className="button-row">
                <button className="btn-secondary" type="button" disabled={!canQueue} onClick={() => queueBatch("next")}>Queue next 10</button>
                <button className="btn-secondary" type="button" disabled={!canQueue} onClick={() => setConfirmAll(true)}>Queue all ({total})</button>
                <button className="btn" type="button" disabled={locked || !chosen.length} onClick={() => queueBatch("selected")}>
                  {Icons.queue()}Queue selected ({chosen.length})
                </button>
                <Tip label="Queue suggestions">Shift-click to select a range. Queue next 10 takes up to ten available files in this order. Queue all includes every matching page and asks for confirmation.</Tip>
              </div>
            </div>
            <fieldset disabled={typing} className="suggestion-results">
              <table className="suggestion-list">
                <thead><tr>
                  <th>Title &amp; source</th>
                  <th>Planned changes</th>
                  <th aria-sort={sort === "savings" ? "descending" : undefined}>
                    <button type="button" onClick={() => changeSort(sort === "savings" ? "title" : "savings")}>Estimated size</button>
                  </th>
                  <th>Actions</th>
                </tr></thead>
                {rows}
              </table>
            </fieldset>
          </div>
        )}
        <PagedListControls loading={list.loading} error={list.error} nextOffset={list.nextOffset} noun="suggestions" onLoadMore={list.loadMore} onRetry={list.reload} />
      </section>
      {confirmAll && <ConfirmAll action="Queue all" title="Queue All Suggestions?" onCancel={() => setConfirmAll(false)}
        onConfirm={() => { setConfirmAll(false); queueBatch("all"); }}>
        {queueAllConfirmCopy(total, filtered, direct)}
      </ConfirmAll>}
    </>
  );
}

function SelectionSummary({ chosen }: { chosen: SuggestionRow[] }) {
  if (!chosen.length) return <>Select loaded</>;
  const files = new Map<string, SuggestionRow>();
  for (const item of chosen) {
    if (!files.has(item.fileItemId)) files.set(item.fileItemId, item);
  }
  const estimated = [...files.values()].filter((item) => item.estimatedSavingsBytes != null);
  const savings = estimated.reduce((sum, item) => sum + (item.estimatedSavingsBytes ?? 0), 0);
  const scope = estimated.length < files.size ? ` for ${estimated.length} of ${files.size} files` : "";
  return (
    <>
      {chosen.length} selected
      {files.size < chosen.length && <small>{files.size} distinct {files.size === 1 ? "file" : "files"}</small>}
      <small>{estimated.length ? `Est. savings of ${formatSize(savings)}${scope}` : "No size estimates"}</small>
    </>
  );
}

function Suggestion({ item, locked, checked, onSelect, onAction, error }: {
  item: SuggestionRow;
  locked: boolean;
  checked: boolean;
  onSelect: (range: boolean) => void;
  onAction: (action: RowAction) => void;
  error?: string;
}) {
  const [open, setOpen] = useState(false);
  const { destination, now, after } = item;
  const active = destination === "queue" || destination === "review";
  return (
    <>
      <tr data-selected={checked} className="suggestion-entry">
        <td>
          <div className="suggestion-title">
            <input type="checkbox" checked={checked} disabled={locked || !!destination} aria-label={`Select ${item.displayTitle}`}
              onChange={() => undefined} onClick={(e) => onSelect(e.shiftKey)} />
            <Link className="media-title" to={item.href}>
              <Poster itemId={item.hasPoster ? item.itemId : null} series={item.type === "episode"} />
              <span>{item.displayTitle}
                <small>{[item.instanceName, now.quality || item.quality].filter(Boolean).join(" · ")}</small>
              </span>
            </Link>
          </div>
        </td>
        <td>
          <PlanSummary item={item} />
          <DetailToggle open={open} title={item.displayTitle} onClick={() => setOpen(!open)}>Plan details</DetailToggle>
        </td>
        <td>
          <SizeComparison before={now.sizeBytes} after={after.sizeBytes} estimate
            fallback={destination === "search" ? "Search only" : after.sizePerHourGb
              ? `Target ${formatGbHour(after.sizePerHourGb)}` : "No size estimate"} />
        </td>
        <td>
          <div className="suggestion-actions">
            {active ? <Link className="section-link" to={`/${destination}`}>{destination === "review" ? "In Review" : "In queue"}{Icons.chevron()}</Link>
              : destination === "search" ? <Link className="btn-secondary" to={item.href}>Open title</Link>
              : <button className="btn" type="button" disabled={locked} onClick={() => onAction("queue")}>{Icons.queue()}Queue</button>}
            {!active && <button className="dismiss" type="button" disabled={locked} onClick={() => onAction("dismiss")}>{Icons.close()}Dismiss</button>}
          </div>
        </td>
      </tr>
      {(item.warning || error || open) && <tr data-selected={checked} className="suggestion-extra"><td colSpan={4}>
        {item.warning && <p className="decision-warning">{Icons.flag()}{item.warning}</p>}
        {error && <p role="alert" className="form-error">{error}</p>}
        {open && <SuggestionPlan item={item} />}
      </td></tr>}
    </>
  );
}

const filterOptions = [
  ["type", "Type", [["", "Movies and TV"], ["movie", "Movies"], ["episode", "TV episodes"]]],
  ["resolution", "Resolution", [["", "Any resolution"], ["1080p", "1080p"], ["4k", "4K"]]],
  ["hdr", "HDR", [["", "HDR and SDR"], ["hdr", "HDR"], ["sdr", "SDR"]]],
  ["codec", "Codec", [["", "Any codec"], ["h264", "H.264"], ["hevc", "HEVC"], ["av1", "AV1"]]],
] as const;
const flags = [["overCap", "Over cap"], ["extraTracks", "Extra tracks"], ["exempt", "Exempt"], ["hardwareWarning", "Hardware warnings"]] as const;

function readFilters(params: URLSearchParams): SuggestionFilters {
  const filters: SuggestionFilters = {};
  for (const [key, , options] of filterOptions) {
    const option = options.find(([value]) => value === params.get(key));
    if (option?.[0]) Object.assign(filters, { [key]: option[0] });
  }
  for (const [key] of flags) if (params.get(key) === "true") filters[key] = true;
  return filters;
}

function filterParams(filters: SuggestionFilters) {
  const params: Record<string, string | undefined> = {};
  for (const [key] of filterOptions) params[key] = filters[key];
  for (const [key] of flags) params[key] = filters[key] ? "true" : undefined;
  return params;
}

function Filters({ filters, onChange }: { filters: SuggestionFilters; onChange: (value: SuggestionFilters) => void }) {
  return (
    <div className="list-panel suggestion-filters">
      {filterOptions.map(([key, label, options]) => (
        <select key={key} aria-label={label} value={filters[key] ?? ""} onChange={(e) => {
          const option = options.find(([value]) => value === e.target.value);
          if (option) onChange({ ...filters, [key]: option[0] || undefined });
        }}>
          {options.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
        </select>
      ))}
      <div className="button-row">
        {flags.map(([key, label]) => <FilterChip key={key} pressed={!!filters[key]}
          onToggle={() => onChange({ ...filters, [key]: filters[key] ? undefined : true })}>{label}</FilterChip>)}
      </div>
    </div>
  );
}
