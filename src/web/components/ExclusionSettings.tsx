import { useEffect, useState } from "react";
import { api, type Exclusion } from "../api";
import { readCached, samePayload } from "../cache";
import { FIELD_CONTROL } from "../settings-copy";
import type { SettingsModel } from "../use-settings-form";
import { ActionSlot, Field } from "./SettingRow";

export function ExclusionSettings({ model }: { model: SettingsModel }) {
  const { notes, setNote } = model;
  const [ruleError, setRuleError] = useState("");
  const [exclusions, setExclusions] = useState<Exclusion[]>(
    () => readCached<{ exclusions: Exclusion[] }>("/api/exclusions")?.exclusions ?? [],
  );
  const [exclusion, setExclusion] = useState<{ kind: Exclusion["kind"]; value: string }>({ kind: "path", value: "" });
  useEffect(() => {
    void api
      .exclusions()
      .then((result) => setExclusions((previous) => (samePayload(previous, result.exclusions) ? previous : result.exclusions)))
      .catch((cause: Error) => setRuleError(cause.message));
  }, []);
  return (
    <div className="prefs-block" data-setting="rules">
      <h3>Hide Files from Suggestions</h3>
      <p>Matching files stay in the library. Jobs already in Queue keep running.</p>
      {ruleError && (
        <p className="form-error" role="alert">
          {ruleError}
        </p>
      )}
      <div className="exclusion-fields">
        <Field label="Kind">
          <select
            className={FIELD_CONTROL}
            value={exclusion.kind}
            onChange={(event) => {
              const kind = event.target.value;
              if (kind === "path" || kind === "profile" || kind === "tag" || kind === "title") {
                setExclusion({ ...exclusion, kind });
              }
            }}
          >
            <option value="path">Path starts with</option>
            <option value="profile">Quality profile</option>
            <option value="tag">Tag ID</option>
            <option value="title">Title</option>
          </select>
        </Field>
        <Field label="Value">
          <input
            className={FIELD_CONTROL}
            value={exclusion.value}
            onChange={(event) => setExclusion({ ...exclusion, value: event.target.value })}
            placeholder="Value to exclude"
          />
        </Field>
        <button
          className="btn h-10"
          type="button"
          disabled={!exclusion.value.trim()}
          onClick={() =>
            void api
              .addExclusion(exclusion.kind, exclusion.value)
              .then((result) => {
                setRuleError("");
                setExclusions(result.exclusions);
                setExclusion({ ...exclusion, value: "" });
                setNote("exclusions", "ok", "Exclusion added.");
              })
              .catch((error: Error) => setNote("exclusions", "bad", error.message))
          }
        >
          Add exclusion
        </button>
      </div>
      <ActionSlot notes={notes} id="exclusions" />
      <ul className="space-y-2 text-sm">
        {exclusions.map((rule) => (
          <li key={rule.id} className="flex items-center justify-between gap-2">
            <span>
              {rule.kind}: {rule.value}
            </span>
            <button
              className="btn-secondary danger"
              type="button"
              onClick={() =>
                void api
                  .deleteExclusion(rule.id)
                  .then((result) => {
                    setExclusions(result.exclusions);
                    setNote("exclusions", "ok", "Exclusion removed.");
                  })
                  .catch((cause: Error) => setNote("exclusions", "bad", cause.message))
              }
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
