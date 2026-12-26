import { formatGbHour, formatSize, type ReviewCompareFrame } from "../api";
import { channelLabel, hdrLabel } from "../title-display";

type Frame = ReviewCompareFrame;

export function codecName(codec: string | null) {
  return codec?.toLowerCase() === "h264" ? "H.264" : codec?.toUpperCase();
}

export function addedStereoCount(before: Frame, after: Frame): number {
  const languages = (frame: Frame) => new Set(frame.audio?.filter((track) => !track.commentary && track.channels === 2)
    .map((track) => track.language));
  const existing = languages(before);
  return [...languages(after)].filter((language) => !existing.has(language)).length;
}

export function audioLabels(frame: Frame): string {
  return frame.audio?.map((track) =>
    `${track.language} ${track.codec.toUpperCase()} ${channelLabel(track.channels)}${track.commentary ? " commentary" : ""}${track.default ? " (default)" : ""}`
  ).join("\n") || "None";
}

export function clock(seconds: number) {
  const total = Math.round(seconds);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${Math.floor(total / 3600)}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
}

export function comparisonRows({ before, after }: { before: Frame; after: Frame }) {
  const fields: Array<[string, (frame: Frame) => string | undefined]> = [
    ["File size", (frame) => frame.sizeBytes == null ? undefined : formatSize(frame.sizeBytes)],
    ["Size per hour", (frame) => frame.sizePerHourGb == null ? undefined : formatGbHour(frame.sizePerHourGb)],
    ["Container", (frame) => frame.container],
    ["Video", (frame) => [codecName(frame.codec), frame.bitDepth ? `${frame.bitDepth}-bit` : null,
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

export function ComparisonTable({ heading, rows, originalLabel = "Before" }: {
  heading: string;
  rows: ReturnType<typeof comparisonRows>;
  originalLabel?: string;
}) {
  return (
    <table>
      <thead><tr><th>File details</th><th>{originalLabel}</th><th>{heading}</th></tr></thead>
      <tbody>
        {rows.map(({ name, original, result }) => {
          const changed = original != null && result != null && original !== result;
          const tracks = name === "Audio" || name === "Subtitles";
          return (
            <tr key={name} className={changed ? "changed-field" : undefined}>
              <th scope="row">{name}</th>
              <td>{tracks ? trackLines(original, result, "before") : original || "—"}</td>
              <td>{tracks ? trackLines(result, original, "after") : result || "—"}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

const languages = new Intl.DisplayNames("en", { type: "language", fallback: "none" });

function trackCaption(line: string) {
  const parts = /^([a-z]{2,3}) (\S+)(.*)$/.exec(line);
  if (!parts) return line;
  const [, code, codec, rest] = parts;
  const language = code === "und" ? "Untagged" : languages.of(code) ?? code;
  return `${language} · ${codec.toUpperCase()}${rest}`;
}

// Match duplicate tracks once each, even when the new file lists them in a different order.
function trackLines(value: string | undefined, other: string | undefined, side: "before" | "after") {
  if (!value) return "Unavailable";
  if (value === "None") return value;
  const matches = other?.split("\n") ?? [];
  return value.split("\n").map((line, index) => {
    const match = matches.indexOf(line);
    if (match >= 0) matches.splice(match, 1);
    const different = other && match < 0;
    return (
      <span className={different ? `track-difference track-${side}` : "track-match"} key={index}>
        {different && <>
          <span className="sr-only">{side === "before" ? "Original only. " : "New or changed. "}</span>
          <span aria-hidden="true">{side === "before" ? "− " : "+ "}</span>
        </>}
        {trackCaption(line)}
      </span>
    );
  });
}
