import { useEffect, useState } from "react";
import { rangeLabel, readHistoryRange } from "../activity-dates";
import { Link, useSearchParams } from "react-router-dom";
import { api, formatGbHour, formatSize, type HistoryComparison, type HistoryRow } from "../api";
import { Icons } from "../components/icons";
import { StateLabel } from "../components/ListControls";
import { PagedListControls } from "../components/PagedListControls";
import { PageHead } from "../components/Shell";
import { channelLabel, hdrLabel } from "../title-display";
import { usePagedList } from "../use-paged-list";

type Outcome = HistoryRow["outcome"];
const outcomes: Record<Outcome, string> = {
  kept: "Kept", discarded: "Discarded", flagged: "Flagged", failed: "Failed",
  cancelled: "Cancelled", searched: "Search requested", removed: "Removed",
};

export function HistoryPage() {
  const [params, setParams] = useSearchParams();
  const range = readHistoryRange(params);
  const outcome = (Object.keys(outcomes) as Outcome[]).find((key) => key === params.get("outcome")) ?? "";
  function changeFilter(key: "outcome" | "range", value?: string) {
    const next = new URLSearchParams(params);
    if (key === "range") {
      next.delete("from");
      next.delete("until");
    } else if (value) next.set("outcome", value);
    else next.delete("outcome");
    setParams(next);
  }
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);
  const list = usePagedList({
    loadPage: (offset, limit) => api.history(offset, limit, outcome, query, range),
    keyOf: (row: HistoryRow) => row.id,
    queryKey: JSON.stringify([outcome, query, range]),
  });

  return (
    <section className="collection">
      <PageHead title="History">
        <button className="btn-secondary" type="button" disabled={list.loading} onClick={() => void list.refresh()}>
          {Icons.refresh()} Refresh
        </button>
      </PageHead>
      <div className="list-toolbar">
        <strong>{list.total.toLocaleString()} {list.total === 1 ? "event" : "events"}</strong>
        {range && (
          <button className="btn-secondary" type="button" aria-label="Clear date filter" onClick={() => changeFilter("range")}>
            {rangeLabel(range, true)} UTC {Icons.close()}
          </button>
        )}
        <label className="history-search">
          {Icons.search()}
          <input type="search" aria-label="Search history by title" placeholder="Search history by title"
            value={search} onChange={(event) => setSearch(event.target.value)} />
        </label>
        <select value={outcome} aria-label="Filter by outcome" onChange={(event) => changeFilter("outcome", event.target.value)}>
          <option value="">All outcomes</option>
          {Object.entries(outcomes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      {list.items.length === 0 && !list.error && (
        <div className="empty">
          {list.loading ? "Loading history…" : outcome || query || range ? "No events match these filters." : "No finished work yet."}
        </div>
      )}
      {list.items.length > 0 && <HistoryTable items={list.items} utc={Boolean(range)} />}
      <PagedListControls loading={list.loading} error={list.error} nextOffset={list.nextOffset} noun="events" onLoadMore={list.loadMore} onRetry={list.reload} />
    </section>
  );
}

export function HistoryTable({ items, utc = false }: { items: HistoryRow[]; utc?: boolean }) {
  return (
    <div className="list-panel history-list">
      <div className="history-grid list-head">
        <span>Title &amp; time</span><span>Outcome</span><span>File changes</span><span>Library space</span>
      </div>
      {items.map((row) => <HistoryEvent key={row.id} row={row} utc={utc} />)}
    </div>
  );
}

function HistoryEvent({ row, utc }: { row: HistoryRow; utc: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const { comparison, recovered, outcome } = row;
  const tone = outcome === "kept" ? "good" : outcome === "failed" ? "bad" : outcome === "flagged" ? "warn" : "neutral";
  const when = new Date(row.createdAt);
  return (
    <article className="history-event">
      <div className="history-grid">
        <div>
          {row.href ? <Link className="media-title" to={row.href}>{row.displayTitle}</Link> : <strong>{row.displayTitle}</strong>}
          <small><time dateTime={when.toISOString()} title={when.toLocaleString()}>
            {when.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: utc ? "UTC" : undefined })}{utc && " UTC"}
          </time></small>
        </div>
        <div>
          <StateLabel tone={tone}>{outcomes[outcome]}</StateLabel>
          {outcome === "kept" && comparison?.intentOrigin && <small>{comparison.intentOrigin === "direct" ? "Direct write" : "From Review"}</small>}
        </div>
        {comparison ? (
          <div className="change-summary">
            <strong>{changeSummary(comparison)}</strong>
            <small>{formatSize(comparison.before.sizeBytes)} {Icons.arrow()} {formatSize(comparison.after.sizeBytes)}</small>
          </div>
        ) : recovered ? (
          <div className="change-summary">
            <strong>Recovered details</strong>
            <small>{formatSize(recovered.beforeBytes)} {Icons.arrow()} {recovered.afterBytes ? formatSize(recovered.afterBytes) : "Size unknown"}</small>
          </div>
        ) : <div className="event-description">{eventDescription(row)}</div>}
        <SpaceChange row={row} />
        {(comparison || recovered) && (
          <button className="compare-button btn-secondary" type="button" aria-expanded={expanded}
            aria-label={`${expanded ? "Hide comparison" : "Compare files"} for ${row.displayTitle}`}
            onClick={() => setExpanded(!expanded)}>
            {expanded ? "Hide" : "Compare"} {Icons.down()}
          </button>
        )}
      </div>
      {comparison && expanded && <Comparison comparison={comparison} outcome={outcome} />}
      {recovered && expanded && <RecoveredComparison recovered={recovered} />}
    </article>
  );
}

function eventDescription(row: HistoryRow) {
  switch (row.outcome) {
    case "failed": return <span className="form-error">{row.error || "The job failed. No comparison available."}</span>;
    case "cancelled": return "Job cancelled. The original stayed in place.";
    case "searched": return "Requested a replacement search.";
    case "removed": return "Removed the title from the library.";
    case "flagged": return "Flagged a copy for review.";
    case "discarded": return "Discarded the review copy.";
    case "kept": return "Replaced the original. No comparison available.";
  }
}

export function changeSummary({ before, after }: HistoryComparison): string {
  const changes: string[] = [];
  if (before.codec && after.codec && before.codec.toLowerCase() !== after.codec.toLowerCase()) {
    changes.push(`${before.codec.toUpperCase()} → ${after.codec.toUpperCase()}`);
  } else if (after.videoEncoded) changes.push(`Re-encoded ${after.codec?.toUpperCase() || "video"}`);
  if (before.container && after.container && before.container !== after.container) {
    changes.push(`${before.container} → ${after.container}`);
  }
  if (before.audio && after.audio) {
    if (!before.audio.some((track) => track.channels === 2) && after.audio.some((track) => track.channels === 2)) {
      changes.push("Added stereo");
    } else if (audioLabels(before) !== audioLabels(after)) changes.push("Audio changed");
  }
  if (before.subtitles && after.subtitles && before.subtitles.join("|") !== after.subtitles.join("|")) {
    changes.push("Subtitles changed");
  }
  if (!changes.length && before.tracks !== after.tracks) changes.push("Tracks changed");
  if (!changes.length && after.videoEncoded === false) changes.push("Copied video");
  return changes.join(" · ") || "File comparison";
}

function SpaceChange({ row }: { row: HistoryRow }) {
  if (row.outcome !== "kept") return <span className="space-note">{row.outcome === "flagged" || row.outcome === "discarded" ? "Unchanged" : "—"}</span>;
  const before = row.comparison?.before.sizeBytes ?? row.recovered?.beforeBytes;
  const after = row.comparison?.after.sizeBytes ?? row.recovered?.afterBytes;
  const delta = before != null && after != null ? before - after : row.bytesSaved;
  if (!delta) return <span className="space-note">{before != null && after != null ? "Unchanged" : "No savings recorded"}</span>;
  const percent = before ? Math.round(Math.abs(delta) / before * 100) : null;
  const size = Math.abs(delta) < 1024 ** 2 ? "<1 MB" : formatSize(Math.abs(delta));
  return (
    <div className={`space-change ${delta > 0 ? "state-good" : "state-warn"}`}>
      <strong>{size} {delta > 0 ? "saved" : "added"}</strong>
      {percent != null && <small>{percent || "<1"}% {delta > 0 ? "smaller" : "larger"}</small>}
    </div>
  );
}

type Frame = HistoryComparison["before"];

function audioLabels(frame: Frame): string {
  return frame.audio?.map((track) =>
    `${track.language} ${track.codec.toUpperCase()} ${channelLabel(track.channels)}${track.default ? " (default)" : ""}`
  ).join("\n") || "None";
}

function clock(seconds: number) {
  const total = Math.round(seconds);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${Math.floor(total / 3600)}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
}

function comparisonRows({ before, after }: HistoryComparison) {
  const fields: Array<[string, (frame: Frame) => string | undefined]> = [
    ["File size", (frame) => formatSize(frame.sizeBytes)],
    ["Size per hour", (frame) => formatGbHour(frame.sizePerHourGb)],
    ["Container", (frame) => frame.container],
    ["Video", (frame) => [frame.codec?.toUpperCase(), frame.bitDepth ? `${frame.bitDepth}-bit` : null,
      frame.hdr && hdrLabel(frame.hdr)].filter(Boolean).join(" · ")],
    ["Resolution", (frame) => frame.width && frame.height ? `${frame.width} × ${frame.height}` : undefined],
    ["Duration", (frame) => frame.durationSec > 0 ? clock(frame.durationSec) : undefined],
    ["Tracks", (frame) => frame.tracks],
    ["Audio", (frame) => frame.audio && audioLabels(frame)],
    ["Subtitles", (frame) => frame.subtitles && (frame.subtitles.join("\n") || "None")],
  ];
  return fields.map(([name, read]) => ({ name, original: read(before), result: read(after) }))
    .filter(({ original, result }) => original || result);
}

function Comparison({ comparison, outcome }: { comparison: HistoryComparison; outcome: Outcome }) {
  const { after, nodeName, encodeMs } = comparison;
  const applied = outcome === "kept";
  const operation = after.videoEncoded == null ? null : after.videoEncoded ? "Encoded video" : "Copied video";
  return (
    <div className="file-comparison">
      <div className="comparison-heading">
        <strong>{applied ? "Polisharr replaced the original." : outcome === "discarded"
          ? "Polisharr discarded this copy and kept the original." : "Polisharr flagged this copy for review. The original stayed in place."}</strong>
        <span>{[operation, nodeName, encodeMs != null && clock(encodeMs / 1000)].filter(Boolean).join(" · ")}</span>
      </div>
      {comparison.flagReason && <p className="job-warning">{comparison.flagReason}</p>}
      <ComparisonTable heading={applied ? "After" : outcome === "discarded" ? "Discarded copy" : "Flagged copy"}
        rows={comparisonRows(comparison)} />
    </div>
  );
}

function RecoveredComparison({ recovered }: { recovered: NonNullable<HistoryRow["recovered"]> }) {
  const { beforeBytes, afterBytes, beforeContainer, afterContainer } = recovered;
  return (
    <div className="file-comparison">
      <div className="comparison-heading">
        <strong>Recovered from the original job</strong>
        <span>{afterBytes
          ? "Polisharr calculated the finished size from the original size and recorded savings."
          : "The job recorded zero savings. The finished file may have stayed the same size or grown."} Video and track details are unavailable.</span>
      </div>
      <ComparisonTable heading="After" rows={[
        { name: "File size", original: formatSize(beforeBytes), result: afterBytes ? formatSize(afterBytes) : undefined },
        { name: "Container", original: beforeContainer, result: afterContainer },
      ]} />
    </div>
  );
}

function ComparisonTable({ heading, rows }: { heading: string; rows: ReturnType<typeof comparisonRows> }) {
  return (
    <table>
      <thead><tr><th>File details</th><th>Before</th><th>{heading}</th></tr></thead>
      <tbody>
        {rows.map(({ name, original, result }) => (
          <tr key={name} className={original && result && original !== result ? "changed-field" : undefined}>
            <th scope="row">{name}</th><td>{original || "—"}</td><td>{result || "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
