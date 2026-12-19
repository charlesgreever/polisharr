import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type PlaybackDiagnostic, type PlaybackObservation } from "../api";
import { Icons } from "../components/icons";
import { StateLabel } from "../components/ListControls";
import { PlaybackStatus, playbackTime, usePlaybackStatus, type PlaybackConnection } from "../components/PlaybackStatus";
import { PagedListControls } from "../components/PagedListControls";
import { PageHead } from "../components/Shell";
import { playbackFamilyLabel } from "../settings-copy";
import { usePagedList } from "../use-paged-list";

const FAMILIES = ["audio", "video", "subtitle", "container", "bitrate", "mixed", "other", "unknown"] as const;
type PlaybackEntry = PlaybackDiagnostic | PlaybackObservation;
type Dismiss = (id: string) => void | Promise<void>;
const emptyFilters = { title: "", client: "", connectionId: "", reasonFamily: "", unmatched: false };

export function problemWindowLabel(total: number, days: number): string {
  const noun = total === 1 ? "problem" : "problems";
  return `${total} ${noun} in the last ${days} days`;
}

export function PlaybackPage() {
  const [params, setParams] = useSearchParams();
  const observations = params.get("view") === "observations";
  const [days, setDays] = useState<7 | 30>(7);
  const [filters, setFilters] = useState(emptyFilters);
  const [search, setSearch] = useState({ title: "", client: "" });
  const [expanded, setExpanded] = useState(false);
  const [message, setMessage] = useState("");
  const health = usePlaybackStatus();
  const { connections } = health;
  const { title, client, connectionId, reasonFamily, unmatched } = filters;
  const extraCount = [client.trim(), connectionId, unmatched].filter(Boolean).length;
  const filtered = Boolean(title.trim() || reasonFamily || extraCount);
  const settings = connections?.length ? "/settings#playback" : "/settings#connections";
  useEffect(() => {
    const timer = setTimeout(() => setSearch({ title: title.trim(), client: client.trim() }), 250);
    return () => clearTimeout(timer);
  }, [title, client]);
  function clear() {
    setFilters(emptyFilters);
    setSearch({ title: "", client: "" });
  }

  const query = { days, ...search, connectionId, reasonFamily, unmatched };
  const list = usePagedList<PlaybackEntry>({
    queryKey: JSON.stringify([observations, query]),
    pollMs: 10_000,
    loadPage: (offset, limit) => observations
      ? api.playbackObservations({ ...query, offset, limit })
      : api.playbackDiagnostics({ ...query, offset, limit }),
    keyOf: (row) => row.id,
  });
  const problems = list.items.filter((row): row is PlaybackDiagnostic => "recommendation" in row);
  const history = list.items.filter((row): row is PlaybackObservation => !("recommendation" in row));
  async function dismiss(id: string) {
    setMessage("");
    await api.dismissPlaybackDiagnostic(id);
    setMessage("Polisharr dismissed this recommendation for the same file, player and reason.");
    await list.refresh();
  }

  return (
    <section className="collection operations playback-page">
      <PageHead title="Playback">
        <Link className="btn-secondary" to={settings}>{Icons.settings()} Playback settings</Link>
      </PageHead>
      <PlaybackStatus {...health} />
      <div className="list-toolbar playback-tools">
        <div className="work-filter">
          <div role="group" aria-label="Playback view">
            <button type="button" aria-pressed={!observations} onClick={() => setParams({})}>Problems</button>
            <button type="button" aria-pressed={observations} onClick={() => setParams({ view: "observations" })}>Observations</button>
          </div>
        </div>
        <select value={days} aria-label="Time range" onChange={(event) => setDays(event.target.value === "30" ? 30 : 7)}>
          <option value="7">Last 7 days</option><option value="30">Last 30 days</option>
        </select>
        <label className="history-search">
          {Icons.search()}
          <input type="search" aria-label="Search titles" placeholder="Search titles" value={title}
            onChange={(event) => setFilters({ ...filters, title: event.target.value })} />
        </label>
        <select value={reasonFamily} aria-label="Conversion reason"
          onChange={(event) => setFilters({ ...filters, reasonFamily: event.target.value })}>
          <option value="">All reasons</option>
          {FAMILIES.map((family) => <option key={family} value={family}>{playbackFamilyLabel(family)}</option>)}
        </select>
        <button type="button" className="btn-secondary" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {Icons.sliders()} Filters{extraCount > 0 && ` (${extraCount})`}
        </button>
      </div>
      {expanded && (
        <div className="list-toolbar playback-extra">
          <label className="history-search">
            {Icons.search()}
            <input type="search" aria-label="Filter by player" placeholder="Filter by player" value={client}
              onChange={(event) => setFilters({ ...filters, client: event.target.value })} />
          </label>
          <select value={connectionId} aria-label="Jellyfin connection"
            onChange={(event) => setFilters({ ...filters, connectionId: event.target.value })}>
            <option value="">All connections</option>
            {connections?.map((row) => <option key={row.connectionId} value={row.connectionId}>{row.name}</option>)}
          </select>
          <label><input type="checkbox" checked={unmatched}
            onChange={(event) => setFilters({ ...filters, unmatched: event.target.checked })} /> Unmatched only</label>
        </div>
      )}
      <div className="ops-count">
        {list.loaded && <strong>{observations ? `${list.total} ${list.total === 1 ? "viewing" : "viewings"} in the last ${days} days` : problemWindowLabel(list.total, days)}</strong>}
        {filtered && <button type="button" className="section-link" onClick={clear}>Clear filters</button>}
        {!observations && problems.length > 0 && <span>Opening a repair plan leaves the queue unchanged.</span>}
      </div>
      {message && <div className="ops-notice" role="status">{Icons.check()} {message}
        <button type="button" aria-label="Close message" onClick={() => setMessage("")}>{Icons.close()}</button>
      </div>}
      {!list.loaded && list.loading && <div className="empty">Loading playback…</div>}
      {list.loaded && !list.items.length && !list.error && (
        <PlaybackEmpty observations={observations} filtered={filtered} connections={health.error ? undefined : connections} />
      )}
      {observations
        ? <PlaybackObservationList items={history} connections={health.error ? undefined : connections} />
        : <PlaybackProblemList items={problems} onDismiss={dismiss} />}
      <PagedListControls loading={list.loading} error={list.error} nextOffset={list.nextOffset}
        noun={observations ? "observations" : "problems"} onLoadMore={list.loadMore} onRetry={list.reload} />
    </section>
  );
}

function PlaybackEmpty({ observations, filtered, connections }: {
  observations: boolean; filtered: boolean; connections?: PlaybackConnection[];
}) {
  const needsSetup = connections?.length === 0;
  const disabled = connections && !connections.some((row) => row.observePlayback && row.retainHistory);
  return (
    <div className="list-panel decision-empty">
      {Icons.playback()}
      <strong>{filtered ? "No matching playback reports" : needsSetup ? "Connect Jellyfin to see playback"
        : disabled ? "Playback history is off" : observations ? "No viewings in this time range" : "No reported conversion problems"}</strong>
      {!filtered && <p>{needsSetup ? "Add a Jellyfin connection in Settings. Turn on observation and playback history to see player activity here."
        : disabled ? "In Settings, turn on Observe playback and Keep viewing history to collect new viewings."
        : observations ? "Try a longer time range or play a title in Jellyfin."
        : "Check Observations for direct playback and recent activity on each player."}</p>}
      {!filtered && disabled && <Link className="section-link" to={needsSetup ? "/settings#connections" : "/settings#playback"}>
        {needsSetup ? "Open connections" : "Open playback settings"} {Icons.arrow()}
      </Link>}
      {!filtered && !disabled && !observations && <Link className="section-link" to="?view=observations">View observations {Icons.arrow()}</Link>}
    </div>
  );
}

export function PlaybackProblemList({ items, onDismiss }: { items: PlaybackDiagnostic[]; onDismiss?: Dismiss }) {
  return (
    <ul className="ops-stack">
      {items.map((row) => <li key={row.id}><PlaybackProblemCard row={row} onDismiss={onDismiss} /></li>)}
    </ul>
  );
}

export function playbackProblemActions(row: PlaybackDiagnostic): Array<{ label: string; to: string }> {
  if (!row.href || row.match !== "matched") return [];
  const actions: Array<{ label: string; to: string }> = [];
  if (row.recommendation.canRepair) {
    actions.push({ label: "Open repair plan", to: `${row.href}?repair=${encodeURIComponent(row.id)}` });
  }
  if (row.recommendation.suggestionId) {
    actions.push({ label: "Open suggestion", to: row.href });
  }
  if (actions.length === 0) {
    if (row.recommendation.kind === "subtitle_guidance") {
      actions.push({ label: "Inspect tracks", to: row.href });
    } else if (
      row.recommendation.kind === "video_constraint"
      || row.recommendation.kind === "container_guidance"
      || row.recommendation.kind === "try_existing_stereo"
    ) {
      actions.push({ label: "Open title", to: row.href });
    }
  }
  return actions;
}

export function PlaybackProblemCard({ row, onDismiss }: { row: PlaybackDiagnostic; onDismiss?: Dismiss }) {
  const actions = playbackProblemActions(row);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function dismiss() {
    setBusy(true);
    setError("");
    try {
      await onDismiss?.(row.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Polisharr could not dismiss this recommendation.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="list-panel ops-card">
      <header className="ops-head">
        <ViewingTitle row={row} connection={row.connectionName} />
        <div className="problem-frequency">
          <StateLabel tone="warn">{playbackFamilyLabel(row.reasonFamily)}</StateLabel>
          <small>{row.occurrenceCount === 1 ? "1 viewing" : `${row.occurrenceCount} viewings`}</small>
        </div>
      </header>
      <div className="ops-advice">
        <div>
          <h3>{Icons.playback()} What Happened</h3>
          <p>{row.summary}</p>
          <ReasonText row={row} />
        </div>
        <div>
          <h3>{Icons.sliders()} What to Try</h3>
          <p>{row.recommendation.explanation}</p>
          {row.match === "unmatched" && <small>Compare the file path in Jellyfin with the path in Movies or Series.</small>}
        </div>
      </div>
      {row.afterKeep.sentence && (
        <div className="after-keep">
          <StateLabel tone={row.afterKeep.status === "observed_direct" ? "good" : "neutral"}>After Keep</StateLabel>
          {row.afterKeep.sentence}
        </div>
      )}
      <div className="problem-actions">
        <ViewingDetails row={row} />
        <div className="button-row">
          {onDismiss && <button className="btn-secondary" type="button" disabled={busy} onClick={() => void dismiss()}>
            {busy ? "Dismissing…" : "Dismiss"}
          </button>}
          {actions.map((action) => <Link key={action.label} className="btn" to={action.to}>{action.label} {Icons.arrow()}</Link>)}
        </div>
      </div>
      {error && <p role="alert" className="form-error">{error}</p>}
    </article>
  );
}

function ViewingTitle({ row, connection }: { row: PlaybackEntry; connection?: string }) {
  return (
    <div>
      <h2>{row.href && row.match === "matched" ? <Link to={row.href}>{row.itemName || "Unknown title"}</Link> : row.itemName || "Unknown title"}</h2>
      <small>{row.deviceLabel || "Unknown player"} · {connection || "Jellyfin"} · {playbackTime(row.lastSeenAt)}</small>
      {row.match !== "matched" && <small className="match-warning">{matchLabel(row.match)}</small>}
      {row.stale && <small className="match-warning">Last check is stale.</small>}
    </div>
  );
}

function matchLabel(match: string) {
  if (match === "matched") return "Matched to a library file";
  if (match === "ambiguous") return "Several possible library matches";
  if (match === "remote") return "Remote stream";
  return "No library match";
}

function methodLabel(method: string | null) {
  if (method === "DirectPlay") return "Direct play";
  if (method === "DirectStream") return "Direct stream";
  if (method === "Transcode") return "Converted";
  return method || "Method unknown";
}

const reasonText = new Map([
  ["AudioCodecNotSupported", "The player cannot decode this audio format."],
  ["AudioChannelsNotSupported", "The player cannot use this channel layout."],
  ["VideoCodecNotSupported", "The player cannot decode this video format."],
  ["SubtitleCodecNotSupported", "The player cannot display this subtitle format."],
  ["ContainerNotSupported", "The player cannot open this file format directly."],
  ["ContainerBitrateExceedsLimit", "The file exceeds the playback bitrate limit."],
  ["VideoBitrateNotSupported", "The player does not support this video bitrate."],
  ["AudioBitrateNotSupported", "The player does not support this audio bitrate."],
  ["AudioIsExternal", "Jellyfin used a separate audio file."],
  ["SecondaryAudioNotSupported", "The player cannot use the second audio track directly."],
  ["VideoProfileNotSupported", "The player does not support this video profile."],
  ["VideoLevelNotSupported", "The player does not support this video encoding level."],
  ["VideoResolutionNotSupported", "The player does not support this resolution."],
  ["VideoBitDepthNotSupported", "The player does not support this video bit depth."],
  ["VideoFramerateNotSupported", "The player does not support this frame rate."],
  ["RefFramesNotSupported", "The player cannot handle the reference frames in this video."],
  ["AnamorphicVideoNotSupported", "The player cannot display this anamorphic video directly."],
  ["InterlacedVideoNotSupported", "The player cannot display interlaced video directly."],
  ["AudioProfileNotSupported", "The player does not support this audio profile."],
  ["AudioSampleRateNotSupported", "The player does not support this audio sample rate."],
  ["AudioBitDepthNotSupported", "The player does not support this audio bit depth."],
  ["UnknownVideoStreamInfo", "Jellyfin could not identify the video format."],
  ["UnknownAudioStreamInfo", "Jellyfin could not identify the audio format."],
  ["DirectPlayError", "Jellyfin tried direct playback and it failed."],
  ["VideoRangeTypeNotSupported", "The player does not support this video’s dynamic range."],
  ["VideoCodecTagNotSupported", "The player does not recognize the video format tag."],
  ["StreamCountExceedsLimit", "This file has more tracks than the player allows."],
  ["VideoRotationNotSupported", "The player cannot rotate this video directly."],
]);

function ReasonText({ row }: { row: PlaybackEntry }) {
  const reasons = row.rawReasons.map((reason) => reasonText.get(reason)).filter(Boolean);
  return reasons.length ? <small>{reasons.join(" ")}</small> : null;
}

function ViewingDetails({ row }: { row: PlaybackEntry }) {
  const [open, setOpen] = useState(false);
  const tracks = row.selectedTracks;
  const track = (index?: number | null) => index == null ? "Not reported" : index < 0 ? "Off" : `Stream ${index}`;
  return (
    <>
      <button type="button" className="viewing-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        {Icons.chevron()} {open ? "Hide details" : "Show details"}
      </button>
      {open && <dl className="viewing-details">
        <div><dt>Playback method</dt><dd>{methodLabel(row.playMethod)}</dd></div>
        <div><dt>File match</dt><dd>{matchLabel(row.match)}</dd></div>
        <div><dt>Audio</dt><dd>{track(tracks?.audioStreamIndex)}</dd></div>
        <div><dt>Subtitles</dt><dd>{track(tracks?.subtitleStreamIndex)}</dd></div>
        {row.startedAt != null && <div><dt>First seen</dt><dd>{playbackTime(row.startedAt)}</dd></div>}
        <div><dt>Last seen</dt><dd>{playbackTime(row.lastSeenAt)}</dd></div>
        <div className="raw-reasons"><dt>Jellyfin report</dt>
          <dd>{row.rawReasons.join(", ") || (row.playMethod === "DirectPlay" ? "Direct play" : "Jellyfin did not report the reason.")}</dd>
        </div>
      </dl>}
    </>
  );
}

export function PlaybackObservationList({ items, connections }: { items: PlaybackObservation[]; connections?: PlaybackConnection[] }) {
  if (!items.length) return null;
  return (
    <ul className="list-panel viewing-list">
      {items.map((row) => {
        const server = connections?.find((connection) => connection.connectionId === row.connectionId);
        const live = row.endedAt === null && !row.stale && !row.gap && server?.observePlayback
          && !server.health.stale && server.health.status === "playing";
        return (
          <li key={row.id}>
            <ViewingTitle row={row} connection={server?.name} />
            <div>
              <StateLabel tone={row.playMethod === "DirectPlay" ? "good" : row.reasonFamily ? "warn" : "neutral"}>
                {row.reasonFamily ? playbackFamilyLabel(row.reasonFamily) : methodLabel(row.playMethod)}
              </StateLabel>
              {live && row.isPaused != null && <StateLabel tone="accent">{row.isPaused ? "Paused" : "Playing"}</StateLabel>}
              <p>{row.summary}</p>
              <ReasonText row={row} />
              {row.gap && <small className="match-warning">Jellyfin missed part of this viewing.</small>}
            </div>
            <ViewingDetails row={row} />
          </li>
        );
      })}
    </ul>
  );
}
