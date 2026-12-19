import { describe, expect, it, vi } from "vitest";
import { requestReplacement, arrAppName, replaceSearchConfirm, untrackConfirm } from "./library-replace.ts";

describe("library replace copy", () => {
  it.each([true, false])("offers a search-only retry after a confirmed deletion (accept %s)", async (accept) => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (path: string) => {
      requests.push(path);
      if (path.endsWith("/retry-search")) return Response.json({ ok: true });
      return Response.json({ error: "Sonarr removed the file.", removed: true }, { status: 502 });
    });
    const confirm = vi.fn(() => accept);
    vi.stubGlobal("window", { confirm });
    try {
      const result = requestReplacement("ep-35", "replace-search");
      if (accept) await expect(result).resolves.toMatchObject({ ok: true });
      else await expect(result).rejects.toThrow(/Sonarr removed/);
      expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/without deleting/i));
      const expected = ["/api/library/items/ep-35/replace-search"];
      if (accept) expected.push("/api/library/items/ep-35/retry-search");
      expect(requests).toEqual(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("names Radarr or Sonarr and warns when a shared file would go away", () => {
    expect(arrAppName("movie")).toBe("Radarr");
    expect(arrAppName("episode")).toBe("Sonarr");
    expect(replaceSearchConfirm("Sonarr")).toMatch(/Sonarr to search again/);
    expect(replaceSearchConfirm("Sonarr")).toMatch(/quality profile/);
    expect(replaceSearchConfirm("Sonarr", "Same file as S08E36")).toMatch(/Same file as S08E36 also goes away/);
  });

  it("says stop tracking deletes files for a movie or a whole series", () => {
    expect(untrackConfirm("Radarr", "Dune", "movie")).toBe(
      "Radarr will stop tracking Dune, delete its files, and will not keep this movie.",
    );
    expect(untrackConfirm("Sonarr", "SpongeBob SquarePants", "series")).toBe(
      "Sonarr will stop tracking SpongeBob SquarePants, delete every episode file, and will not keep this series.",
    );
  });
});
