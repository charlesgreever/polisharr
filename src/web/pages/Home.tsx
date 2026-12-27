import { pollWhileVisible } from "../poll";
import { useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { api, cachedGet, type HistoryRow, type HomePayload } from "../api";
import { cacheAge, samePayload } from "../cache";
import { ActivityChart } from "../components/ActivityChart";
import { Icons } from "../components/icons";
import { StateLabel } from "../components/ListControls";
import { RefreshLibrary } from "../components/RefreshLibrary";
import { PageHead } from "../components/Shell";
import { Tip } from "../components/ui";
import { outcomeLabels, storage, storageChange, type Metric } from "../home-activity";
import { nodeActivityLine } from "../nav-work";

export function HomePage() {
  const [data, setData] = useState<HomePayload | null>(() => cachedGet<HomePayload>("/api/home") ?? null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const reload = () => setRefresh((version) => version + 1);
  useEffect(() => {
    const age = cacheAge("/api/home");
    const immediate = refresh > 0 || age === undefined || age >= 4_000;
    return pollWhileVisible(20000, async (signal) => {
      try {
        const next = await api.home(signal);
        if (signal.aborted) return;
        setData((previous) => (samePayload(previous, next) ? previous : next));
        setError("");
      } catch {
        if (!signal.aborted) setError("Polisharr could not refresh Home.");
      }
    }, immediate);
  }, [refresh]);
  return (
    <>
      {error && <div className="form-error" role="alert">{error} <button type="button" className="underline" onClick={reload}>Retry</button></div>}
      {data ? <HomeDashboard data={data} onRefresh={reload} /> : !error && <p className="help">Loading dashboard…</p>}
    </>
  );
}

export function HomeDashboard({ data, onRefresh }: { data: HomePayload; onRefresh?: () => void }) {
  const empty = data.filesOptimized === 0 && data.suggestions === 0 && data.recent.length === 0 && !data.review && !data.queueActive;
  return (
    <section className="home collection">
      <PageHead title="Home"><RefreshLibrary onDone={onRefresh} /></PageHead>
      <div className="home-sections">
        <div className="home-status">
          <Link to="/queue"><StateLabel tone={data.status === "Idle" ? "good" : "accent"}>{data.status}</StateLabel></Link>
          <Tip label="Status">Open Queue to see progress and why jobs are waiting. A drained machine accepts no new jobs.</Tip>
          {data.nodes && data.nodes.length > 0 && (
            <div className="home-nodes">
              {data.nodes.map((node) => (
                <span key={node.id}>
                  {Icons.node()} <strong>{node.name}</strong> {nodeActivityLine(node)}
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="home-totals">
          <Lifetime data={data} metric="bytesSaved" />
          <Lifetime data={data} metric="files" />
        </div>
        {empty && (
          <p className="help">Connect Radarr or Sonarr in <Link className="underline" to="/settings">Settings</Link>, refresh your library and wait for Polisharr to inspect the files. Savings appear after the first replacement.</p>
        )}
        <ActivityChart data={data} />
        <nav className="home-work" aria-label="Library work">
          <WorkStat label="Suggestions" value={data.suggestions} to="suggestions" />
          <WorkStat label="Queue" value={data.queueActive ?? data.queued} to="queue" />
          <WorkStat label="Review" value={data.review} to="review" />
          <WorkStat label="Errors" value={data.errors} to="errors" />
        </nav>
        <section className="home-recent list-panel">
          <div className="home-report-head">
            <h2>Recent activity</h2>
            <Link to="/history" className="section-link">View history {Icons.arrow()}</Link>
          </div>
          {data.recent.length ? data.recent.map((row) => <RecentEvent key={row.id} row={row} />)
            : <div className="empty">No finished work yet.</div>}
        </section>
      </div>
    </section>
  );
}

function Lifetime({ data, metric }: { data: HomePayload; metric: Metric }) {
  const size = metric === "bytesSaved";
  const label = size ? "Space saved" : "Files optimized";
  const current = data.savingsByWeek.at(-1)?.[metric] ?? 0;
  const total = size ? data.spaceSavedBytes : data.filesOptimized;
  const id = useId();
  const counts = data.savingsByWeek.map((week) => week[metric]);
  const min = Math.min(...counts, 0);
  const range = Math.max(...counts, 1) - min;
  const y = (n: number) => 40 - 36 * (n - min) / range;
  const line = counts.map((value, i) => [i * 120 / (counts.length - 1), y(value)].join(",")).join(" ");
  return (
    <div className="lifetime list-panel" data-metric={metric}>
      <div className="lifetime-title">
        {size ? Icons.layers() : Icons.film()} {label}
        <Tip label={label}>{size
          ? "Total savings from files you kept and successful direct writes. The small chart shows the last 12 weeks."
          : "Each successful replacement counts once, including direct writes. The small chart shows the last 12 weeks."}</Tip>
      </div>
      <strong>{size ? storage(total) : total.toLocaleString()}</strong>
      <small>All time · {size ? storage(current) : current.toLocaleString()} this week</small>
      {counts.some(Boolean) && (
        <svg className="lifetime-spark" viewBox="-3 0 126 44" aria-hidden="true">
          <defs><linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop stopColor="currentColor" stopOpacity=".26" /><stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient></defs>
          <polygon points={"0,44 " + line + " 120,44"} fill={`url(#${id})`} />
          <polyline points={line} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
          <circle cx="120" cy={y(current)} r="2.6" fill="currentColor" />
        </svg>
      )}
    </div>
  );
}

function WorkStat({ label, value, to }: {
  label: string; value: number; to: "suggestions" | "queue" | "review" | "errors";
}) {
  return (
    <Link to={"/" + to} className="work-stat list-panel" data-active={value > 0} data-page={to}>
      {Icons[to]()}<span>{label}</span><strong>{value.toLocaleString()}</strong>{Icons.chevron()}
    </Link>
  );
}

export function activityOutcomeLabel(outcome: HistoryRow["outcome"]): string {
  return outcomeLabels[outcome];
}

function RecentEvent({ row }: { row: HistoryRow }) {
  const date = new Date(row.createdAt);
  const tone = row.outcome === "kept" ? "good" : row.outcome === "failed" ? "bad" : row.outcome === "flagged" ? "warn" : "neutral";
  return (
    <div className="recent-event">
      {row.href ? <Link className="media-title" to={row.href}>{row.displayTitle}</Link> : <strong>{row.displayTitle}</strong>}
      <StateLabel tone={tone}>{activityOutcomeLabel(row.outcome)}</StateLabel>
      <span>{row.outcome === "kept" && row.bytesSaved !== 0 ? storageChange(row.bytesSaved) : ""}</span>
      <time dateTime={date.toISOString()}>{date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time>
    </div>
  );
}
