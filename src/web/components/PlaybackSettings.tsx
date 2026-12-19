import { useState } from "react";
import { Link } from "react-router-dom";
import { api, type ClusterNode, type PlaybackSettingsPayload } from "../api";
import type { SettingsModel } from "../use-settings-form";
import { ActionSlot, SettingSwitch } from "./SettingRow";
import { Icons } from "./icons";
import {
  PLAYBACK_COVERAGE_HELP,
  PLAYBACK_COVERAGE_LABEL,
  PLAYBACK_HISTORY_CLEARED,
  PLAYBACK_HISTORY_CONFIRM,
  PLAYBACK_HOUSEHOLD_UNAVAILABLE,
  PLAYBACK_NODE_HELP,
  PLAYBACK_OBSERVE_HELP,
  PLAYBACK_PRIORITY_HELP,
  PLAYBACK_PRIORITY_LABEL,
  PLAYBACK_REPLACEMENT_LABEL,
  playbackHealthLabel,
} from "../settings-copy";

export function PlaybackSettings({
  model,
  nodes,
  playback,
  setPlayback,
  playbackError,
  loadPlayback,
}: {
  model: SettingsModel;
  nodes: ClusterNode[];
  playback: PlaybackSettingsPayload | null;
  setPlayback: (value: PlaybackSettingsPayload) => void;
  playbackError: string;
  loadPlayback: () => void;
}) {
  const { notes, setNote, data } = model;
  const [savingPlayback, setSavingPlayback] = useState(false);
  const savePlaybackConnection = (
    connectionId: string,
    patch: {
      observePlayback?: boolean;
      retainHistory?: boolean;
      protectNodes?: boolean;
      protectedNodeIds?: string[];
      protectReplacement?: boolean;
      coveredArrInstanceIds?: string[];
    },
  ) => {
    if (!playback || savingPlayback) return Promise.resolve();
    setSavingPlayback(true);
    const noteId = `playback:${connectionId}`;
    return api
      .savePlaybackSettings({
        connections: playback.connections.map((row) =>
          row.connectionId === connectionId
            ? { ...row, ...patch }
            : {
                connectionId: row.connectionId,
                observePlayback: row.observePlayback,
                retainHistory: row.retainHistory,
                protectNodes: row.protectNodes,
                protectedNodeIds: row.protectedNodeIds,
                protectReplacement: row.protectReplacement,
                coveredArrInstanceIds: row.coveredArrInstanceIds,
              },
        ),
      })
      .then((payload) => {
        setPlayback(payload);
        setNote(noteId, "ok", "Playback settings saved.");
      })
      .catch((error: Error) => setNote(noteId, "bad", error.message))
      .finally(() => setSavingPlayback(false));
  };

  return (
    <>
      {playbackError ? (
        <div role="alert" className="form-error">
          {playbackError}{" "}
          <button type="button" className="btn-secondary" onClick={loadPlayback}>
            Retry
          </button>
        </div>
      ) : !playback ? (
        <p>Loading Jellyfin connections…</p>
      ) : !playback.connections.length ? (
        <div className="prefs-block" data-setting="observe">
          <h3>Connect Jellyfin</h3>
          <p>
            Use a Jellyfin server API key to see playback across the household, give streams priority and protect files while someone
            watches.
          </p>
          <Link className="section-link" to="#connections/servers">
            Add a Jellyfin connection {Icons.arrow()}
          </Link>
        </div>
      ) : (
        <>
          {playback.connections.map((row) => {
            const arrs = data.instances.filter((inst) => inst.kind === "radarr" || inst.kind === "sonarr");
            return (
              <fieldset key={row.connectionId} disabled={savingPlayback} className="prefs-block">
                <h3>{row.name || "Jellyfin"}</h3>
                <p>{playbackHealthLabel(row.health.status, row.health.stale)} · Changes save immediately.</p>
                <SettingSwitch
                  name="observe"
                  label="Observe playback"
                  help={PLAYBACK_OBSERVE_HELP}
                  value={row.observePlayback}
                  onChange={(observePlayback) => void savePlaybackConnection(row.connectionId, { observePlayback })}
                />
                <SettingSwitch
                  name="retain"
                  label="Keep viewing history"
                  help="Save new sessions for the Playback page. You can turn this off and still check live playback."
                  value={row.retainHistory}
                  onChange={(retainHistory) => void savePlaybackConnection(row.connectionId, { retainHistory })}
                />
                <button
                  className="btn-secondary"
                  type="button"
                  onClick={() =>
                    void api
                      .testPlaybackAccess(row.connectionId)
                      .then((result) => {
                        setNote(
                          `playback:${row.connectionId}`,
                          result.ok ? "ok" : "bad",
                          result.ok
                            ? `${row.name} can see household playback.`
                            : result.playback?.message || "Playback access failed.",
                        );
                      })
                      .catch((error: Error) => setNote(`playback:${row.connectionId}`, "bad", error.message))
                  }
                >
                  Test playback access
                </button>
                <ActionSlot notes={notes} id={`playback:${row.connectionId}`} />
                <SettingSwitch
                  name="protect"
                  label={PLAYBACK_PRIORITY_LABEL}
                  help={`${PLAYBACK_PRIORITY_HELP} ${PLAYBACK_NODE_HELP}`}
                  value={row.protectNodes}
                  onChange={(protectNodes) => void savePlaybackConnection(row.connectionId, { protectNodes })}
                />
                <div className="flex flex-wrap gap-3 text-sm">
                  {nodes.map((node) => (
                    <label key={node.id} className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={row.protectedNodeIds.includes(node.id)}
                        disabled={!row.protectNodes}
                        onChange={(event) => {
                          const protectedNodeIds = event.target.checked
                            ? [...row.protectedNodeIds, node.id]
                            : row.protectedNodeIds.filter((id) => id !== node.id);
                          void savePlaybackConnection(row.connectionId, { protectedNodeIds });
                        }}
                      />
                      {node.name}
                    </label>
                  ))}
                </div>
                <SettingSwitch
                  name="replace"
                  label={PLAYBACK_REPLACEMENT_LABEL}
                  help="Wait to replace a file while someone is watching it on this server."
                  value={row.protectReplacement}
                  onChange={(protectReplacement) => void savePlaybackConnection(row.connectionId, { protectReplacement })}
                />
                <div>
                  <strong>{PLAYBACK_COVERAGE_LABEL}</strong>
                  <small>{PLAYBACK_COVERAGE_HELP}</small>
                  <div className="mt-2 flex flex-wrap gap-3 text-sm">
                    {arrs.map((inst) => (
                      <label key={inst.id} className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={row.coveredArrInstanceIds.includes(inst.id)}
                          onChange={(event) => {
                            const coveredArrInstanceIds = event.target.checked
                              ? [...row.coveredArrInstanceIds, inst.id]
                              : row.coveredArrInstanceIds.filter((id) => id !== inst.id);
                            void savePlaybackConnection(row.connectionId, { coveredArrInstanceIds });
                          }}
                        />
                        {inst.name}
                      </label>
                    ))}
                  </div>
                </div>
                {row.health.status === "unavailable" && (
                  <p className="help m-0">{row.health.lastError || PLAYBACK_HOUSEHOLD_UNAVAILABLE}</p>
                )}
                {row.health.stale && row.health.status !== "unavailable" && (
                  <p className="help m-0">
                    Playback status is stale
                    {row.health.lastSuccessAt != null ? ` (last check ${new Date(row.health.lastSuccessAt).toLocaleString()})` : "."}
                  </p>
                )}
              </fieldset>
            );
          })}
          <div className="prefs-block" data-setting="history">
            <h3>Viewing History</h3>
            <p>Clear recorded sessions and dismissed recommendations across all Jellyfin connections. Live playback checks stay on.</p>
            <button
              className="btn-secondary danger"
              type="button"
              onClick={() => {
                if (!window.confirm(PLAYBACK_HISTORY_CONFIRM)) return;
                void api
                  .clearPlaybackHistory()
                  .then(() => {
                    setNote("playback-history", "ok", PLAYBACK_HISTORY_CLEARED);
                  })
                  .catch((error: Error) => setNote("playback-history", "bad", error.message));
              }}
            >
              Clear viewing history
            </button>
            <ActionSlot notes={notes} id="playback-history" />
          </div>
        </>
      )}
    </>
  );
}
