import { readCached, samePayload } from "./cache";
import { useCallback, useEffect, useState } from "react";
import { api, type SettingsPayload } from "./api";
import type { SettingsSection } from "./components/SettingsNavigation";

const fields = {
  language: ["preferredLanguage", "additionalLanguages", "languageConfirmed", "reviewPath"],
  caps: ["sizeCaps", "profileAutoAssign"],
  suggestions: ["suggestionDefaults", "queueNewImportWriteMode"],
  encode: ["movieVideoTarget", "tvVideoTarget", "concurrency", "conservativeMode", "offPeakEnabled", "offPeakStart", "offPeakEnd"],
} as const satisfies Partial<Record<SettingsSection, readonly (keyof SettingsPayload)[]>>;
type Form = keyof typeof fields;
type Draft = Partial<SettingsPayload>;
export type Note = { tone: "ok" | "bad"; text: string };

function without(current: Draft, keys: readonly (keyof SettingsPayload)[]) {
  const next = { ...current };
  for (const key of keys) delete next[key];
  return next;
}

export function useSettingsForm(onChange: () => void) {
  const [saved, setSaved] = useState(() => readCached<SettingsPayload>("/api/settings"));
  const [draft, setDraft] = useState<Draft>({});
  const [error, setError] = useState("");
  const [saving, setSaving] = useState("");
  const [notes, setNotes] = useState<Record<string, Note>>({});
  const data = saved && { ...saved, ...draft };

  const reload = useCallback(async () => {
    setError("");
    try {
      const next = await api.settings();
      setSaved((previous) => (samePayload(previous, next) ? previous : next));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load settings.");
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  function setNote(id: string, tone: Note["tone"], text: string) {
    setNotes((current) => ({ ...current, [id]: { tone, text } }));
  }
  function dirty(section: SettingsSection) {
    if (!(section in fields)) return false;
    return fields[section as Form].some((key) => key in draft && JSON.stringify(draft[key]) !== JSON.stringify(saved?.[key]));
  }
  function edit(section: Form, patch: Draft) {
    setDraft((current) => ({ ...current, ...patch }));
    setNote(section, "ok", "");
  }
  function discard(section: Form) {
    setDraft((current) => without(current, fields[section]));
    setNote(section, "ok", "");
  }
  async function persist(id: string, patch: Draft, message: string, section?: Form) {
    if (saving) return;
    setSaving(id);
    setNote(id, "ok", "");
    try {
      await api.saveSettings(patch);
      setSaved((previous) => previous && { ...previous, ...patch });
      if (section) {
        // Keep any edits made while the save was in flight, including drafts on other pages.
        setDraft((current) =>
          without(
            current,
            fields[section].filter((key) => current[key] === patch[key]),
          ),
        );
      }
      setNote(id, "ok", message);
      onChange();
      if (section === "language" || section === "caps") await reload();
    } catch (cause) {
      setNote(id, "bad", cause instanceof Error ? cause.message : "Could not save the changes.");
    } finally {
      setSaving("");
    }
  }
  function form(section: Form) {
    return {
      busy: Boolean(saving),
      onReset: dirty(section) ? () => discard(section) : undefined,
      onSave() {
        if (!data) return;
        const patch = Object.fromEntries(fields[section].map((key) => [key, data[key]]));
        void persist(section, patch, "Settings saved.", section);
      },
    };
  }
  return { data, saved, setSaved, error, reload, notes, setNote, edit, dirty, saving, persist, form };
}

export type SettingsModel = ReturnType<typeof useSettingsForm> & { data: SettingsPayload };
