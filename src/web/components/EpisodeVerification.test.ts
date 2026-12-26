import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { VerificationResults } from "./EpisodeVerification";

it("shows the assigned and likely episodes, duplicate source, evidence and missing checks", () => {
  const html = renderToStaticMarkup(createElement(VerificationResults, { items: [{
    id: "e2", status: "mismatch", label: "S02E15 · Train Race", likely: "S02E14 · Bubble Duckies",
    confidence: "high", evidence: { ocr: "S02E14 · Bubble Duckies", speech: "S02E14 · Bubble Duckies" },
    unavailable: ["subtitles"], duplicates: ["S02E14 · Bubble Duckies"],
  }] }));
  for (const text of ["Train Race", "Bubble Duckies", "Matching audio", "Title card", "Speech", "Subtitles", "High confidence"]) {
    expect(html).toContain(text);
  }
});
