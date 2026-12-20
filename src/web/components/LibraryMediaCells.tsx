import { Link } from "react-router-dom";
import { memo, useState } from "react";
import { api, formatGbHour, formatSize, type LibraryRow } from "../api";
import { libraryRowView } from "../library-row";
import { EncodeTargetSelect } from "./EncodeTargetSelect";
import { RowActions } from "./RowActions";
import { ActionNote, PillList, PlanStatus, Tip } from "./ui";
import { hdrLabel } from "../title-display";
import { Icons } from "./icons";
import { Poster, StateLabel } from "./ListControls";

export function LibraryMediaHeaders({
  sort,
  onQuality,
  onSize,
  actionsTip,
  encodeTarget = false,
  encodeTargetTip,
}: {
  sort?: "title" | "quality" | "size";
  onQuality?: () => void;
  onSize?: () => void;
  actionsTip?: string;
  encodeTarget?: boolean;
  encodeTargetTip?: string;
}) {
  return (
    <>
      <th className="quality-cell" aria-sort={sort === "quality" ? "ascending" : undefined}>
        {onQuality ? <button type="button" onClick={onQuality}>Quality</button> : "Quality"}
      </th>
      <th className="size-cell" aria-sort={sort === "size" ? "descending" : undefined}>
        {onSize ? <button type="button" onClick={onSize}>Size</button> : "Size"}
      </th>
      <th className="plan-cell">Plan &amp; tracks</th>
      {encodeTarget ? (
        <th className="target-cell">
          <span className="inline-flex items-center gap-1">
            Encode target
            {encodeTargetTip ? <Tip label="Encode target">{encodeTargetTip}</Tip> : null}
          </span>
        </th>
      ) : null}
      <th className="action-cell">
        <span className="inline-flex items-center gap-1">
          Actions
          {actionsTip ? <Tip label="Actions">{actionsTip}</Tip> : null}
        </span>
      </th>
    </>
  );
}

export const LibraryMediaRow = memo(function LibraryMediaRow({
  item,
  onDone,
  onHealth,
  houseVideoTarget = "hevc",
  av1Available = false,
}: {
  item: LibraryRow;
  onDone: () => void;
  onHealth?: (health: { healthyCount: number; suggestionCount: number }) => void;
  houseVideoTarget?: "hevc" | "av1";
  av1Available?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const movie = item.type === "movie";
  const [codec, resolution] = item.videoLabel?.split(" · ") ?? [];
  const video = [codec?.toUpperCase(), item.bitDepth ? `${item.bitDepth}-bit` : null, item.hdr && hdrLabel(item.hdr)].filter(Boolean);
  const inspected = item.inspected && !item.error && item.mediaState !== "unreadable" && item.mediaState !== "waiting";
  return (
    <>
      <tr id={item.id}>
        <td className="title-cell">
          <Link className="media-title" to={item.href || `${movie ? "/movies" : "/series/episodes"}/${item.id}`}>
            {movie && <Poster itemId={item.hasPoster ? item.id : null} />}
            <span>{item.displayTitle}{movie && <small>{item.instanceName}</small>}</span>
          </Link>
          {item.sharedFileLabel && <small>{item.sharedFileLabel}</small>}
        </td>
        <td className="quality-cell">
          <strong>{item.quality || item.resolution || "Unknown quality"}</strong>
          {video.length > 0 && <small>{video.join(" · ")}</small>}
          {resolution && <small>{resolution.replace("x", " × ")}</small>}
        </td>
        <td className="size-cell">
          <strong>{formatSize(item.sizeBytes)}</strong>
          {item.sizePerHourGb != null && <small>{formatGbHour(item.sizePerHourGb)}</small>}
          {item.sizeExempt && <small>Size cap off</small>}
        </td>
        <td className="plan-cell">
          {inspected ? <LibraryPlan item={item} expanded={expanded} toggle={() => setExpanded(!expanded)} />
            : item.error || item.mediaState === "unreadable" ? <span className="form-error">{item.error || "This file is unreadable."}</span>
            : <StateLabel tone="warn">Awaiting inspection</StateLabel>}
        </td>
        {movie && (
          <td className="target-cell">
            <span className="mobile-label">Encode target</span>
            <MovieEncodeTarget item={item} onDone={onDone} onHealth={onHealth}
              houseVideoTarget={houseVideoTarget} av1Available={av1Available} />
          </td>
        )}
        <td className="action-cell">
          <RowActions item={item} onDone={onDone} onHealth={onHealth} />
        </td>
      </tr>
      {expanded && inspected && (
        <tr className="file-detail-row">
          <td colSpan={movie ? 6 : 5}><PlanDetails item={item} /></td>
        </tr>
      )}
    </>
  );
});

function planSummary(item: LibraryRow) {
  const actions = item.suggestion?.actions ?? [];
  const changes = [
    actions.includes("transcode") && (item.targetCodec ? `Encode to ${item.targetCodec.toUpperCase()}` : "Encode video"),
    actions.includes("remux") && "Convert to MKV",
    actions.includes("tracks") && "Update tracks",
    actions.includes("add_stereo") && "Create stereo",
    actions.some((action) => action.startsWith("search_")) && "Find a replacement",
  ];
  return changes.filter(Boolean).join(" · ") || "View plan";
}

function LibraryPlan({ item, expanded, toggle }: { item: LibraryRow; expanded: boolean; toggle: () => void }) {
  const hasPlan = Boolean(item.suggestion || item.reasons.length);
  const audio = item.audioLabels?.length ?? 0;
  const subtitles = item.subtitleLabels?.length ?? 0;
  return (
    <button type="button" className="plan-details" aria-expanded={expanded} onClick={toggle}
      title={expanded ? "Hide plan and tracks" : "Show plan and tracks"}>
      <StateLabel tone={hasPlan ? "accent" : "good"}>{hasPlan ? planSummary(item) : "Healthy"}</StateLabel>
      <small>
        {item.listingState === "iso_unlisted" ? "Track list unavailable"
          : `${audio} audio · ${subtitles} ${subtitles === 1 ? "subtitle" : "subtitles"}`}
        {Icons.down({ width: 14, height: 14 })}
      </small>
    </button>
  );
}

function PlanDetails({ item }: { item: LibraryRow }) {
  const view = libraryRowView(item);
  return (
    <div className="plan-breakdown">
      <div>
        <strong>Plan</strong>
        {item.reasons.length > 0 ? <PlanStatus lines={item.reasons} /> : item.suggestion ? planSummary(item) : "No changes suggested."}
      </div>
      {item.listingState === "iso_unlisted" ? <span>Track list unavailable</span> : (
        <>
          <div><strong>Audio</strong><PillList items={view.audioTracks} empty={view.audio} /></div>
          <div><strong>Subtitles</strong><PillList items={view.subtitleTracks} empty={view.subtitles} /></div>
        </>
      )}
    </div>
  );
}

function MovieEncodeTarget({
  item,
  onDone,
  onHealth,
  houseVideoTarget,
  av1Available,
}: {
  item: LibraryRow;
  onDone: () => void;
  onHealth?: (health: { healthyCount: number; suggestionCount: number }) => void;
  houseVideoTarget: "hevc" | "av1";
  av1Available: boolean;
}) {
  const [note, setNote] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  return (
    <div className="movie-target">
      <EncodeTargetSelect
        compact
        showLabel={false}
        value={item.videoTarget ?? null}
        houseTarget={houseVideoTarget}
        av1Available={av1Available}
        onChange={(videoTarget) => {
          void api.setItemVideoTarget(item.id, videoTarget).then((result) => {
            setNote({ tone: "ok", text: "Encode target saved." });
            onHealth?.(result);
            onDone();
          }).catch((error: Error) => setNote({ tone: "bad", text: error.message }));
        }}
      />
      {note ? <ActionNote tone={note.tone}>{note.text}</ActionNote> : null}
    </div>
  );
}
