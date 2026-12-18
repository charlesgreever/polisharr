// @vitest-environment happy-dom
import { createRoot } from "react-dom/client";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { LibraryRow } from "../api";
import { LibraryMediaRow, LibraryMediaHeaders } from "./LibraryMediaCells";

function row(patch: Partial<LibraryRow> = {}): LibraryRow {
  return {
    id: "movie-1",
    instanceId: "radarr",
    displayTitle: "Film",
    instanceName: "Radarr",
    type: "movie",
    showTitle: null,
    quality: "Bluray-1080p",
    path: "/movies/film.mkv",
    sizeBytes: 1_000,
    sizeExempt: false,
    inspected: true,
    mediaState: "inspected",
    hasPoster: false,
    error: null,
    reasons: [],
    suggestion: { id: "sug-1", actions: ["transcode"], reasons: [] },
    videoLabel: "hevc · 1920x1080",
    audioLabels: ["eng truehd 7.1", "eng aac 2.0"],
    subtitleLabels: [],
    ...patch,
  };
}

function renderCells(item: LibraryRow) {
  return renderToStaticMarkup(createElement(
    MemoryRouter,
    null,
    createElement(
      "table",
      null,
      createElement("tbody", null, createElement(LibraryMediaRow, { item, onDone: () => {} })),
    ),
  ));
}

describe("library media headers", () => {
  it("renders sortable columns as keyboard-accessible buttons", () => {
    const html = renderToStaticMarkup(createElement(
      "table",
      null,
      createElement("thead", null, createElement(
        "tr",
        null,
        createElement(LibraryMediaHeaders, { onQuality: vi.fn(), onSize: vi.fn() }),
      )),
    ));

    expect(html).toContain("<button type=\"button\">Quality</button>");
    expect(html).toContain("<button type=\"button\">Size</button>");
  });
});

describe("library media cells", () => {
  it("shows Healthy and expands the audio and subtitle details on demand", async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      const item = row({ suggestion: null });
      await act(async () => root.render(createElement(MemoryRouter, null,
        createElement("table", null, createElement("tbody", null, createElement(LibraryMediaRow, { item, onDone: () => {} }))))));
      const button = container.querySelector<HTMLButtonElement>("button[aria-expanded]");
      expect(button?.textContent).toContain("Healthy");
      expect(container.textContent).not.toContain("eng truehd 7.1");
      await act(async () => button?.click());
      expect(container.textContent).toContain("eng truehd 7.1");
      expect(container.textContent).toContain("eng aac 2.0");
      expect(container.textContent).not.toContain("eng truehd 7.1, eng aac 2.0");
      expect(container.textContent).toContain("None");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows a plan and inspected details even when a suggestion has no reason text", () => {
    const html = renderCells(row({ targetCodec: "av1", bitDepth: 10, hdr: "hdr10", sizePerHourGb: 2.4 }));
    expect(html).toContain("Encode to AV1");
    expect(html).not.toContain("Healthy");
    expect(html).toContain("2.40 GB/hr");
    expect(html).toContain("10-bit · HDR10");
    expect(html).toContain("2 audio · 0 subtitles");
    expect(html).toContain("More actions for Film");
  });

  it("keeps queue, force, stereo, and exemption actions available from the row", () => {
    const html = renderCells(row());
    expect(html).toContain("aria-label=\"Optimize\"");
    expect(html).toContain("aria-label=\"Library\"");
    expect(html).toContain("aria-label=\"Queue\"");
    expect(html).toContain("Force suggestion</button>");
    expect(html).toContain("aria-label=\"Force suggestion\"");
    expect(html).toContain("Add stereo</button>");
    expect(html).toContain("aria-label=\"Add stereo\"");
    expect(html).toContain("aria-label=\"Exempt\"");
    expect(html).toContain("Exempt from size cap</button>");
    expect(html).toContain("Replace this file in Radarr");
    expect(html).toContain("Remove this movie from Radarr");
    expect(html).not.toContain("aria-label=\"Open\"");
    const remove = [...html.matchAll(/<button\b[^>]*>/g)].map((match) => match[0])
      .find((tag) => tag.includes("Remove this movie from Radarr"));
    expect(remove).toContain("bg-error-50");
    expect(remove).toContain("border-error-300");
  });

  it("puts encode target in its own column before the actions", () => {
    const html = renderToStaticMarkup(createElement(
      MemoryRouter,
      null,
      createElement(
        "table",
        null,
        createElement("thead", null, createElement(
          "tr",
          null,
          createElement(LibraryMediaHeaders, { encodeTarget: true, encodeTargetTip: "Chooses HEVC or AV1." }),
        )),
        createElement("tbody", null, createElement(LibraryMediaRow, { item: row(), onDone: () => {} })),
      ),
    ));
    expect(html.indexOf("Encode target")).toBeGreaterThan(-1);
    expect(html.indexOf("Encode target")).toBeLessThan(html.indexOf(">Actions<"));
    expect(html).toContain("Default (HEVC)");
    expect(html.indexOf("Default (HEVC)")).toBeLessThan(html.indexOf("aria-label=\"Queue\""));
    expect(html).toContain("aria-label=\"Encode target\"");
    expect(html).toContain("Chooses HEVC or AV1.");
  });

  it("does not put an encode target control on episode rows", () => {
    const html = renderCells(row({ type: "episode", id: "ep-1" }));
    expect(html).not.toContain("aria-label=\"Encode target\"");
  });
});
