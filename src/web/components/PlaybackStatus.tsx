import { useEffect, useState } from "react";
import { api, type PlaybackSettingsPayload } from "../api";
import { playbackHealthLabel } from "../settings-copy";
import { Icons } from "./icons";
import { StateLabel } from "./ListControls";

export type PlaybackConnection = PlaybackSettingsPayload["connections"][number];

export function usePlaybackStatus() {
  const [connections, setConnections] = useState<PlaybackConnection[]>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let stopped = false;
    let timer: number;
    async function refresh() {
      try {
        const payload = await api.playbackSettings();
        if (stopped) return;
        setConnections(payload.connections);
        setError(false);
      } catch {
        if (!stopped) setError(true);
      } finally {
        if (!stopped) timer = window.setTimeout(refresh, 10_000);
      }
    }
    void refresh();
    return () => { stopped = true; clearTimeout(timer); };
  }, []);
  return { connections, error };
}

function nextCheck(row: PlaybackConnection) {
  const { status, stale } = row.health;
  if (status === "incomplete") return "Run Test playback access in Settings to check which sessions Polisharr can see.";
  if (status === "error" || status === "unavailable") return "Check the Jellyfin credentials in Connections, then run Test playback access.";
  if (status !== "off" && (stale || status === "stale")) return "Check the Jellyfin connection. The latest activity may be missing.";
  if (!row.observePlayback) return "Turn on Observe playback in Settings to collect activity.";
  if (!row.retainHistory) return "Turn on Keep viewing history to save viewings and see recommendations.";
  return "";
}

export function PlaybackStatus({ connections, error }: ReturnType<typeof usePlaybackStatus>) {
  if (error) return <p role="alert" className="form-error">Polisharr could not refresh the Jellyfin status. Retrying…</p>;
  if (!connections) return <p className="playback-status">Checking Jellyfin…</p>;
  if (!connections.length) return null;
  return (
    <div className="playback-status" aria-label="Jellyfin connections">
      {connections.map((row) => {
        const { status, stale, lastSuccessAt, lastError } = row.health;
        const note = nextCheck(row);
        const tone = status === "off" ? "neutral" : note ? "warn" : status === "playing" ? "accent" : status === "idle" ? "good" : "neutral";
        return (
          <div key={row.connectionId}>
            <div className="connection-line">
              {Icons.node()} <strong>{row.name || "Jellyfin"}</strong>
              <StateLabel tone={tone}>{playbackHealthLabel(status, stale)}</StateLabel>
              {status !== "off" && lastSuccessAt != null && (
                <time dateTime={new Date(lastSuccessAt).toISOString()}>Last contact {playbackTime(lastSuccessAt)}</time>
              )}
            </div>
            {note && <small>{lastError && <strong>{lastError} </strong>}{note}</small>}
          </div>
        );
      })}
    </div>
  );
}

export function playbackTime(at: number): string {
  return new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
