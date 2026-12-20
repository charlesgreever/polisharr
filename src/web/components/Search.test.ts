// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type SearchHit } from "../api";
import { LibrarySearch } from "./Search";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let input: HTMLInputElement;

function Destination() {
  const { pathname, search } = useLocation();
  return createElement("output", {}, pathname + search);
}

beforeEach(async () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(MemoryRouter, {}, createElement(LibrarySearch), createElement(Destination)));
  });
  input = host.querySelector("input")!;
  act(() => input.focus());
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function type(value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function key(key: string) {
  act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
}

async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
}

const movie: SearchHit = { itemId: "a", type: "movie", displayTitle: "Arrival", instanceName: "Movies", href: "/movies/a" };
const episode: SearchHit = { itemId: "b", type: "episode", displayTitle: "The Arrival S01E02", instanceName: "TV", href: "/series/episodes/b" };

describe("library search", () => {
  it("focuses library search with a shortcut without stealing keys from editors or dialogs", () => {
    const editor = document.createElement("textarea");
    document.body.append(editor);
    act(() => editor.focus());
    act(() => { editor.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true })); });
    expect(document.activeElement).toBe(editor);
    act(() => editor.blur());
    const shortcut = () => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })); });
    editor.setAttribute("aria-modal", "true");
    shortcut();
    expect(document.activeElement).not.toBe(input);
    editor.remove();
    shortcut();
    expect(document.activeElement).toBe(input);
    act(() => input.blur());
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "/" })); });
    expect(document.activeElement).toBe(input);
  });

  it("waits for composition to finish and shows details that distinguish two copies", async () => {
    const search = vi.spyOn(api, "search").mockResolvedValue({ items: [{
      ...movie, quality: "2160p", sizeBytes: 8 * 1024 ** 3, codec: "hevc",
    }] });
    act(() => { input.dispatchEvent(new Event("compositionstart", { bubbles: true })); });
    type("arr");
    await settle();
    expect(search).not.toHaveBeenCalled();
    act(() => { input.dispatchEvent(new Event("compositionend", { bubbles: true })); });
    await settle();
    expect(document.querySelector('[role="option"]')?.textContent).toContain("Movies · 2160p · HEVC · 8.00 GB");
  });

  it("shows each keystroke, runs one lookup, and opens the selected episode", async () => {
    const search = vi.spyOn(api, "search").mockResolvedValue({ items: [movie, episode] });
    type("a");
    type("ar");
    type("arr");
    expect(input.value).toBe("arr");
    expect(search).not.toHaveBeenCalled();
    await settle();
    expect(search).toHaveBeenCalledTimes(1);
    type("arr ");
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(2);
    key("ArrowDown");
    key("ArrowDown");
    expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent).toContain("S01E02");
    key("Enter");
    expect(document.querySelector("output")?.textContent).toBe(episode.href);
    expect(document.querySelector("input")?.value).toBe("");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it("cancels obsolete requests and ignores a late response even if the server finishes it", async () => {
    let finish!: (result: { items: SearchHit[] }) => void;
    const search = vi.spyOn(api, "search")
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ items: [episode] });
    type("a");
    await settle();
    type("arrival s01");
    expect(search.mock.calls[0][1]?.aborted).toBe(true);
    await settle();
    await act(async () => finish({ items: [movie] }));
    expect(document.querySelector('[role="option"]')?.textContent).toContain("S01E02");
    key("Escape");
    expect(input.value).toBe("");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it("distinguishes an error from an empty search and closes the list on blur", async () => {
    const search = vi.spyOn(api, "search").mockRejectedValueOnce(new Error("Offline")).mockResolvedValue({ items: [] });
    type("ar");
    await settle();
    expect(document.querySelector('[role="status"]')?.textContent).toContain("Search failed");
    type("unknown");
    await settle();
    expect(document.querySelector('[role="status"]')?.textContent).toContain("No movies or episodes");
    act(() => input.blur());
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(search.mock.calls[1][1]?.aborted).toBe(true);
  });
});
