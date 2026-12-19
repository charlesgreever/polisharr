import { useState } from "react";
import { api } from "../api";
import type { SettingsModel } from "../use-settings-form";
import { FIELD_CONTROL } from "../settings-copy";
import { ActionSlot, Field } from "./SettingRow";
import { RefreshLibrary } from "./RefreshLibrary";
import { Pill } from "./ui";

export function ConnectionSettings({ model, load, onChange }: { model: SettingsModel; load: () => void; onChange: () => void }) {
  const { data, notes, setNote } = model;
  const [busy, setBusy] = useState(false);
  const [inst, setInst] = useState<{ kind: "radarr" | "sonarr" | "plex" | "jellyfin"; name: string; url: string; apiKey: string }>({
    kind: "radarr",
    name: "",
    url: "",
    apiKey: "",
  });

  async function addConnection() {
    setBusy(true);
    setNote("connections-save", "ok", "");
    try {
      await api.saveInstance(inst);
      setInst({ ...inst, name: "", url: "", apiKey: "" });
      load();
      onChange();
      setNote("connections-save", "ok", `${inst.name} saved.`);
      if (inst.kind === "radarr" || inst.kind === "sonarr") {
        const { errors } = await api.refresh();
        setNote(
          "connections-save",
          errors.length ? "bad" : "ok",
          errors.length ? `${inst.name} saved. ${errors.join(" ")}` : `${inst.name} saved. Library lists updated.`,
        );
      }
    } catch (cause) {
      setNote("connections-save", "bad", cause instanceof Error ? cause.message : "Could not update the connection.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <fieldset className="prefs-block" data-setting="servers" disabled={busy}>
        <h3>Add a Connection</h3>
        <p>
          Use Radarr for movies and Sonarr for series. Connect Jellyfin or Plex to refresh the player’s library when a file changes.
        </p>
        <div className="prefs-pair">
          <Field label="Service">
            <select
              className={FIELD_CONTROL}
              value={inst.kind}
              onChange={(e) => {
                const kind = e.target.value;
                if (kind === "radarr" || kind === "sonarr" || kind === "plex" || kind === "jellyfin") {
                  setInst({ ...inst, kind });
                }
              }}
            >
              <option value="radarr">Radarr</option>
              <option value="sonarr">Sonarr</option>
              <option value="plex">Plex</option>
              <option value="jellyfin">Jellyfin</option>
            </select>
          </Field>
          <Field label="Name">
            <input
              className={FIELD_CONTROL}
              placeholder="Name"
              value={inst.name}
              onChange={(e) => setInst({ ...inst, name: e.target.value })}
            />
          </Field>
          <Field label="URL">
            <input
              className={FIELD_CONTROL}
              placeholder="http://server:port"
              value={inst.url}
              onChange={(e) => setInst({ ...inst, url: e.target.value })}
            />
          </Field>
          <Field label="API key or token">
            <input
              className={FIELD_CONTROL}
              type="password"
              autoComplete="new-password"
              placeholder="API key or token"
              value={inst.apiKey}
              onChange={(e) => setInst({ ...inst, apiKey: e.target.value })}
            />
          </Field>
        </div>
        <button className="btn" type="button" onClick={() => void addConnection()}>
          {busy ? "Saving…" : "Save connection"}
        </button>
        <ActionSlot notes={notes} id="connections-save" />
      </fieldset>
      <div className="prefs-block">
        <h3>Connected Services</h3>
        {!data.instances.length && <p>Add a service above to test its connection and manage syncing.</p>}
        <ul className="service-list">
          {data.instances.map((row) => (
            <li
              key={row.id}
              className="space-y-2 rounded-lg border border-gray-200 bg-white px-3 py-3 dark:border-gray-800 dark:bg-white/[0.03]"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2 font-medium text-ink">
                  {row.name} <Pill tone={row.enabled ? "good" : "neutral"}>{row.enabled ? "Enabled" : "Paused"}</Pill>
                </div>
                <div className="text-sm text-muted">
                  {row.kind} · {row.url} · {row.hasApiKey || row.hasToken ? "key saved" : "no key"}
                </div>
              </div>
              <span className="flex flex-wrap gap-2">
                <button
                  className="btn-secondary"
                  type="button"
                  onClick={() =>
                    void api
                      .saveInstance({
                        id: row.id,
                        kind: row.kind,
                        name: row.name,
                        url: row.url,
                        enabled: !row.enabled,
                      })
                      .then(() => {
                        load();
                        onChange();
                        setNote(`instance:${row.id}`, "ok", row.enabled ? `${row.name} paused.` : `${row.name} enabled.`);
                      })
                      .catch((e: Error) => setNote(`instance:${row.id}`, "bad", e.message))
                  }
                >
                  {row.enabled ? "Pause" : "Enable"}
                </button>
                <button
                  className="btn-secondary"
                  type="button"
                  onClick={() =>
                    void api
                      .testInstance(row.id)
                      .then((result) => {
                        setNote(
                          `instance:${row.id}`,
                          result.ok ? "ok" : "bad",
                          result.ok ? `${row.name} is reachable.` : result.message || "Test failed.",
                        );
                      })
                      .catch((error: Error) => setNote(`instance:${row.id}`, "bad", error.message))
                  }
                >
                  Test
                </button>
                <button
                  className="btn-secondary danger"
                  type="button"
                  onClick={() => {
                    if (!window.confirm(`Remove the connection to ${row.name}?`)) return;
                    void api
                      .deleteInstance(row.id)
                      .then(() => {
                        load();
                        onChange();
                        setNote("connections-removed", "ok", `${row.name} removed.`);
                      })
                      .catch((cause: Error) => setNote(`instance:${row.id}`, "bad", cause.message));
                  }}
                >
                  Remove
                </button>
              </span>
              <ActionSlot notes={notes} id={`instance:${row.id}`} />
            </li>
          ))}
        </ul>
        <ActionSlot notes={notes} id="connections-removed" />
        <RefreshLibrary />
      </div>
    </>
  );
}
