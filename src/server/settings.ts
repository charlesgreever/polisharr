import {
  DEFAULT_SETTINGS,
  readImportWriteMode,
  type Settings,
  type SizeCaps,
  type SuggestionDefaults,
  type VideoTarget,
} from "./types.ts";
import { languageCode } from "../languages.ts";

type SettingsResult = { ok: true; settings: Settings } | { ok: false; error: string };

const BOOLEAN_FIELDS = [
  "languageConfirmed",
  "conservativeMode",
  "offPeakEnabled",
  "localAuthBypass",
  "profileAutoAssign",
] as const;

export function parseStoredSettings(value: unknown): Settings {
  const raw = record(value);
  const valid: Record<string, unknown> = {};
  for (const field of BOOLEAN_FIELDS) if (typeof raw[field] === "boolean") valid[field] = raw[field];
  for (const field of ["preferredLanguage", "reviewPath", "offPeakStart", "offPeakEnd", "defaultEncodeNodeId"] as const) {
    if (typeof raw[field] === "string") valid[field] = raw[field];
  }
  const primary = languageCode(raw.preferredLanguage) ?? String(valid.preferredLanguage ?? DEFAULT_SETTINGS.preferredLanguage);
  valid.preferredLanguage = primary;
  valid.additionalLanguages = additionalLanguages(raw.additionalLanguages, primary) ?? [];
  const legacyTarget = storedVideoTarget(raw.videoTarget);
  const movieVideoTarget = storedVideoTarget(raw.movieVideoTarget) ?? legacyTarget;
  const tvVideoTarget = storedVideoTarget(raw.tvVideoTarget) ?? legacyTarget;
  if (movieVideoTarget) valid.movieVideoTarget = movieVideoTarget;
  if (tvVideoTarget) valid.tvVideoTarget = tvVideoTarget;
  if (raw.writeMode === "sidecar" || raw.writeMode === "direct") valid.writeMode = raw.writeMode;
  const importWriteMode = readImportWriteMode(raw.queueNewImportWriteMode);
  if (importWriteMode) valid.queueNewImportWriteMode = importWriteMode;
  if (integerInRange(raw.concurrency, 1, 16)) valid.concurrency = raw.concurrency;
  if (integerInRange(raw.inspectConcurrency, 1, 16)) valid.inspectConcurrency = raw.inspectConcurrency;
  if (typeof raw.queueNewImportsSince === "number" && Number.isFinite(raw.queueNewImportsSince) && raw.queueNewImportsSince >= 0) {
    valid.queueNewImportsSince = raw.queueNewImportsSince;
  }
  if (typeof raw.identifyUnknownLanguagesSince === "number" && Number.isFinite(raw.identifyUnknownLanguagesSince) && raw.identifyUnknownLanguagesSince >= 0) {
    valid.identifyUnknownLanguagesSince = raw.identifyUnknownLanguagesSince;
  }
  const sizeCaps = validSizeCaps(raw.sizeCaps, DEFAULT_SETTINGS.sizeCaps, false);
  const suggestionDefaults = validSuggestionDefaults(raw.suggestionDefaults, DEFAULT_SETTINGS.suggestionDefaults, false);
  return {
    ...DEFAULT_SETTINGS,
    ...valid,
    sizeCaps,
    suggestionDefaults,
  };
}

function additionalLanguages(input: unknown, primary: string): string[] | undefined {
  if (!Array.isArray(input)) return;
  const result = new Set<string>();
  for (const entry of input) {
    const code = languageCode(entry);
    if (!code) return;
    if (code !== primary) result.add(code);
  }
  return [...result];
}

export function updateSettings(current: Settings, value: unknown): SettingsResult {
  const raw = record(value);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "Settings must be a JSON object." };
  }
  for (const field of BOOLEAN_FIELDS) {
    if (field in raw && typeof raw[field] !== "boolean") return invalid(field);
  }
  const primary = "preferredLanguage" in raw ? languageCode(raw.preferredLanguage) : current.preferredLanguage;
  if (!primary) return { ok: false, error: "Choose a preferred language from the list." };
  const other = additionalLanguages("additionalLanguages" in raw ? raw.additionalLanguages : current.additionalLanguages ?? [], primary);
  if (!other) return { ok: false, error: "Choose additional languages from the list." };
  if ("reviewPath" in raw && typeof raw.reviewPath !== "string") return invalid("reviewPath");
  for (const field of ["movieVideoTarget", "tvVideoTarget", "videoTarget"] as const) {
    if (field in raw && !storedVideoTarget(raw[field])) return invalid(field);
  }
  if ("writeMode" in raw && raw.writeMode !== "sidecar" && raw.writeMode !== "direct") return invalid("writeMode");
  if ("queueNewImportWriteMode" in raw && readImportWriteMode(raw.queueNewImportWriteMode) === null) {
    return invalid("queueNewImportWriteMode");
  }
  if ("defaultEncodeNodeId" in raw && typeof raw.defaultEncodeNodeId !== "string") return invalid("defaultEncodeNodeId");
  if ("concurrency" in raw && !integerInRange(raw.concurrency, 1, 16)) return invalid("concurrency");
  if ("inspectConcurrency" in raw && !integerInRange(raw.inspectConcurrency, 1, 16)) return invalid("inspectConcurrency");
  for (const field of ["offPeakStart", "offPeakEnd"] as const) {
    if (field in raw && (typeof raw[field] !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(raw[field]))) return invalid(field);
  }
  const sizeCaps = validSizeCaps(raw.sizeCaps, current.sizeCaps, true);
  if (!sizeCaps) return invalid("sizeCaps");
  const suggestionDefaults = validSuggestionDefaults(raw.suggestionDefaults, current.suggestionDefaults, true);
  if (!suggestionDefaults) return invalid("suggestionDefaults");
  const legacyTarget = storedVideoTarget(raw.videoTarget);
  const splitSent = "movieVideoTarget" in raw || "tvVideoTarget" in raw;

  return {
    ok: true,
    settings: {
      preferredLanguage: primary,
      additionalLanguages: other,
      languageConfirmed: booleanValue(raw.languageConfirmed, current.languageConfirmed),
      reviewPath: stringValue(raw.reviewPath, current.reviewPath),
      sizeCaps,
      suggestionDefaults,
      movieVideoTarget: chosenHouseTarget(raw, "movieVideoTarget", current.movieVideoTarget, legacyTarget, splitSent),
      tvVideoTarget: chosenHouseTarget(raw, "tvVideoTarget", current.tvVideoTarget, legacyTarget, splitSent),
      concurrency: integerValue(raw.concurrency, current.concurrency),
      conservativeMode: booleanValue(raw.conservativeMode, current.conservativeMode),
      offPeakEnabled: booleanValue(raw.offPeakEnabled, current.offPeakEnabled),
      offPeakStart: stringValue(raw.offPeakStart, current.offPeakStart),
      offPeakEnd: stringValue(raw.offPeakEnd, current.offPeakEnd),
      localAuthBypass: booleanValue(raw.localAuthBypass, current.localAuthBypass),
      inspectConcurrency: integerValue(raw.inspectConcurrency, current.inspectConcurrency),
      writeMode: raw.writeMode === "direct" || raw.writeMode === "sidecar" ? raw.writeMode : current.writeMode,
      queueNewImportWriteMode: readImportWriteMode(raw.queueNewImportWriteMode) ?? current.queueNewImportWriteMode,
      profileAutoAssign: booleanValue(raw.profileAutoAssign, current.profileAutoAssign),
      queueNewImportsSince: !current.suggestionDefaults.queueNewImports && suggestionDefaults.queueNewImports
        ? Date.now()
        : current.queueNewImportsSince,
      identifyUnknownLanguagesSince: !current.suggestionDefaults.identifyUnknownLanguages && suggestionDefaults.identifyUnknownLanguages
        ? Date.now()
        : current.identifyUnknownLanguagesSince,
      defaultEncodeNodeId: stringValue(raw.defaultEncodeNodeId, current.defaultEncodeNodeId),
    },
  };
}

function validSizeCaps(value: unknown, fallback: SizeCaps, strict: true): SizeCaps | null;
function validSizeCaps(value: unknown, fallback: SizeCaps, strict: false): SizeCaps;
function validSizeCaps(value: unknown, fallback: SizeCaps, strict: boolean): SizeCaps | null {
  if (value === undefined) return { ...fallback };
  const raw = record(value);
  if (value === null || typeof value !== "object" || Array.isArray(value)) return strict ? null : { ...fallback };
  const result = { ...fallback };
  for (const key of Object.keys(fallback) as Array<keyof SizeCaps>) {
    if (!(key in raw)) continue;
    if (typeof raw[key] !== "number" || !Number.isFinite(raw[key]) || raw[key] <= 0) {
      if (strict) return null;
      continue;
    }
    result[key] = raw[key];
  }
  return result;
}

function validSuggestionDefaults(value: unknown, fallback: SuggestionDefaults, strict: true): SuggestionDefaults | null;
function validSuggestionDefaults(value: unknown, fallback: SuggestionDefaults, strict: false): SuggestionDefaults;
function validSuggestionDefaults(value: unknown, fallback: SuggestionDefaults, strict: boolean): SuggestionDefaults | null {
  if (value === undefined) return { ...fallback };
  const raw = record(value);
  if (value === null || typeof value !== "object" || Array.isArray(value)) return strict ? null : { ...fallback };
  const result = { ...fallback };
  for (const key of Object.keys(fallback) as Array<keyof SuggestionDefaults>) {
    if (!(key in raw)) continue;
    if (typeof raw[key] !== "boolean") {
      if (strict) return null;
      continue;
    }
    result[key] = raw[key];
  }
  return result;
}

function storedVideoTarget(value: unknown): VideoTarget | undefined {
  return value === "hevc" || value === "av1" ? value : undefined;
}

function chosenHouseTarget(
  raw: Record<string, unknown>,
  field: "movieVideoTarget" | "tvVideoTarget",
  current: VideoTarget,
  legacy: VideoTarget | undefined,
  splitSent: boolean,
): VideoTarget {
  const explicit = storedVideoTarget(raw[field]);
  if (explicit) return explicit;
  if (splitSent) return current;
  return legacy ?? current;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function integerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function integerValue(value: unknown, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}

function invalid(field: string): SettingsResult {
  return { ok: false, error: `The ${field} setting is invalid.` };
}
