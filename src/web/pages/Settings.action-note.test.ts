// @vitest-environment happy-dom
import { MemoryRouter } from "react-router-dom";
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { api, type AlertSettings, type SettingsPayload } from "../api";
import { SettingsPage } from "./Settings";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const firstRun = {
  hasAdmin: true,
  languageConfirmed: true,
  hasReviewPath: true,
  hasArr: true,
  complete: true,
};

const alerts: AlertSettings = {
  reviewReady: true,
  stillWaiting: true,
  jobFailed: true,
  directWrite: true,
  replaceWaiting: true,
  quietEnabled: false,
  quietStart: "23:00",
  quietEnd: "07:00",
  reminderTime: "08:00",
  reviewUrl: "",
  digestMinutes: 15,
  smtpHost: "",
  smtpPort: 587,
  smtpSecurity: "starttls",
  smtpUsername: "",
  smtpFrom: "",
  smtpTo: "",
  hasWebhookUrl: false,
  hasWebhookToken: false,
  hasSmtpPassword: false,
  hasDiscordWebhook: false,
  lastError: null,
};

function settings(name = "Greever Radarr"): SettingsPayload {
  return {
    preferredLanguage: "eng",
    languageConfirmed: true,
    reviewPath: "/mnt/nas/review-path",
    sizeCaps: {},
    suggestionDefaults: {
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
    },
    movieVideoTarget: "hevc",
    tvVideoTarget: "hevc",
    concurrency: 1,
    conservativeMode: false,
    offPeakEnabled: false,
    offPeakStart: "01:00",
    offPeakEnd: "08:00",
    localAuthBypass: true,
    writeMode: "sidecar",
    queueNewImportWriteMode: "sidecar",
    profileAutoAssign: false,
    instances: [{
      id: "radarr-1",
      kind: "radarr",
      name,
      url: "http://radarr.test",
      enabled: true,
      hasApiKey: true,
    }],
    firstRun,
    alerts,
  };
}

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

async function renderSettings(section = "connections") {
  api.playbackSettings = async () => {
    throw new Error("playback unused");
  };
  api.hardware = async () => ({ backend: "none", cuda: false, vaapi: false, av1: false, reason: null });
  api.exclusions = async () => ({ exclusions: [] });
  api.nodes = async () => ({ nodes: [], defaultEncodeNodeId: "", thisNodeId: "local" });
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(MemoryRouter, { initialEntries: [`/settings#${section}`] },
        createElement(SettingsPage, { firstRun, onChange: () => undefined })));
  });
  return host;
}

function connectionRow(host: HTMLElement, name: string) {
  const row = [...host.querySelectorAll("li")].find((item) => item.textContent?.includes(name));
  if (!row) throw new Error(`Missing connection row for ${name}`);
  return row;
}

describe("settings action notes", () => {
  it("shows a successful connection test on that connection", async () => {
    api.settings = async () => settings();
    api.testInstance = async () => ({ ok: true });
    const host = await renderSettings();
    const row = connectionRow(host, "Greever Radarr");
    const test = [...row.querySelectorAll("button")].find((button) => button.textContent === "Test");
    if (!test) throw new Error("Missing Test button");
    await act(async () => {
      test.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(row.textContent).toContain("Greever Radarr is reachable.");
    expect(row.querySelector(".form-error")).toBeNull();
    expect(row.querySelector(".ok")?.textContent).toContain("Greever Radarr is reachable.");
    expect(host.textContent?.replace(row.textContent ?? "", "")).not.toContain("Greever Radarr is reachable.");
  });

  it("shows a failed connection test as an error on that connection", async () => {
    api.settings = async () => settings("Living Room Sonarr");
    api.testInstance = async () => ({ ok: false, message: "Sonarr refused the key." });
    const host = await renderSettings();
    const row = connectionRow(host, "Living Room Sonarr");
    const test = [...row.querySelectorAll("button")].find((button) => button.textContent === "Test");
    if (!test) throw new Error("Missing Test button");
    await act(async () => {
      test.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const error = row.querySelector(".form-error");
    expect(error?.textContent).toContain("Sonarr refused the key.");
    expect(error?.className).not.toContain("ok");
    expect(row.querySelector(".ok")).toBeNull();
    expect(host.textContent?.replace(row.textContent ?? "", "")).not.toContain("Sonarr refused the key.");
  });
});

it("shows a profile sync failure beside the Sync quality profiles button", async () => {
  api.settings = async () => settings();
  api.syncProfiles = async () => ({
    results: [{ instanceId: "radarr-1", created: [], updated: [], failed: ["Could not list quality profiles."] }],
  });
  const host = await renderSettings("caps");
  const sync = [...host.querySelectorAll("button")].find((button) => button.textContent === "Sync quality profiles");
  if (!sync) throw new Error("Missing Sync quality profiles button");
  await act(async () => sync.click());
  expect(host.querySelector(".ok")?.textContent).toBeUndefined();
  expect(host.querySelector(".form-error")?.textContent ?? "").toMatch(/Greever Radarr.*could not/i);
});

it("keeps a failed immediate change out of the saved settings and preserves the edited folder", async () => {
  api.settings = async () => settings();
  const requests: Record<string, unknown>[] = [];
  api.saveSettings = async (patch) => {
    requests.push(patch);
    throw new Error("Could not write settings.");
  };
  const host = await renderSettings("language");
  const path = host.querySelector<HTMLInputElement>('input[aria-label="Review folder"]')!;
  const mode = host.querySelector<HTMLSelectElement>('select[aria-label="Write finished files"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(path, "/review/draft");
    path.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    mode.value = "direct";
    mode.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(requests).toEqual([{ writeMode: "direct" }]);
  expect(mode.value).toBe("sidecar");
  expect(path.value).toBe("/review/draft");
  expect(host.querySelector(".form-error")?.textContent).toContain("Could not write settings.");
});

it("keeps a second language across section changes and saves commentary cleanup separately", async () => {
  const patches: Record<string, unknown>[] = [];
  api.settings = async () => settings();
  api.saveSettings = async (patch) => { patches.push(patch); };
  const host = await renderSettings("language");
  expect(host.querySelector('[data-setting="rules"]')).toBeNull();
  const select = async (label: string, value: string) => {
    const control = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    await act(async () => {
      control.value = value;
      control.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const save = async (label: string) => {
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === label)!.click());
  };
  await select("Add language", "spa");
  await select("Settings section", "suggestions");
  const toggle = host.querySelector<HTMLInputElement>('input[aria-label="Remove commentary tracks"]')!;
  expect(toggle.checked).toBe(false);
  await act(async () => toggle.click());
  await save("Save suggestion defaults");
  await select("Settings section", "language");
  await save("Save settings");
  expect(patches[0]).toMatchObject({ suggestionDefaults: { removeCommentary: true } });
  expect(patches[0]).not.toHaveProperty("additionalLanguages");
  expect(patches[1]).toMatchObject({ preferredLanguage: "eng", additionalLanguages: ["spa"] });
});
