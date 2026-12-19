import { formatSize, type LibraryRow } from "../api";
import { containerName } from "../title-changes";
import { fileNameFromPath, formatDuration, hdrLabel } from "../title-display";
import { codecName } from "./FileComparison";
import { Poster } from "./ListControls";
import { Icons } from "./icons";

export function sourcePicture(item: LibraryRow) {
  const r = item.report;
  if (!r?.videoCodec) return item.videoLabel || "Unknown format";
  return [codecName(r.videoCodec), r.width && r.height ? `${r.width} × ${r.height}` : null].filter(Boolean).join(" · ");
}

export function pictureDetail(item: LibraryRow) {
  const r = item.report;
  if (!r) return null;
  return [r.bitDepth && `${r.bitDepth}-bit`, r.hdr && hdrLabel(r.hdr), r.doviProfile && `Profile ${r.doviProfile}`]
    .filter(Boolean)
    .join(" · ");
}

export function TitleFacts({ item }: { item: LibraryRow }) {
  const r = item.report;
  const metadata = [item.instanceName, item.quality, formatDuration(r?.durationSec), r?.chapterCount && `${r.chapterCount} chapters`];
  return (
    <header className="file-header">
      <Poster itemId={item.hasPoster ? item.id : null} series={item.type === "episode"} />
      <div className="file-identity">
        <h1>{item.displayTitle}</h1>
        <p>{metadata.filter(Boolean).join(" · ")}</p>
        {item.links?.length ? (
          <div className="file-links">
            {item.links.map((link) => (
              <a key={link.href} href={link.href} target="_blank" rel="noreferrer">
                {link.label}
                {Icons.open()}
              </a>
            ))}
          </div>
        ) : null}
      </div>
      <dl className="file-stats">
        <div>
          <dt>File size</dt>
          <dd>{item.sizeBytes > 0 ? formatSize(item.sizeBytes) : "Unknown"}</dd>
        </div>
        <div>
          <dt>Container</dt>
          <dd>{containerName(item.path)}</dd>
        </div>
        {r?.sizePerHourGb != null && (
          <div>
            <dt>GB per hour</dt>
            <dd>{r.sizePerHourGb.toFixed(2)}</dd>
          </div>
        )}
        {r?.listingState === "complete" && (
          <>
            <div>
              <dt>Audio</dt>
              <dd>{r.audio.length}</dd>
            </div>
            <div>
              <dt>Subtitles</dt>
              <dd>{r.subtitles.length}</dd>
            </div>
          </>
        )}
      </dl>
      <details className="file-location">
        <summary>
          {Icons.chevron()}
          <span>{fileNameFromPath(item.path) || "File details"}</span>
        </summary>
        <p>{item.path || "No file path from Radarr or Sonarr yet."}</p>
        {r && <p>{[sourcePicture(item), pictureDetail(item), r.sourceMethod].filter(Boolean).join(" · ")}</p>}
      </details>
      {item.sharedFileLabel && <p className="plan-alert">{item.sharedFileLabel}. Changes affect every episode in this file.</p>}
    </header>
  );
}
