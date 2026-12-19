// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PREVIOUS_SOURCE_CHANGED, SOURCE_CHANGED } from "../../server/review-recovery.ts";
import { api, type ReviewRow } from "../api";
import { ReviewPage } from "./Review.tsx";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function reviewRow(partial: Partial<ReviewRow> = {}): ReviewRow {
  return {
    id: "rev-1",
    displayTitle: "Film",
    status: "pending",
    flagged: false,
    flagReason: null,
    source: { codec: "h264", sizeBytes: 10, sizePerHourGb: 1, durationSec: 120, tracks: "1 audio / 0 subtitles" },
    sidecar: { codec: "hevc", sizeBytes: 5, sizePerHourGb: 0.5, durationSec: 120, tracks: "1 audio / 0 subtitles" },
    error: null,
    ...partial,
  };
}

const requestReviewPreview = vi.fn(async () => ({
  id: "prv-1",
  reviewId: "rev-1",
  status: "queued" as const,
  waitReason: null,
  nodeId: null,
  nodeName: null,
  error: null,
  interval: { startMs: 12_000, durationMs: 15_000 },
  tracks: { originalAudioIndex: null, sidecarAudioIndex: null },
  clips: null,
  transform: null,
}));
const reviewPreviewStatus = vi.fn(async () => ({
  id: "prv-1",
  reviewId: "rev-1",
  status: "queued" as const,
  waitReason: null,
  nodeId: null,
  nodeName: null,
  error: null,
  interval: { startMs: 12_000, durationMs: 15_000 },
  tracks: { originalAudioIndex: null, sidecarAudioIndex: null },
  clips: null,
  transform: null,
}));

afterEach(() => {
  document.body.replaceChildren();
  requestReviewPreview.mockClear();
  reviewPreviewStatus.mockClear();
});

describe("Review page compare entry", () => {
  it("does not request a preview when Review or Compare clips opens", async () => {
    api.review = async () => ({ items: [reviewRow(), reviewRow({ id: "rev-2", status: "waiting" })], nextOffset: null, total: 2, pendingCount: 1 });
    api.requestReviewPreview = requestReviewPreview;
    api.reviewPreviewStatus = reviewPreviewStatus;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(ReviewPage));
    });
    expect(host.textContent).toContain("Compare clips");
    expect(host.textContent).toContain("Film");
    expect(requestReviewPreview).not.toHaveBeenCalled();
    expect(reviewPreviewStatus).not.toHaveBeenCalled();

    const compareButtons = [...host.querySelectorAll("button")].filter((button) => button.textContent === "Compare clips");
    expect(compareButtons).toHaveLength(2);
    await act(async () => {
      compareButtons[0]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(host.textContent).toContain("Pick a sample to generate matching clips");
    expect(host.textContent).toContain("10%");
    expect(requestReviewPreview).not.toHaveBeenCalled();
    expect(reviewPreviewStatus).not.toHaveBeenCalled();

    const tenPercent = [...host.querySelectorAll("button")].find((button) => button.textContent === "10%");
    await act(async () => {
      tenPercent?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(requestReviewPreview).toHaveBeenCalledTimes(1);
    expect(requestReviewPreview).toHaveBeenCalledWith("rev-1", expect.objectContaining({
      startMs: 12_000,
      durationMs: 15_000,
      preset: "custom",
    }));
    await act(async () => {
      root.unmount();
    });
  });

  it("offers Encode again only after the original file changed", async () => {
    const encodeAgain = vi.fn(async () => ({ ok: true as const, id: "job-new" }));
    api.review = async () => ({
      items: [
        reviewRow(),
        reviewRow({ id: "rev-changed", displayTitle: "Changed", error: SOURCE_CHANGED }),
        reviewRow({ id: "rev-previous", displayTitle: "Previous", error: PREVIOUS_SOURCE_CHANGED }),
        reviewRow({
          id: "rev-flagged",
          displayTitle: "Flagged",
          flagged: true,
          flagReason: "The sidecar missed the size target or is larger than the original.",
        }),
      ],
      nextOffset: null,
      total: 3,
      pendingCount: 3,
    });
    api.encodeAgain = encodeAgain;
    api.requestReviewPreview = requestReviewPreview;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(ReviewPage));
    });

    const buttons = () => [...host.querySelectorAll("button")];
    expect(buttons().filter((button) => button.textContent === "Encode again")).toHaveLength(2);
    expect(buttons().filter((button) => button.textContent === "Encode smaller")).toHaveLength(1);
    const cards = [...host.querySelectorAll("li")];
    const keepIn = (card: Element | undefined) => [...(card?.querySelectorAll("button") ?? [])].find((button) => button.textContent === "Keep");
    expect(keepIn(cards[0])?.disabled).toBe(false);
    expect(keepIn(cards[1])?.disabled).toBe(true);
    expect(keepIn(cards[2])?.disabled).toBe(true);
    expect(keepIn(cards[3])?.disabled).toBe(false);
    expect(cards[1]?.textContent).toContain("Encode again");
    expect(cards[2]?.textContent).toContain("Encode again");
    expect(cards[0]?.textContent).not.toContain("Encode again");
    expect(cards[3]?.textContent).not.toContain("Encode again");
    expect(cards[3]?.textContent).toContain("Encode smaller");

    const again = buttons().find((button) => button.textContent === "Encode again");
    await act(async () => {
      again?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(encodeAgain).toHaveBeenCalledTimes(1);
    expect(encodeAgain).toHaveBeenCalledWith("rev-changed");
    expect(host.textContent).toContain("Queued the same plan for the current file.");
    expect(requestReviewPreview).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });
});

async function renderReviews(items: ReviewRow[]) {
  api.review = async () => ({ items, nextOffset: null, total: items.length });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(ReviewPage))));
  function button(label: string, parent: Element = host) {
    const match = [...parent.querySelectorAll("button")].find((b) => b.textContent === label);
    if (!match) throw new Error(`Missing button ${label}`);
    return match;
  }
  return { host, root, button };
}

describe("Review decisions", () => {
  it("shows a copied video, a larger file and the measured tracks even when the track counts match", async () => {
    const gb = 1024 ** 3;
    const row = reviewRow();
    const { host, root, button } = await renderReviews([{
      ...row, href: "/movies/film", flagged: true, flagReason: "Over target",
      source: { ...row.source, container: "MP4", sizeBytes: 2 * gb, durationSec: 3600, bitDepth: 10,
        audio: [{ index: 1, language: "eng", codec: "ac3", channels: 6 }], subtitles: [] },
      sidecar: { ...row.sidecar, container: "MKV", codec: "h264", videoEncoded: false, sizeBytes: 3 * gb, durationSec: 3599,
        audio: [{ index: 1, language: "eng", codec: "aac", channels: 2, default: true }], subtitles: [] },
    }]);
    try {
      expect(host.textContent).toContain("Copied H.264");
      expect(host.textContent).toContain("MP4 → MKV");
      expect(host.textContent).toContain("1.00 GB larger · 50%");
      expect(host.textContent).toContain("Added stereo");
      expect(host.textContent).toContain("Over target");
      expect(host.querySelector("a")?.getAttribute("href")).toBe("/movies/film");
      await act(async () => button("File details").click());
      const details = host.querySelector("table")?.textContent;
      for (const fact of ["Original", "Finished copy", "1:00:00", "0:59:59", "1.00 GB/hr",
        "0.50 GB/hr", "10-bit", "− English · AC3 5.1", "+ English · AAC stereo (default)"]) {
        expect(details).toContain(fact);
      }
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps selection on failure and excludes changed originals and busy copies from Keep selected", async () => {
    const keep = vi.spyOn(api, "keepSelected").mockRejectedValueOnce(new Error("Keep unavailable."))
      .mockResolvedValue({ accepted: 1, skipped: 0, started: 0, waiting: 1 });
    const { host, root, button } = await renderReviews([
      reviewRow(), reviewRow({ id: "busy", status: "waiting" }), reviewRow({ id: "changed", error: SOURCE_CHANGED }),
    ]);
    try {
      await act(async () => host.querySelector<HTMLInputElement>("[aria-label='Select loaded reviews']")?.click());
      await act(async () => button("Keep selected (1)").click());
      expect(keep).toHaveBeenCalledWith(["rev-1"]);
      expect(host.textContent).toContain("Keep unavailable.");
      await act(async () => button("Keep selected (1)").click());
      expect(host.textContent).toContain("Waiting for playback on 1.");
      expect(button("Keep selected (0)").disabled).toBe(true);
    } finally {
      keep.mockRestore();
      await act(async () => root.unmount());
    }
  });

  it("shows a failed action on the file and blocks Keep in the clip dialog when the original changed", async () => {
    const discard = vi.spyOn(api, "discard").mockRejectedValue(new Error("Cannot delete this copy."));
    const { host, root, button } = await renderReviews([reviewRow({ error: SOURCE_CHANGED })]);
    try {
      await act(async () => button("Discard").click());
      expect(host.querySelector("li")?.textContent).toContain("Cannot delete this copy.");
      expect(button("Discard").disabled).toBe(false);
      await act(async () => button("Compare clips").click());
      const dialog = host.querySelector("[role=dialog]");
      if (!dialog) throw new Error("Missing clip dialog.");
      expect(button("Keep", dialog).disabled).toBe(true);
      expect(dialog.textContent).toContain(SOURCE_CHANGED);
    } finally {
      discard.mockRestore();
      await act(async () => root.unmount());
    }
  });

  it("asks before Keep all and includes flagged copies in the warning", async () => {
    const keep = vi.spyOn(api, "keepAll").mockResolvedValue({ accepted: 1, skipped: 0 });
    const { host, root, button } = await renderReviews([reviewRow({ flagged: true })]);
    try {
      await act(async () => button("Keep all").click());
      const dialog = host.querySelector("[role=dialog]");
      if (!dialog) throw new Error("Missing confirmation.");
      expect(dialog.textContent).toContain("flagged copies");
      expect(keep).not.toHaveBeenCalled();
      await act(async () => button("Keep all", dialog).click());
      expect(keep).toHaveBeenCalledTimes(1);
    } finally {
      keep.mockRestore();
      await act(async () => root.unmount());
    }
  });
});
