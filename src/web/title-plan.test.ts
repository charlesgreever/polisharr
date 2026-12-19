import { describe, expect, it } from "vitest";
import {
  canIdentifyLanguage,
  canIdentifySubtitle,
  formatClipClock,
  isImageSubtitle,
  MISSING_WHISPER_LID,
  parseClipClock,
  titleOptimizeLocked,
  untaggedAudioNeedsLanguageIdHint,
} from "./title-plan";

describe("title plan gating", () => {
  it("locks unreadable and uninspected titles", () => {
    expect(titleOptimizeLocked({ mediaState: "unreadable", error: "Path is unreadable." })).toBe(true);
    expect(titleOptimizeLocked({ mediaState: "waiting", inspected: false })).toBe(true);
    expect(titleOptimizeLocked({ mediaState: "inspected", inspected: true, error: null })).toBe(false);
    expect(titleOptimizeLocked({
      mediaState: "unreadable",
      inspected: true,
      error: "ffprobe failed.",
      path: "/mnt/nas/Cars 3.iso",
    })).toBe(false);
  });

  it("offers language identification only for untagged audio when the listener is installed", () => {
    expect(canIdentifyLanguage({ language: "und", untagged: true, channels: 6 }, true, false)).toBe(true);
    expect(canIdentifyLanguage({ language: "any", untagged: false, channels: 2 }, true, false)).toBe(true);
    expect(canIdentifyLanguage({ language: "eng", untagged: false, channels: 6 }, true, false)).toBe(false);
    expect(canIdentifyLanguage({ language: "und", untagged: true, channels: 6 }, false, false)).toBe(false);
    expect(untaggedAudioNeedsLanguageIdHint({ language: "und", untagged: true, channels: 6 }, false, false)).toBe(true);
    expect(untaggedAudioNeedsLanguageIdHint({ language: "und", untagged: true, channels: 6 }, true, false)).toBe(false);
    expect(MISSING_WHISPER_LID).toContain("WHISPER_LID");
    expect(formatClipClock(90)).toBe("1:30");
    expect(parseClipClock("10:00")).toBe(600);
    expect(parseClipClock("90")).toBe(90);
    expect(canIdentifySubtitle({ language: "und", untagged: true, codec: "subrip" }, false)).toBe(true);
    expect(canIdentifySubtitle({ language: "any", untagged: false, codec: "subrip" }, false)).toBe(true);
    expect(canIdentifySubtitle({ language: "und", untagged: true, codec: "hdmv_pgs_subtitle" }, false)).toBe(false);
    expect(canIdentifySubtitle({ language: "und", untagged: true, codec: "hdmv_pgs_subtitle" }, false, true)).toBe(true);
    expect(canIdentifySubtitle({ language: "eng", untagged: false, codec: "subrip" }, false)).toBe(false);
    expect(isImageSubtitle("hdmv_pgs_subtitle")).toBe(true);
  });
});
