import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { rangeLabel, utcDate } from "../activity-dates";
import type { ActivityOutcomes, HomePayload } from "../api";
import { activitySeries, chartScale, historyUrl, outcomeKeys, outcomeLabels, storage, storageChange,
  type Bucket, type Metric, type Period } from "../home-activity";
import { Icons } from "./icons";
import { Tip } from "./ui";

const periods: Period[] = ["7 days", "30 days", "12 weeks"];

export function ActivityChart({ data }: { data: HomePayload }) {
  const [period, setPeriod] = useState<Period>("12 weeks");
  const [metric, setMetric] = useState<Metric>("bytesSaved");
  const series = activitySeries(data, period);
  const { buckets, bytesSaved, files } = series;
  const title = (metric === "files" ? "Files optimized" : "Space saved") + ", last " + period;
  return (
    <section className="home-report list-panel">
      <div className="home-report-head">
        <h2>Optimization trends
          <Tip label="Optimization trends">Point to a date or use the arrow keys to see totals. Click to keep a date selected. Weeks start Monday at midnight UTC. The dashed line shows the current day or week so far.</Tip>
        </h2>
        <div className="work-filter">
          <div role="group" aria-label="Activity period">
            {periods.map((value) => (
              <button key={value} type="button" aria-pressed={value === period} onClick={() => setPeriod(value)}>{value}</button>
            ))}
          </div>
        </div>
      </div>
      <div className="home-report-body">
        <div className="home-trends">
          <div className="trend-measures" role="group" aria-label="Chart measure">
            <button type="button" aria-pressed={metric === "bytesSaved"} onClick={() => setMetric("bytesSaved")}>
              Space saved<strong>{storage(bytesSaved)}</strong>
            </button>
            <button type="button" aria-pressed={metric === "files"} onClick={() => setMetric("files")}>
              Files optimized<strong>{files.toLocaleString()}</strong>
            </button>
            <div>Saved per file<strong>{files ? storage(bytesSaved / files) : "—"}</strong></div>
          </div>
          {files ? (
            <TrendPlot key={period} buckets={buckets} metric={metric} title={title} />
          ) : <div className="chart-empty">Nothing kept in the last {period}.</div>}
        </div>
        <OutcomeSummary series={series} />
      </div>
    </section>
  );
}

function TrendPlot({ buckets, metric, title }: { buckets: Bucket[]; metric: Metric; title: string }) {
  const gradientId = useId();
  const [point, setPoint] = useState<number | null>(null);
  const [pinned, setPinned] = useState<number | null>(null);
  const values = buckets.map((row) => row[metric]);
  const peak = Math.max(...values);
  const last = buckets.length - 1;
  const best = values.lastIndexOf(peak);
  const index = point ?? best;
  const selected = buckets[index];
  const scale = chartScale(peak, metric, Math.min(...values));
  const height = scale.ceiling - scale.floor;
  const coords = values.map((n, i) => ({ x: i * 100 / last, y: (scale.ceiling - n) * 100 / height }));
  const segments = coords.map(({ x, y }, i) => {
    if (!i) return `M0 ${y}`;
    const previous = coords[i - 1];
    const corner = (x - previous.x) / 3;
    return `C${previous.x + corner} ${previous.y} ${x - corner} ${y} ${x} ${y}`;
  });
  const line = segments.slice(0, last).join(" ");
  const partial = `M${coords[last - 1].x} ${coords[last - 1].y} ${segments[last]}`;
  function select(next: number) {
    setPoint(next);
    setPinned(next);
  }
  const keySteps: Partial<Record<string, number>> = {
    ArrowRight: index + 1, ArrowUp: index + 1, ArrowLeft: index - 1, ArrowDown: index - 1, Home: 0, End: last,
  };
  const fileCount = selected.files.toLocaleString() + (selected.files === 1 ? " file" : " files");
  const summary = rangeLabel(selected) + " · " + storageChange(selected.bytesSaved) + " · " + fileCount;
  function indexAt(el: HTMLElement, clientX: number) {
    const rect = el.getBoundingClientRect();
    return Math.max(0, Math.min(last, Math.round((clientX - rect.left) / rect.width * last)));
  }
  return (
    <div className="trend-chart" data-metric={metric}>
      <div className="chart-space">
        <div className="trend-plot" role="slider" tabIndex={0} aria-label={title}
          aria-valuemin={0} aria-valuemax={last} aria-valuenow={index} aria-valuetext={summary}
          onKeyDown={(event) => {
            const next = keySteps[event.key];
            if (typeof next !== "number") return;
            event.preventDefault();
            select(Math.max(0, Math.min(last, next)));
          }}
          onPointerMove={(event) => {
            if (event.pointerType !== "touch") setPoint(indexAt(event.currentTarget, event.clientX));
          }}
          onPointerLeave={() => { if (pinned != null) setPoint(pinned); }}
          onClick={(event) => select(indexAt(event.currentTarget, event.clientX))}>
          {scale.labels.map((label, i) =>
            <div key={i} className="plot-rule" style={{ top: i * 25 + "%" }} aria-hidden="true"><span>{label}</span></div>)}
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="currentColor" stopOpacity=".34" />
                <stop offset="100%" stopColor="currentColor" stopOpacity=".015" />
              </linearGradient>
            </defs>
            <path d={line + " " + segments[last] + " L100 100 H0 Z"} fill={`url(#${gradientId})`} />
            <path d={line} stroke="currentColor" strokeWidth="2.7" fill="none" vectorEffect="non-scaling-stroke" />
            <path d={partial} stroke="currentColor" strokeWidth="2.7" strokeDasharray="5 4" fill="none" vectorEffect="non-scaling-stroke" />
          </svg>
          <div className="plot-cursor" style={{ left: coords[index].x + "%" }} />
          {coords.map(({ x, y }, i) => (
            <span className="plot-dot" data-selected={i === index} key={i} style={{ left: x + "%", top: y + "%" }} />
          ))}
          <span className="plot-value" aria-hidden="true"
            style={{ left: coords[index].x + "%", top: coords[index].y + "%" }}
            data-side={index < last / 2 ? "right" : "left"}>
            {metric === "bytesSaved" ? storage(selected.bytesSaved) : fileCount}
          </span>
          {buckets.map((bucket, i) => {
            const step = last === 29 ? 6 : last === 11 ? 2 : 1;
            if (i !== last && (i % step || last - i < step)) return null;
            return <span key={i} className="plot-date" data-minor={i !== last && i % (step * 2) !== 0}
              style={{ left: coords[i].x + "%" }}>{utcDate(bucket.from)}</span>;
          })}
        </div>
      </div>
      <div className="plot-detail">
        <div>
          <strong>{rangeLabel(selected)}</strong>
          {index === last ? <span>In progress</span> : index === best && peak > 0 ? <span>Peak</span> : null}
        </div>
        <div>{storageChange(selected.bytesSaved)} · {fileCount}
          {selected.files > 0 && <> · {storage(selected.bytesSaved / selected.files)}/file</>}
        </div>
        <Link className="section-link" to={historyUrl(selected, "kept")} aria-label={"View History for " + rangeLabel(selected)}>
          View history {Icons.arrow()}
        </Link>
      </div>
    </div>
  );
}

function OutcomeSummary({ series }: { series: ReturnType<typeof activitySeries> }) {
  const rows = outcomeKeys.filter((key) => series.outcomes[key] > 0)
    .sort((a, b) => series.outcomes[b] - series.outcomes[a]);
  const total = rows.reduce((sum, key) => sum + series.outcomes[key], 0);
  return (
    <section className="home-outcomes">
      <h3>Outcomes
        <Tip label="Outcomes">Each History entry counts once. A file can appear more than once if, for example, Polisharr flagged a copy and you later kept it. Choose an outcome to see those entries.</Tip>
      </h3>
      {total ? <>
        <Link className="outcome-ring" to={historyUrl(series)} aria-label={"View all " + total + " events in History"}>
          <Ring rows={rows} counts={series.outcomes} total={total} />
          <strong>{total.toLocaleString()}</strong><span>{total === 1 ? "event" : "events"}</span>
        </Link>
        <div className="outcome-list">
          {rows.map((key) => (
            <Link key={key} to={historyUrl(series, key)}>
              <i className={"outcome-" + key} />{outcomeLabels[key]}<strong>{series.outcomes[key].toLocaleString()}</strong>
              {Icons.chevron({ width: 13, height: 13 })}
            </Link>
          ))}
        </div>
      </> : <p className="help">No events in this period.</p>}
    </section>
  );
}

function Ring({ rows, counts, total }: {
  rows: (keyof ActivityOutcomes)[]; counts: ActivityOutcomes; total: number;
}) {
  let offset = 0;
  return (
    <svg viewBox="0 0 100 100" aria-hidden="true">
      {rows.map((key) => {
        const start = offset;
        const size = 100 * counts[key] / total;
        offset += size;
        const length = rows.length === 1 ? 100 : size - Math.min(size * 0.2, 0.55);
        return <circle key={key} className={"outcome-" + key} pathLength="100" r="44" cx="50" cy="50"
          fill="none" stroke="currentColor" strokeWidth="10" strokeDasharray={length + " 100"} strokeDashoffset={-start} />;
      })}
    </svg>
  );
}
