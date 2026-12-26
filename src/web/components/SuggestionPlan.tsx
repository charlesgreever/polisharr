import { Link } from "react-router-dom";
import { formatGbHour, formatSize, type SuggestionRow } from "../api";
import { codecName, ComparisonTable } from "./FileComparison";
import { Icons } from "./icons";

function videoPlan({ actions, now, after, mustEncode, destination }: SuggestionRow) {
  if (destination === "search") return "Find another release";
  const from = codecName(now.codec);
  const to = codecName(after.codec);
  if (!actions.includes("transcode")) return `Copy ${from ? from + " " : ""}video`;
  const codec = from && to && from !== to ? `${from} → ${to}` : to || "video";
  if (mustEncode === false) return `Encode ${codec} if needed`;
  return `${from === to ? "Re-encode" : "Encode"} ${codec}`;
}

function trackPlan(item: SuggestionRow) {
  const changes: string[] = [];
  const stereo = item.actions.includes("add_stereo");
  const replace = stereo && item.stereoSource != null && item.stripAudio.includes(item.stereoSource);
  const audio = item.stripAudio.length - (replace ? item.stereoSources?.length ?? 1 : 0);
  const subs = item.stripSubs.length;
  if (item.now.container && item.now.container !== "MKV") changes.push(`${item.now.container} → MKV`);
  else if (item.actions.includes("remux")) changes.push("Convert to MKV");
  if (replace) changes.push("Replace surround with stereo");
  else if (stereo) changes.push("Add AAC stereo");
  if (audio) changes.push(`Remove ${audio} audio ${audio === 1 ? "track" : "tracks"}`);
  if (subs) changes.push(`Remove ${subs} subtitle ${subs === 1 ? "track" : "tracks"}`);
  if (Object.keys(item.keepAudioLanguages ?? {}).length || Object.keys(item.keepSubsLanguages ?? {}).length) {
    changes.push("Label track languages");
  }
  return changes.join(" · ");
}

export function PlanSummary({ item }: { item: SuggestionRow }) {
  return (
    <>
      <strong>{videoPlan(item)}</strong>
      <small>{item.destination === "search" ? "Confirm the search on the title page."
        : trackPlan(item) || (item.after.sizePerHourGb ? `Target ${formatGbHour(item.after.sizePerHourGb)}` : item.reasons[0])}</small>
    </>
  );
}

function tracks(list: string[], prefix: "Audio: " | "Subtitle: ") {
  return list.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length)).join("\n") || "None";
}

function planRows({ actions, now, after, mustEncode }: SuggestionRow) {
  const encode = actions.includes("transcode");
  const target = codecName(after.codec);
  const rows = [
    { name: "File size", original: formatSize(now.sizeBytes), result: after.sizeBytes == null ? "No estimate" : `≈ ${formatSize(after.sizeBytes)}` },
    { name: "Size per hour", original: formatGbHour(now.sizePerHourGb),
      result: after.sizePerHourGb == null ? undefined : `Target ${formatGbHour(after.sizePerHourGb)}` },
    { name: "Container", original: now.container, result: "MKV" },
    { name: "Video", original: codecName(now.codec), result: encode && mustEncode === false ? `${target} if needed` : target },
  ];
  if (now.tracksAvailable) {
    rows.push(
      { name: "Audio", original: tracks(now.tracks, "Audio: "), result: tracks(after.tracks, "Audio: ") },
      { name: "Subtitles", original: tracks(now.tracks, "Subtitle: "), result: tracks(after.tracks, "Subtitle: ") },
    );
  }
  return rows;
}

export function SuggestionPlan({ item }: { item: SuggestionRow }) {
  const search = item.destination === "search";
  return (
    <div className="file-comparison">
      <div className="comparison-heading">
        <strong>{search ? "Why Search?" : "Why This Plan?"}</strong>
        <Link className="section-link" to={item.href}>{search ? "Open title" : "Edit plan"}{Icons.chevron()}</Link>
      </div>
      <div className="plan-reasons">
        {item.reasons.map((reason, i) => <p key={i}>{reason}</p>)}
        {item.mustEncode === false && <p>Polisharr can copy the video if the track changes meet the size limit or the audio alone fills it.</p>}
        {!search && !item.now.tracksAvailable && <p>The inspection did not record a complete track list.</p>}
      </div>
      {!search && <ComparisonTable originalLabel="Original" heading="Planned" rows={planRows(item)} />}
    </div>
  );
}
