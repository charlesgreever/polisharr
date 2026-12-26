import { fetchJson, trimUrl } from "./arr.ts";
import { normalizeLang } from "./inspect.ts";
import type { InspectionReport } from "./types.ts";

export type PreferredLanguageSearch = {
  kind: "radarr" | "sonarr";
  url: string;
  apiKey: string;
  arrId: number;
  episodeFileId: number | null;
};

export function isArrSearchOnly(actions: string[]): boolean {
  return actions.length > 0 && actions.every((action) => action === "search_language" || action === "search_release");
}

export function soleNonPreferredAudio(
  audio: InspectionReport["audio"],
  preferred: string | string[],
): boolean {
  const usable = audio.filter((track) => track.channels > 0);
  if (usable.length !== 1) return false;
  const language = normalizeLang(usable[0]?.language ?? "und");
  if (language === "und") return false;
  return Array.isArray(preferred) ? !preferred.includes(language) : language !== normalizeLang(preferred);
}

export async function deleteArrFileAndSearch(
  input: PreferredLanguageSearch,
  httpFetch: typeof fetch,
): Promise<{ ok: true } | { ok: false; removed?: true; error: string }> {
  const app = input.kind === "radarr" ? "Radarr" : "Sonarr";
  try {
    const fileId = input.kind === "radarr"
      ? await radarrMovieFileId(input, httpFetch)
      : input.episodeFileId;
    if (fileId == null || !Number.isSafeInteger(fileId) || fileId <= 0) {
      return { ok: false, error: `${app} has no file to replace on this title.` };
    }
    const filePath = input.kind === "radarr" ? `/api/v3/moviefile/${fileId}` : `/api/v3/episodefile/${fileId}`;
    const deleted = await httpFetch(`${trimUrl(input.url)}${filePath}`, {
      method: "DELETE",
      headers: { "X-Api-Key": input.apiKey },
    });
    if (!deleted.ok) {
      return { ok: false, error: `${app} could not remove the current file. The library file is unchanged.` };
    }
    return searchAfterRemoval(input, httpFetch);
  } catch {
    return { ok: false, error: `Polisharr lost contact with ${app}. Check whether the file still exists before trying again.` };
  }
}

export async function searchAfterRemoval(
  input: Omit<PreferredLanguageSearch, "episodeFileId">,
  httpFetch: typeof fetch,
): Promise<{ ok: true } | { ok: false; removed: true; error: string }> {
  const app = input.kind === "radarr" ? "Radarr" : "Sonarr";
  try {
    const command = input.kind === "radarr"
      ? { name: "MoviesSearch", movieIds: [input.arrId] }
      : { name: "EpisodeSearch", episodeIds: [input.arrId] };
    const searched = await httpFetch(`${trimUrl(input.url)}/api/v3/command`, {
      method: "POST",
      headers: { "X-Api-Key": input.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify(command),
    });
    if (!searched.ok) {
      return { ok: false, removed: true, error: `${app} removed the file but the search did not start. Check ${app}.` };
    }
    return { ok: true };
  } catch {
    return { ok: false, removed: true, error: `${app} removed the file. Polisharr could not confirm whether the search started. Check ${app} before retrying.` };
  }
}

export type ArrUntrack = {
  kind: "radarr" | "sonarr";
  url: string;
  apiKey: string;
  movieId?: number;
  seriesId?: number;
};

export async function deleteArrTrackedTitle(
  input: ArrUntrack,
  httpFetch: typeof fetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const app = input.kind === "radarr" ? "Radarr" : "Sonarr";
  const path = input.kind === "radarr"
    ? `/api/v3/movie/${input.movieId}?deleteFiles=true&addImportExclusion=true`
    : `/api/v3/series/${input.seriesId}?deleteFiles=true&addImportListExclusion=true`;
  if (input.kind === "radarr" && (input.movieId == null || !Number.isSafeInteger(input.movieId) || input.movieId <= 0)) {
    return { ok: false, error: `${app} has no movie to stop tracking.` };
  }
  if (input.kind === "sonarr" && (input.seriesId == null || !Number.isSafeInteger(input.seriesId) || input.seriesId <= 0)) {
    return { ok: false, error: `${app} has no series to stop tracking.` };
  }
  try {
    const deleted = await httpFetch(`${trimUrl(input.url)}${path}`, {
      method: "DELETE",
      headers: { "X-Api-Key": input.apiKey },
    });
    if (!deleted.ok) {
      return { ok: false, error: `${app} could not remove this title. The library file is unchanged.` };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: `${app} could not be reached. The library file is unchanged.` };
  }
}

async function radarrMovieFileId(input: PreferredLanguageSearch, httpFetch: typeof fetch): Promise<number | null> {
  const payload = await fetchJson({ url: input.url, apiKey: input.apiKey }, `/api/v3/movie/${input.arrId}`, httpFetch);
  const row = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  const file = row.movieFile && typeof row.movieFile === "object" ? row.movieFile as Record<string, unknown> : {};
  return typeof file.id === "number" && Number.isSafeInteger(file.id) ? file.id : null;
}
