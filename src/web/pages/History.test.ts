// @vitest-environment happy-dom
import { createRoot } from "react-dom/client";
import { act, createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { HistoryComparison, HistoryRow } from "../api";
import { changeSummary, HistoryTable } from "./History";

describe("History titles", () => {
  it("links a title that is still in the library", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(HistoryTable, {
      items: [
        { id: "1", displayTitle: "Film", outcome: "kept", bytesSaved: 10, createdAt: 1, href: "/movies/film" },
        { id: "2", displayTitle: "Gone", outcome: "failed", bytesSaved: 0, createdAt: 2 },
      ],
    })));
    expect(html).toContain("href=\"/movies/film\"");
    expect(html).toContain("Gone");
    expect(html).not.toContain("History is the log");
  });
});


const before: HistoryComparison["before"] = {
  codec: "h264", container: "MP4", quality: "HD", sizeBytes: 8 * 1024 ** 3, sizePerHourGb: 4,
  tracks: "1 audio / 1 subtitles", durationSec: 7200, width: 1920, height: 1080,
  audio: [{ index: 1, language: "eng", codec: "ac3", channels: 6 }], subtitles: ["fra pgs"],
};
const comparison: HistoryComparison = {
  before, stageMs: { encode: 12500, validate: 120 }, flagReason: null, nodeName: "Studio", intentOrigin: "direct",
  after: {
    ...before, codec: "hevc", videoEncoded: true, container: "MKV", sizeBytes: 2 * 1024 ** 3,
    tracks: "1 audio / 0 subtitles", subtitles: [], durationSec: 7199,
    audio: [{ index: 1, language: "eng", codec: "aac", channels: 2 }],
  },
};

describe("History comparisons", () => {
  it("shows a refresh warning on the kept file without opening the comparison", () => {
    const warning = "Plex returned HTTP 503.";
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(HistoryTable, {
      items: [{
        id: "1", displayTitle: "Film", createdAt: 1, bytesSaved: 10,
        outcome: "kept", comparison: { ...comparison, warning },
      }],
    })));
    expect(html).toContain("Polisharr replaced the library file.");
    expect(html).toContain(warning);
    expect(html).toContain('aria-expanded="false"');
  });

  it("distinguishes a copied video from a same-codec encode", () => {
    expect(changeSummary({ ...comparison, before, after: { ...before, videoEncoded: false } })).toBe("Copied video");
    expect(changeSummary({ ...comparison, before, after: { ...before, videoEncoded: true } })).toBe("Re-encoded H264");
  });

  it.each(["kept", "flagged", "discarded"] as const)("shows measured file details for a %s copy", async (outcome) => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    const root = createRoot(container);
    const row: HistoryRow = { id: "1", displayTitle: "Film", createdAt: 1, bytesSaved: 0, outcome, comparison };
    try {
      await act(async () => root.render(createElement(MemoryRouter, null, createElement(HistoryTable, { items: [row] }))));
      expect(container.textContent).toContain("H264 → HEVC");
      expect(container.textContent).toContain("MP4 → MKV");
      expect(container.textContent).toContain("Added stereo");
      const compare = container.querySelector("button");
      expect(compare?.getAttribute("aria-expanded")).toBe("false");
      await act(async () => compare?.click());
      expect(compare?.getAttribute("aria-expanded")).toBe("true");
      for (const label of ["Encode video 12.5 s", "Verify copy 120 ms", "Before", "8.00 GB", "2.00 GB", "2:00:00", "1:59:59", "English · AC3 5.1", "English · AAC stereo", "French · PGS", "Studio"]) {
        expect(container.textContent).toContain(label);
      }
      if (outcome === "kept") {
        expect(container.textContent).toContain("After");
        expect(container.textContent).toContain("Direct write");
        expect(container.textContent).toContain("6.00 GB saved");
        expect(container.textContent).toContain("75% smaller");
      } else {
        expect(container.textContent).toContain(outcome === "flagged" ? "Flagged copy" : "Discarded copy");
        expect(container.textContent).toContain("Unchanged");
        expect(container.textContent).not.toContain("GB saved");
      }
      await act(async () => compare?.click());
      expect(container.textContent).not.toContain("French · PGS");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows recovered sizes and leaves the result unknown when an older job saved zero bytes", async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    const root = createRoot(container);
    const previous: HistoryRow = {
      id: "1", displayTitle: "Film", outcome: "kept", createdAt: 1, bytesSaved: 0,
      recovered: { beforeBytes: 4 * 1024 ** 3, beforeContainer: "MP4", afterContainer: "MKV" },
    };
    try {
      await act(async () => root.render(createElement(MemoryRouter, null, createElement(HistoryTable, { items: [previous] }))));
      expect(container.textContent).toContain("Recovered details");
      expect(container.textContent).toContain("Size unknown");
      await act(async () => container.querySelector("button")?.click());
      expect(container.textContent).toContain("4.00 GB");
      expect(container.textContent).toContain("MP4");
      expect(container.textContent).not.toContain("Unchanged");
    } finally {
      act(() => root.unmount());
    }
  });

  it("reports growth, failures and older results without inventing savings or measurements", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(HistoryTable, {
      items: [
        { id: "1", displayTitle: "Larger", createdAt: 1, bytesSaved: 0, outcome: "kept",
          comparison: { flagReason: null, before: comparison.after, after: before } },
        { id: "2", displayTitle: "Error", createdAt: 2, bytesSaved: 0, outcome: "failed", error: "No space left." },
        { id: "3", displayTitle: "Older", createdAt: 3, bytesSaved: 0, outcome: "kept" },
      ],
    })));
    expect(html).toContain("6.00 GB added");
    expect(html).toContain("No space left.");
    expect(html).toContain("No comparison available.");
    expect(html).not.toContain("Compare files for Older");
  });
});

it("reports added dialogue stereo when the original already had stereo commentary", () => {
  const commentary = { index: 2, channels: 2, codec: "aac", language: "eng", commentary: true };
  expect(changeSummary({ ...comparison, before: { ...before, audio: [...before.audio!, commentary] } })).toContain("Added stereo");
});
