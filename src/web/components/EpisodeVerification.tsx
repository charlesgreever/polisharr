import { useEffect, useState } from "react";
import { evidenceMethods, type EpisodeFinding, type VerificationPage } from "../../episode-verification";
import { api } from "../api";
import { pollWhileVisible } from "../poll";

const names = { metadata: "Embedded tags", audio: "Audio fingerprint", subtitles: "Subtitles", speech: "Speech", ocr: "Title card" };
const labels = {
  match: "Likely match", mismatch: "Likely mismatch", conflict: "Conflicting clues",
  shared: "Shared file", uncertain: "Inconclusive", unreadable: "Could not check file",
};
const confidence = { high: "High confidence", medium: "Medium confidence", low: "Low confidence" };

export function VerificationResults({ items }: { items: EpisodeFinding[] }) {
  return <div className="verification-results">
    {items.map((item) => <details key={item.id}>
      <summary>
        <strong>{item.label}</strong>
        <span className={item.status === "match" && !item.duplicates.length ? "text-muted" : "font-medium"}>
          {labels[item.status]}{item.duplicates.length > 0 && " · Matching audio"}
        </span>
        <span>{item.status === "mismatch" ? item.likely : item.likely ? confidence[item.confidence] : "View evidence"}</span>
      </summary>
      <div className="space-y-1 py-2">
        {item.likely && <p>{confidence[item.confidence]} · {item.likely}</p>}
        {item.status === "shared" && <p>Sonarr assigns several episodes to this file. Check whether it contains multiple parts.</p>}
        {item.duplicates.length > 0 && <p>Matching audio in {item.duplicates.join(", ")}. Compare both copies before changing files.</p>}
        <dl>
          {evidenceMethods.map((method) => <div key={method} className="flex flex-wrap gap-x-4">
            <dt className="w-36 text-muted">{names[method]}</dt>
            <dd>{item.unavailable.includes(method) ? "Unavailable" : item.evidence[method] ??
              (method === "audio" ? item.duplicates.length ? "Three samples matched" : "No duplicate found" : "No clear title")}</dd>
          </div>)}
        </dl>
        <a className="inline-block underline" href={`/series/episodes/${encodeURIComponent(item.id)}`}>Open episode</a>
      </div>
    </details>)}
  </div>;
}

export function EpisodeVerification({ instance, series }: { instance: string; series: number }) {
  const [page, setPage] = useState<VerificationPage>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [offset, setOffset] = useState(0);
  const [flagged, setFlagged] = useState(true);
  const [visible, setVisible] = useState(false);
  const [reload, setReload] = useState(0);
  const running = page?.status === "running";

  useEffect(() => {
    if (busy) return;
    async function load(signal: AbortSignal) {
      try {
        const next = await api.verification(instance, series, offset, flagged, signal);
        if (signal.aborted) return;
        setPage(next);
        setError("");
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : "Could not load the episode report.");
      }
    }
    if (running) return pollWhileVisible(4000, load, false);
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [instance, series, offset, flagged, busy, running, reload]);

  async function change() {
    setBusy(true);
    setError("");
    try {
      if (running) await api.cancelVerification(instance, series);
      else {
        setPage(await api.verifyEpisodes(instance, series));
        setOffset(0);
        setVisible(true);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change the scan.");
    } finally {
      setBusy(false);
    }
  }

  return <section className="episode-verification" aria-label="Episode verification">
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className="btn-secondary" disabled={busy} onClick={() => void change()}>
        {running ? "Cancel scan" : page?.status === "complete" ? "Scan again" : "Verify episodes"}
      </button>
      {running && <span role="status">Checking {page.done} of {page.total} files. You can leave this page.</span>}
      {page?.status === "complete" && <>
        <button type="button" className="btn-secondary" aria-expanded={visible} onClick={() => setVisible(!visible)}>
          {visible ? "Hide report" : "View report"} · {page.flagged} to review
        </button>
        <span className="text-muted">{page.total} episodes checked {page.completedAt && new Date(page.completedAt).toLocaleString()}</span>
      </>}
      {page?.status === "stale" && <span>The series changed. Scan again for current results.</span>}
      {page?.status === "cancelled" && <span>Scan cancelled.</span>}
      {(!page || page.status === "idle") && <span className="text-muted">Compare tags, audio, subtitles, speech and title cards with Sonarr. Files stay unchanged.</span>}
      {page?.message && <span role="status">{page.message}</span>}
      {error && <span role="alert">{error} <button type="button" className="underline" onClick={() => setReload(reload + 1)}>Retry</button></span>}
    </div>
    {visible && page?.status === "complete" && <>
      <div className="my-3 flex flex-wrap gap-4">
        <label><input type="checkbox" checked={flagged} onChange={() => { setFlagged(!flagged); setOffset(0); }} /> Only show episodes to review</label>
        <span className="text-muted">Open a row to compare clues. Samples can miss a mismatch.</span>
      </div>
      {page.items.length ? <VerificationResults items={page.items} /> : <p>No episodes to review. Clear the filter to see inconclusive results.</p>}
      <div className="mt-2 flex gap-2">
        {offset > 0 && <button className="btn-secondary" onClick={() => setOffset(Math.max(0, offset - 50))}>Previous</button>}
        {page.nextOffset !== null && <button className="btn-secondary" onClick={() => setOffset(page.nextOffset!)}>Next</button>}
      </div>
    </>}
  </section>;
}
