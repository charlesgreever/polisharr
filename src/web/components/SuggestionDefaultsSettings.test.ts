import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SuggestionDefaultsSettings } from "./SuggestionDefaultsSettings";

const defaults = {
  removeNonPreferredSubtitles: true,
  removeNonPreferredAudio: true,
  removeCommentary: false,
  addStereo: true,
  transcodeToSizeCap: true,
  transcodeBelowHevc: false,
  convertMp4ToMkv: false,
  convertIsoToMkv: false,
  searchPreferredLanguage: false,
  queueNewImports: false,
  identifyUnknownLanguages: false,
};

function markup(
  queueNewImports: boolean,
  writeMode: "sidecar" | "follow" | "direct",
  movieVideoTarget?: "hevc" | "av1",
  tvVideoTarget?: "hevc" | "av1",
): string {
  return renderToStaticMarkup(createElement(SuggestionDefaultsSettings, {
    value: { ...defaults, queueNewImports },
    writeMode,
    movieVideoTarget,
    tvVideoTarget,
    onChange: () => undefined,
    onWriteModeChange: () => undefined,
    onSave: () => undefined,
  }));
}

function importSelect(html: string): string {
  return html.match(/<select[\s\S]*?<\/select>/)?.[0] ?? "";
}

describe("suggestion defaults settings", () => {
  it("shows the opt-in MP4 conversion beside the automatic operations", () => {
    const html = markup(false, "sidecar");

    expect(html).toContain("Automatic Imports");
    expect(html).toContain("Transcode video below the encode target (Movies HEVC, TV HEVC)");
    expect(html).toContain("Convert MP4 to MKV");
    expect(html).toContain("Convert ISO to MKV");
    expect(html).toContain("Check untagged audio and subtitles on new imports");
    expect(html).toContain("confidence reaches 75%");
    expect(html).toContain("files that already need changes");
    expect(html).toContain("keeps its current tags until a new copy arrives");
    expect(html).toContain("Queue new imports automatically");
    expect(html).toContain("It does not queue that file again");
    expect(html).toContain("A later upgrade from Radarr or Sonarr can still queue that file");
    expect(html).toContain("queues a new or upgraded import as soon as inspection finishes");
    expect(html).toContain("content hash so a post-import timestamp update does not cancel the job");
    expect(html).toContain("This leaves your existing library out of the queue");
    expect(html).toContain("Save suggestion defaults");
  });

  it("keeps the saved import finish choice while automatic queue is off", () => {
    const select = importSelect(markup(false, "direct"));
    expect(select).toContain("disabled");
    expect(select.indexOf("Sidecar for Review")).toBeLessThan(select.indexOf("Use Write finished files"));
    expect(select.indexOf("Use Write finished files")).toBeLessThan(select.indexOf(">Direct write<"));
    expect(select).toContain('value="direct" selected=""');
    expect(markup(false, "direct")).toContain("Jobs already in Queue keep the choice they were queued with");
  });

  it("enables the import finish choice while Queue new Arr imports is on", () => {
    const html = markup(true, "follow");
    const select = importSelect(html);
    expect(select).not.toContain("disabled");
    expect(select).toContain('value="follow" selected=""');
    expect(markup(true, "sidecar")).toContain("You get a separate copy in Review");
    expect(html).toContain("Polisharr checks Write finished files when each import starts");
    expect(markup(true, "direct")).toContain("Direct write replaces the library file after the integrity check");
  });

  it("names the below-target checkbox after the Movies and TV targets", () => {
    const html = markup(false, "sidecar", "hevc", "av1");

    expect(html).toContain("Transcode video below the encode target (Movies HEVC, TV AV1)");
    expect(html).toContain("Episodes use the TV target");
  });
});
