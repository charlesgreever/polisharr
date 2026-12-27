import { useEffect, useState } from "react";
import { api, cachedGet, type LibraryPage, type LibraryRow, type NodesPayload, type SettingsPayload } from "../api";
import { PageHead } from "../components/Shell";
import { RefreshLibrary } from "../components/RefreshLibrary";
import { LibraryHealthPills } from "../components/LibraryHealthPills";
import { LibraryMediaRow, LibraryMediaHeaders } from "../components/LibraryMediaCells";
import { ListSearch } from "../components/Search";
import { useListParams } from "../use-list-params";
import { usePagedList } from "../use-paged-list";

export function MoviesPage() {
  const { params, query, setQuery, work, setWork, setSort } = useListParams();
  const requested = params.get("sort");
  const sort = requested === "quality" || requested === "size" ? requested : "title";
  const cacheKey = `/api/library/movies?offset=0&limit=50&sort=${sort}${work ? "&work=1" : ""}${query ? `&q=${encodeURIComponent(query)}` : ""}`;
  const cachedPage = cachedGet<LibraryPage<LibraryRow>>(cacheKey);
  const cachedSettings = cachedGet<SettingsPayload>("/api/settings");
  const cachedNodes = cachedGet<NodesPayload>("/api/nodes");
  const [libraryTotal, setLibraryTotal] = useState(() => cachedPage?.libraryTotal ?? cachedPage?.total ?? 0);
  const [healthyCount, setHealthyCount] = useState(() => cachedPage?.healthyCount ?? 0);
  const [suggestionCount, setSuggestionCount] = useState(() => cachedPage?.suggestionCount ?? 0);
  const [houseVideoTarget, setHouseVideoTarget] = useState<"hevc" | "av1">(
    cachedSettings?.movieVideoTarget === "av1" ? "av1" : "hevc",
  );
  const [av1Available, setAv1Available] = useState(Boolean(cachedNodes?.av1Available));
  const list = usePagedList({
    queryKey: JSON.stringify([query, sort, work]),
    cacheKey,
    loadPage: (offset, limit, signal) => api.movies(offset, limit, sort, work, query, signal),
    keyOf: (item: LibraryRow) => item.id,
    onPage: (page) => {
      setLibraryTotal(page.libraryTotal ?? page.total);
      setHealthyCount(page.healthyCount ?? 0);
      setSuggestionCount(page.suggestionCount ?? 0);
    },
  });
  const { items, nextOffset, total, loading, error } = list;

  useEffect(() => {
    void api.settings().then((settings) => {
      setHouseVideoTarget(settings.movieVideoTarget === "av1" ? "av1" : "hevc");
    }).catch(() => undefined);
    void api.nodes().then((payload) => setAv1Available(Boolean(payload.av1Available))).catch(() => undefined);
  }, []);

  return (
    <section className="collection">
      <PageHead title="Movies">
        <RefreshLibrary onDone={list.reload} />
      </PageHead>
      {(libraryTotal > 0 || query || work) && (
        <div className="list-toolbar movie-tools">
          <strong role="status">
            {(query || work) && list.loaded && `${total.toLocaleString()} of `}
            {libraryTotal.toLocaleString()} {libraryTotal === 1 ? "movie" : "movies"}
          </strong>
          <ListSearch label="Search movies" value={query} onQuery={setQuery} />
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
      {error && <p className="form-error" role="alert">{error} <button type="button" className="btn-secondary"
        disabled={loading} onClick={list.refresh}>Retry</button></p>}
      {items.length === 0 ? (
        !error && <div className="empty">
          {loading ? "Loading movies…" : query ? "No movies match this search." : work && libraryTotal > 0 ? "Every movie is healthy."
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
                  onDone={list.refresh}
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
              <button className="btn-secondary" type="button" disabled={loading} onClick={list.loadMore}>
                {loading ? "Loading…" : "Load more movies"}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
