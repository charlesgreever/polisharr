import { useState } from "react";
import { Link } from "react-router-dom";
import { isSourceChangedError, WAITING_TO_REPLACE } from "../../server/review-recovery.ts";
import { formatDuration, type ReviewRow } from "../api";
import { canCompareStatus } from "../review-compare";
import { reviewEncodeLine } from "../review-copy";
import { hdrLabel } from "../title-display";
import { DetailToggle, SizeComparison } from "./DecisionControls";
import { audioLabels, codecName, comparisonRows, ComparisonTable } from "./FileComparison";
import { Icons } from "./icons";
import { StateLabel } from "./ListControls";
import { Tip } from "./ui";

export type ReviewAction = "keep" | "discard" | "cancel-wait" | "again" | "smaller";

export function canKeep(item: ReviewRow) {
  return item.status === "pending" && !isSourceChangedError(item.error);
}

function ReviewStatus({ item }: { item: ReviewRow }) {
  if (item.status === "waiting") return <StateLabel tone="accent">Waiting for playback</StateLabel>;
  if (item.status === "keeping") return <StateLabel tone="accent">Keeping</StateLabel>;
  if (item.status === "discarding") return <StateLabel>Discarding</StateLabel>;
  if (item.error) return <StateLabel tone="bad">{isSourceChangedError(item.error) ? "Original changed" : "Needs attention"}</StateLabel>;
  if (item.flagged) return <StateLabel tone="warn">Flagged</StateLabel>;
  return <StateLabel tone="good">Ready to review</StateLabel>;
}

function transition(from?: string | null, to?: string | null) {
  return from && to && from !== to ? `${from} → ${to}` : to;
}

function videoResult({ source, sidecar }: ReviewRow) {
  const codec = transition(codecName(source.codec), codecName(sidecar.codec));
  if (sidecar.videoEncoded === false) return `Copied ${codec || "video"}`;
  if (sidecar.videoEncoded === true) return `${codecName(source.codec) === codec ? "Re-encoded" : "Encoded"} ${codec || "video"}`;
  return codec || "Video details unavailable";
}

function videoFacts({ source, sidecar }: ReviewRow) {
  const depth = (bits?: number) => bits ? `${bits}-bit` : null;
  const resolution = (height?: number) => height ? `${height}p` : null;
  return [
    transition(source.container, sidecar.container),
    transition(resolution(source.height), resolution(sidecar.height)),
    transition(depth(source.bitDepth), depth(sidecar.bitDepth)),
    transition(source.hdr && hdrLabel(source.hdr), sidecar.hdr && hdrLabel(sidecar.hdr)),
  ].filter(Boolean).join(" · ");
}

function trackResult({ source, sidecar }: ReviewRow) {
  const changes = [];
  if (source.audio && sidecar.audio) {
    const stereo = !source.audio.some((a) => a.channels === 2) && sidecar.audio.some((a) => a.channels === 2);
    if (stereo) changes.push("Added stereo");
    const removed = source.audio.length - sidecar.audio.length + Number(stereo);
    if (removed > 0) changes.push(`Removed ${removed} audio ${removed === 1 ? "track" : "tracks"}`);
    else if (!stereo && audioLabels(source) !== audioLabels(sidecar)) changes.push("Audio changed");
  }
  if (source.subtitles && sidecar.subtitles) {
    const removed = source.subtitles.length - sidecar.subtitles.length;
    if (removed > 0) changes.push(`Removed ${removed} subtitle ${removed === 1 ? "track" : "tracks"}`);
    else if (source.subtitles.join("\n") !== sidecar.subtitles.join("\n")) changes.push("Subtitles changed");
  }
  if (changes.length) return changes.join(" · ");
  if (source.tracks !== sidecar.tracks) return "Track summary";
  return source.audio && sidecar.audio && source.subtitles && sidecar.subtitles ? "Same track list" : "Track summary";
}

export function ReviewCard({ item, selected, disabled, onSelect, onCompare, onAction }: {
  item: ReviewRow;
  selected: boolean;
  disabled: boolean;
  onSelect: (on: boolean) => void;
  onCompare: () => void;
  onAction: (action: ReviewAction) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<ReviewAction>();
  const [error, setError] = useState("");
  const { source, sidecar, status } = item;
  const locked = !!busy || disabled;
  const changed = isSourceChangedError(item.error);
  const runInfo = reviewEncodeLine(item);

  async function run(action: ReviewAction) {
    if (locked) return;
    setBusy(action);
    setError("");
    try {
      await onAction(action);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The Review action failed. Try again.");
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <li className="list-panel review-card" data-selected={selected}>
      <div className="review-heading">
        <input type="checkbox" disabled={locked || !canKeep(item)} checked={selected}
          onChange={(e) => onSelect(e.target.checked)} aria-label={`Select ${item.displayTitle}`} />
        <div>
          {item.href ? <Link className="media-title" to={item.href}>{item.displayTitle}</Link> : <strong>{item.displayTitle}</strong>}
          <small>{[source.quality, sidecar.durationSec > 0 && formatDuration(sidecar.durationSec), runInfo].filter(Boolean).join(" · ")}</small>
        </div>
        <ReviewStatus item={item} />
      </div>
      <div className="review-results">
        <div>
          <div className="result-label">{Icons.film()}Video</div>
          <strong>{videoResult(item)}</strong>
          <small>{videoFacts(item)}</small>
        </div>
        <div>
          <div className="result-label">{Icons.tracks()}Audio &amp; subtitles</div>
          <strong>{trackResult(item)}</strong>
          <small>{transition(source.tracks, sidecar.tracks)}</small>
        </div>
        <SizeComparison before={source.sizeBytes} after={sidecar.sizeBytes} />
      </div>
      {item.flagged && <p className="decision-warning">{Icons.flag()}{item.flagReason || "Check the finished file size before keeping this copy."}</p>}
      {status === "waiting" && <p className="decision-wait">{Icons.pause()}{item.waitReason || WAITING_TO_REPLACE}</p>}
      {item.error && <p className="form-error" role="alert">{item.error}</p>}
      {error && error !== item.error && <p className="form-error" role="alert">{error}</p>}
      {open && <div className="file-comparison">
        <ComparisonTable originalLabel="Original" heading="Finished copy" rows={comparisonRows({ before: source, after: sidecar })} />
      </div>}
      <div className="review-actions">
        <div className="button-row">
          <DetailToggle open={open} title={item.displayTitle} onClick={() => setOpen(!open)}>File details</DetailToggle>
          {canCompareStatus(status) && <button className="btn-secondary" type="button" disabled={locked} onClick={onCompare}>
            {Icons.play()}Compare clips
          </button>}
        </div>
        <div className="button-row">
          {status === "waiting" && item.cancellable !== false && (
            <button className="btn-secondary" type="button" disabled={locked} onClick={() => void run("cancel-wait")}>Cancel wait</button>
          )}
          {status === "pending" && changed && <>
            <button className="btn-secondary" type="button" disabled={locked} onClick={() => void run("again")}>{Icons.refresh()}Encode again</button>
            <Tip label="Encode again">Polisharr discards this finished copy and runs the same plan on the current library file.</Tip>
          </>}
          {item.flagged && canKeep(item) && <>
            <button className="btn-secondary" type="button" disabled={locked} onClick={() => void run("smaller")}>{Icons.refresh()}Encode smaller</button>
            <Tip label="Encode smaller">Polisharr discards this copy and queues another encode with a smaller size target.</Tip>
          </>}
          <button className="btn-secondary danger" type="button" disabled={locked || (status !== "pending" && status !== "waiting")}
            onClick={() => void run("discard")}>{Icons.trash()}{busy === "discard" || status === "discarding" ? "Discarding…" : "Discard"}</button>
          <button className="btn" type="button" disabled={locked || !canKeep(item)} onClick={() => void run("keep")}>
            {Icons.check()}{busy === "keep" || status === "keeping" ? "Keeping…" : status === "waiting" ? "Waiting…" : "Keep"}
          </button>
        </div>
      </div>
    </li>
  );
}
