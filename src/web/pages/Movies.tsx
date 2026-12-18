import { useEffect, useRef, useState } from "react";
import { api, type LibraryRow } from "../api";
import { PageHead } from "../components/Shell";
import { RefreshLibrary } from "../components/RefreshLibrary";
import { LibraryHealthPills } from "../components/LibraryHealthPills";
import { LibraryMediaRow, LibraryMediaHeaders } from "../components/LibraryMediaCells";
import { loadRetainedPages, mergePage } from "../library-pages";

export function MoviesPage() {
  const [items, setItems] = useState<LibraryRow[]>([]);
  const [sort, setSort] = useState<"title" | "size" | "quality">("title");
  const [work, setWork] = useState(false);
  const [error, setError] = useState("");
  const [nextOffset, setNextOffset] = useState<number | null>(0);
  const [loading, setLoading] = useState(true);
  const [total, setTotal] = useState(0);
  const [libraryTotal, setLibraryTotal] = useState(0);
  const [healthyCount, setHealthyCount] = useState(0);
  const [suggestionCount, setSuggestionCount] = useState(0);
  const [houseVideoTarget, setHouseVideoTarget] = useState<"hevc" | "av1">("hevc");
  const [av1Available, setAv1Available] = useState(false);
  const loadingRef = useRef(false);
  const activeSortRef = useRef(sort);
  const currentSortRef = useRef(sort);
  const currentWorkRef = useRef(work);
  const pendingSortResetRef = useRef(false);
  const pendingRetainRef = useRef(false);
  const itemsRef = useRef<LibraryRow[]>([]);
  itemsRef.current = items;

  const load = async (reset = false, requestedSort = currentSortRef.current, requestedWork = currentWorkRef.current) => {
    if (loadingRef.current) {
      if (reset) pendingSortResetRef.current = true;
      return;
    }
    const offset = reset ? 0 : nextOffset;
    if (offset == null) return;
    loadingRef.current = true;
    activeSortRef.current = requestedSort;
    setLoading(true);
    setError("");
    try {
      const page = await api.movies(offset, 50, requestedSort, requestedWork);
      setItems((current) => {
        const next = reset ? page.items : mergePage(current, page.items);
        itemsRef.current = next;
        return next;
      });
      setNextOffset(page.nextOffset);
      setTotal(page.total);
      setLibraryTotal(page.libraryTotal ?? page.total);
      setHealthyCount(page.healthyCount ?? 0);
      setSuggestionCount(page.suggestionCount ?? 0);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Movies could not be loaded.");
    } finally {
      loadingRef.current = false;
      setLoading(false);
      if (pendingSortResetRef.current) {
        pendingSortResetRef.current = false;
        pendingRetainRef.current = false;
        void load(true, currentSortRef.current, currentWorkRef.current);
      } else if (pendingRetainRef.current) {
        pendingRetainRef.current = false;
        void refreshLoaded();
      }
    }
  };

  const refreshLoaded = async () => {
    if (loadingRef.current) {
      pendingRetainRef.current = true;
      return;
    }
    const loadedCount = Math.max(itemsRef.current.length, 1);
    const requestedSort = currentSortRef.current;
    loadingRef.current = true;
    activeSortRef.current = requestedSort;
    setLoading(true);
    setError("");
    try {
      let total = 0;
      let libraryTotal = 0;
      let healthyCount = 0;
      let suggestionCount = 0;
      const page = await loadRetainedPages(async (offset) => {
        const result = await api.movies(offset, 50, requestedSort, currentWorkRef.current);
        if (offset === 0) {
          total = result.total;
          libraryTotal = result.libraryTotal ?? result.total;
          healthyCount = result.healthyCount ?? 0;
          suggestionCount = result.suggestionCount ?? 0;
        }
        return result;
      }, loadedCount);
      if (activeSortRef.current !== requestedSort) return;
      itemsRef.current = page.items;
      setItems(page.items);
      setNextOffset(page.nextOffset);
      setTotal(total);
      setLibraryTotal(libraryTotal);
      setHealthyCount(healthyCount);
      setSuggestionCount(suggestionCount);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Movies could not be loaded.");
    } finally {
      loadingRef.current = false;
      setLoading(false);
      if (pendingSortResetRef.current) {
        pendingSortResetRef.current = false;
        pendingRetainRef.current = false;
        void load(true, currentSortRef.current, currentWorkRef.current);
      } else if (pendingRetainRef.current) {
        pendingRetainRef.current = false;
        void refreshLoaded();
      }
    }
  };
  useEffect(() => {
    void api.settings().then((settings) => {
      setHouseVideoTarget(settings.movieVideoTarget === "av1" ? "av1" : "hevc");
    }).catch(() => undefined);
    void api.nodes().then((payload) => setAv1Available(Boolean(payload.av1Available))).catch(() => undefined);
  }, []);

  useEffect(() => {
    currentSortRef.current = sort;
    currentWorkRef.current = work;
    if (loadingRef.current) {
      pendingSortResetRef.current = true;
      return;
    }
    void load(true, sort, work);
  }, [sort, work]);

  return (
    <section className="collection">
      <PageHead title="Movies">
        <RefreshLibrary onDone={() => void load(true)} />
      </PageHead>
      {libraryTotal > 0 && (
        <div className="list-toolbar">
          <strong>{libraryTotal.toLocaleString()} {libraryTotal === 1 ? "movie" : "movies"}</strong>
          <LibraryHealthPills healthyCount={healthyCount} suggestionCount={suggestionCount}
            work={work} onWorkChange={setWork} noun="movies" />
          <label className="list-sort">Sort by
            <select value={sort} onChange={(event) => {
              const next = event.target.value;
              if (next === "title" || next === "size" || next === "quality") setSort(next);
            }}>
              <option value="title">Title (A–Z)</option>
              <option value="size">Largest first</option>
              <option value="quality">Quality (A–Z)</option>
            </select>
          </label>
        </div>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      {items.length === 0 ? (
        !error && <div className="empty">
          {loading ? "Loading movies…" : work && libraryTotal > 0 ? "Every movie is healthy."
            : "Refresh the library to load movies from Radarr."}
        </div>
      ) : (
        <div className="list-panel">
          <table className="library-table movie-table">
            <thead>
              <tr>
                <th aria-sort={sort === "title" ? "ascending" : undefined}>
                  <button type="button" onClick={() => setSort("title")}>Title</button>
                </th>
                <LibraryMediaHeaders
                  sort={sort}
                  onQuality={() => setSort("quality")}
                  onSize={() => setSort("size")}
                  encodeTarget
                  encodeTargetTip="Choose the video format for this movie. Default follows the Movies target in Settings."
                  actionsTip="Queue schedules the suggested work. Open More actions to edit the plan, exempt the movie from the size cap or manage it in Radarr."
                />
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <LibraryMediaRow
                  key={item.id}
                  item={item}
                  onDone={() => void refreshLoaded()}
                  onHealth={(health) => {
                    setHealthyCount(health.healthyCount);
                    setSuggestionCount(health.suggestionCount);
                  }}
                  houseVideoTarget={houseVideoTarget}
                  av1Available={av1Available}
                />
              ))}
            </tbody>
          </table>
          {nextOffset != null && (
            <div className="list-footer">
              <span>{items.length.toLocaleString()} of {total.toLocaleString()} movies</span>
              <button className="btn-secondary" type="button" disabled={loading} onClick={() => void load()}>
                {loading ? "Loading…" : "Load more movies"}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
