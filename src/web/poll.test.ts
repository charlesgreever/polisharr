// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { pollWhileVisible } from "./poll";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("status polling", () => {
  it("waits for a slow request and stops a pending read when the page closes", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const read = vi.fn((_signal: AbortSignal) => new Promise<void>((resolve) => { finish = resolve; }));
    const stop = pollWhileVisible(100, read);
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
    expect(read.mock.calls[1][0].aborted).toBe(true);
    finish();
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("pauses when hidden and refreshes once on return", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const read = vi.fn(async () => undefined);
    const stop = pollWhileVisible(100, read);
    try {
      await vi.advanceTimersByTimeAsync(50);
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(800);
      expect(read).toHaveBeenCalledTimes(1);
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      expect(read).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      stop();
    }
  });
});
