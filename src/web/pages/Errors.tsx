import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, type FileError } from "../api";
import { Icons } from "../components/icons";
import { StateLabel } from "../components/ListControls";
import { PagedListControls } from "../components/PagedListControls";
import { PageHead } from "../components/Shell";
import { usePagedList } from "../use-paged-list";

export function fileGuidance(reason: string) {
  if (/could not find ffprobe|spawn .*ffprobe.*ENOENT/i.test(reason)) {
    return { issue: "Inspection tool missing", step: "Check that the machine running Polisharr has ffprobe installed and the FFPROBE setting points to it." };
  }
  if (/cannot find it|no such file|ENOENT|file not found/i.test(reason)) {
    return { issue: "File missing", step: "Check that Polisharr can see the folder at this path. If the file moved, refresh the library from Movies or Series." };
  }
  if (/permission denied|EACCES|not readable|access denied|EPERM/i.test(reason)) {
    return { issue: "Access problem", step: "Check the folder mount. Make sure the account running Polisharr can open each parent folder and read the file." };
  }
  if (/source file ends at|premature end|unexpected end of file|truncated/i.test(reason)) {
    return { issue: "File ends early", step: "Try playing the last few minutes. If the video cuts off, restore a complete copy and recheck the file." };
  }
  if (/timed out|timeout|input\/output error|stale file handle|network is unreachable/i.test(reason)) {
    return { issue: "Read interrupted", step: "Check the drive or network share. Try opening the file on the machine running Polisharr, then recheck it." };
  }
  if (/invalid data|moov atom not found|invalid header|EBML header/i.test(reason)) {
    return { issue: "Format problem", step: "Check that the file plays and the transfer finished. If playback fails too, try a fresh copy." };
  }
  if (/command failed: .*ffprobe .*quiet/i.test(reason)) {
    return { issue: "Inspection failed", step: "Recheck the file to request a detailed error from ffprobe. Try playing it on the machine running Polisharr." };
  }
  return { issue: "Inspection failed", step: "Try playing the file on the same machine. If it plays, check that Polisharr can run its media inspection tool (ffprobe)." };
}

export function ErrorsPage() {
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [resolved, setResolved] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);
  const list = usePagedList({
    loadPage: (offset, limit) => api.errors(offset, limit, query),
    queryKey: query, keyOf: (row: FileError) => row.path,
  });
  function reset() {
    setQuery("");
    setSearch("");
  }
  return (
    <section className="collection operations errors-page">
      <PageHead title="Errors">
        <button className="btn-secondary" type="button" disabled={list.loading}
          onClick={() => { setResolved(""); void list.refresh(); }}>
          {Icons.refresh()} Refresh list
        </button>
      </PageHead>
      <div className="list-toolbar error-tools">
        <div>
          <strong>{list.loaded ? `${list.total.toLocaleString()} ${list.total === 1 ? "file" : "files"} ${query ? "found" : "to check"}` : "File checks"}</strong>
          <small>Polisharr skips titles that are still downloading.</small>
        </div>
        <label className="history-search">
          {Icons.search()}
          <input type="search" value={search} onChange={(event) => setSearch(event.target.value)}
            aria-label="Search errors" placeholder="Search titles, paths or reasons" />
        </label>
      </div>
      {resolved && <div className="ops-notice" role="status">{Icons.check()} {resolved} passed inspection.</div>}
      {!list.loaded && list.loading && <div className="empty">Loading file errors…</div>}
      {list.loaded && !list.items.length && !list.error && (
        <div className="list-panel decision-empty">
          {query ? Icons.search() : Icons.check()}
          <strong>{query ? "No matching file errors" : "No file errors"}</strong>
          {query ? <button type="button" className="btn-secondary" onClick={reset}>Clear search</button>
            : <p>When Polisharr cannot read a library file, you will see the path and steps to check here.</p>}
        </div>
      )}
      <div className="ops-stack">
        {list.items.map((row) => (
          <FileProblem key={row.path} row={row} onCheck={async (id) => {
            setResolved("");
            try {
              await api.recheckFile(id);
              setResolved(row.fileName);
            } finally {
              await list.refresh();
            }
          }} />
        ))}
      </div>
      <PagedListControls loading={list.loading} error={list.error} nextOffset={list.nextOffset} noun="errors" onLoadMore={list.loadMore} onRetry={list.reload} />
      <p className="error-job-link">Looking for a failed job? <Link className="section-link" to="/queue?view=finished">View finished jobs {Icons.arrow()}</Link></p>
    </section>
  );
}

function FileProblem({ row, onCheck }: { row: FileError; onCheck: (id: string) => Promise<void> }) {
  const [checking, setChecking] = useState(false);
  const [failure, setFailure] = useState("");
  const { issue, step } = fileGuidance(row.reason);
  const href = row.href ?? (row.itemId ? `${row.type === "episode" ? "/series/episodes" : "/movies"}/${encodeURIComponent(row.itemId)}` : "");
  async function recheck() {
    if (!row.itemId) return;
    setChecking(true);
    setFailure("");
    try {
      await onCheck(row.itemId);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Polisharr could not check the file.");
    } finally {
      setChecking(false);
    }
  }
  return (
    <article className="list-panel ops-card">
      <header className="ops-head">
        <div>
          <h2>{href ? <Link to={href}>{row.displayTitle}</Link> : row.displayTitle}</h2>
          {row.fileName !== row.displayTitle && <small>{row.fileName}</small>}
        </div>
        <StateLabel tone="bad">{issue}</StateLabel>
      </header>
      <div className="ops-advice">
        <div>
          <h3>{Icons.errors()} What Went Wrong</h3>
          {row.reason.length > 240 ? <details className="long-reason">
            <summary>{row.reason.slice(0, 180)}… <span>Full error</span></summary><pre>{row.reason}</pre>
          </details> : <p>{row.reason}</p>}
        </div>
        <div><h3>{Icons.sliders()} What to Check</h3><p>{step}</p></div>
      </div>
      <footer className="file-actions">
        <FilePath path={row.path} />
        {row.itemId && (
          <button type="button" className="btn-secondary recheck-file" disabled={checking} onClick={() => void recheck()}>
            {Icons.refresh()} {checking ? "Checking…" : "Recheck file"}
          </button>
        )}
      </footer>
      {failure && <p className="form-error" role="alert">{failure === row.reason ? "The file still fails this check." : failure}</p>}
    </article>
  );
}

function FilePath({ path }: { path: string }) {
  const code = useRef<HTMLElement>(null);
  const [label, setLabel] = useState("Copy path");
  useEffect(() => {
    if (label === "Copy path") return;
    const timer = setTimeout(() => setLabel("Copy path"), 3500);
    return () => clearTimeout(timer);
  }, [label]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(path);
      setLabel("Copied");
    } catch {
      // Browsers often disable the clipboard API on local HTTP connections.
      const selection = window.getSelection();
      if (!selection || !code.current) return;
      selection.selectAllChildren(code.current);
      try {
        if (document.execCommand("copy")) {
          selection.removeAllRanges();
          setLabel("Copied");
          return;
        }
      } catch {
        // Leave the text selected so the operator can copy it manually.
      }
      setLabel("Copy selected text");
    }
  }
  return (
    <>
      <code ref={code}>{path}</code>
      <button className="btn-secondary" type="button" onClick={() => void copy()} aria-live="polite">
        {label === "Copied" ? Icons.check() : Icons.layers()} {label}
      </button>
    </>
  );
}
