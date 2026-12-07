import { describe, expect, it } from "vitest";
import { autoLanguageIdEligible, identifyUnknownLanguages, languageIdAttemptKey, suggestionRewritesFile } from "./auto-language-id.ts";
import type { InspectionReport } from "./types.ts";

const english = `1
00:01:30,000 --> 00:01:40,000
The quick brown fox jumps over the lazy dog. Hello, how are you today? This is a longer sample of English dialogue from a movie scene.
`;

function report(over: Partial<InspectionReport> = {}): InspectionReport {
  return {
    sourceSig: "p|1",
    sourceMethod: "ffprobe",
    listingState: "complete",
    durationSec: 1200,
    isoPlaylist: null,
    sizeBytes: 1,
    sizePerHourGb: 1,
    videoCodec: "hevc",
    width: 1920,
    height: 1080,
    bitDepth: 8,
    hdr: "none",
    audio: [
      { index: 1, language: "und", channels: 6, codec: "ac3", title: "", untagged: true, commentary: false },
    ],
    subtitles: [
      { index: 3, language: "und", codec: "subrip", title: "", untagged: true, forced: false, sdh: false },
      { index: 4, language: "und", codec: "dvd_subtitle", title: "", untagged: true, forced: false, sdh: false },
    ],
    hasChapters: false,
    hasAttachments: false,
    ...over,
  };
}

function tools(over: {
  audio?: (start: number) => { language: string; probability: number } | null;
  subtitle?: (start: number) => string;
} = {}) {
  const audioStarts: number[] = [];
  const subtitleStarts: number[] = [];
  return {
    audioStarts,
    subtitleStarts,
    options: {
      whisperAvailable: true,
      pgsOcrAvailable: false,
      input: ["-i", "/tmp/film.mkv"],
      extractAudio: async (args: string[]) => {
        audioStarts.push(Number(args[args.indexOf("-ss") + 1]));
      },
      runLid: async () => {
        const start = audioStarts.at(-1) ?? 0;
        const found = over.audio ? over.audio(start) : (start === 90 ? null : { language: "en", probability: 0.96 });
        if (!found) return JSON.stringify({ language: "en", probability: 0.2 });
        return JSON.stringify(found);
      },
      extractSubtitle: async (args: string[]) => {
        const start = Number(args[args.indexOf("-ss") + 1]);
        subtitleStarts.push(start);
        return over.subtitle?.(start) ?? (start === 90 ? "1\n00:00:00,000 --> 00:00:01,000\nHi\n" : english);
      },
      extractSup: async () => undefined,
      ocrPgs: async () => "",
    },
  };
}

describe("automatic language identification", () => {
  it("samples later sections until the language is confident, then keeps and drops by that language", async () => {
    const harness = tools();
    const next = await identifyUnknownLanguages(report(), harness.options);
    expect(harness.audioStarts).toEqual([90, 690]);
    expect(harness.subtitleStarts).toEqual([90, 690]);
    expect(next.audio[0]).toMatchObject({ language: "eng", untagged: false, languagePending: true });
    expect(next.subtitles[0]).toMatchObject({ language: "eng", untagged: false, languagePending: true });
    expect(next.subtitles[1]).toMatchObject({ language: "und", untagged: true });
  });

  it("leaves a track untagged when every sample is weak", async () => {
    const harness = tools({
      audio: () => null,
      subtitle: () => "Hi",
    });
    const next = await identifyUnknownLanguages(report(), harness.options);
    expect(harness.audioStarts).toEqual([90, 690, 1155, 0]);
    expect(harness.subtitleStarts).toEqual([90, 690, 1020, 0]);
    expect(next.audio[0]?.language).toBe("und");
    expect(next.subtitles[0]?.language).toBe("und");
  });

  it("identifies a new file, and an older file only when Suggestions already wants to change it", () => {
    const row = report();
    const tools = { whisperAvailable: true, pgsOcrAvailable: false };
    expect(autoLanguageIdEligible({
      enabled: true,
      enabledSince: 2_000,
      fileChangedAt: 2_000,
      hasSuggestedWork: false,
      report: row,
      ...tools,
    })).toBe(true);
    expect(autoLanguageIdEligible({
      enabled: true,
      enabledSince: 2_000,
      fileChangedAt: 1_000,
      hasSuggestedWork: false,
      report: row,
      ...tools,
    })).toBe(false);
    expect(autoLanguageIdEligible({
      enabled: true,
      enabledSince: 2_000,
      fileChangedAt: 1_000,
      hasSuggestedWork: true,
      report: row,
      ...tools,
    })).toBe(true);
    expect(autoLanguageIdEligible({
      enabled: true,
      enabledSince: 2_000,
      fileChangedAt: 1_000,
      hasSuggestedWork: true,
      report: { ...row, autoLanguageIdKey: languageIdAttemptKey(tools) },
      ...tools,
    })).toBe(false);
    expect(autoLanguageIdEligible({
      enabled: false,
      enabledSince: 2_000,
      fileChangedAt: 3_000,
      hasSuggestedWork: true,
      report: row,
      ...tools,
    })).toBe(false);
    expect(suggestionRewritesFile(["transcode"])).toBe(true);
    expect(suggestionRewritesFile(["search_language"])).toBe(false);
    expect(suggestionRewritesFile(["search_release", "tracks"])).toBe(true);
  });
});
