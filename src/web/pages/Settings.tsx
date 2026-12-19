import { useEffect, useState, type ReactNode } from "react";
import { api, type ClusterNode, type Exclusion, type FirstRun, type Hardware, type PlaybackSettingsPayload, type SettingsPayload } from "../api";
import { PageHead } from "../components/Shell";
import { ActionNote, Pill, Tip } from "../components/ui";
import { RefreshLibrary } from "../components/RefreshLibrary";
import { EncodeSettings } from "../components/EncodeSettings";
import { NotificationSettings } from "../components/NotificationSettings";
import { SuggestionDefaultsSettings } from "../components/SuggestionDefaultsSettings";
import {
  FIELD_CONTROL,
  hardwareBackendLabel,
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
  SIZE_CAP_GRID,
  playbackHealthLabel,
} from "../settings-copy";
import { ANY_OPEN_NODE_ID } from "../encode-node";

type NoteTone = "ok" | "bad";
type Note = { tone: NoteTone; text: string };

function ActionSlot({ notes, id }: { notes: Record<string, Note>; id: string }) {
  const note = notes[id];
  if (!note?.text) return null;
  return <ActionNote tone={note.tone}>{note.text}</ActionNote>;
}

function nodeBuildText(node: ClusterNode): string {
  const polisharr = node.version.trim();
  const ffmpeg = node.ffmpegVersion?.trim() ?? "";
  const build = [polisharr, ffmpeg ? `ffmpeg ${ffmpeg}` : ""].filter(Boolean).join(" · ");
  return build ? ` · ${build}` : "";
}

export function SettingsPage({ firstRun, onChange }: { firstRun: FirstRun; onChange: () => void }) {
  const [data, setData] = useState<SettingsPayload | null>(null);
  const [hw, setHw] = useState<Hardware | null>(null);
  const [notes, setNotes] = useState<Record<string, Note>>({});
  const setNote = (id: string, tone: NoteTone, text: string) => {
    setNotes((current) => ({ ...current, [id]: { tone, text } }));
  };
  const [inst, setInst] = useState<{ kind: "radarr" | "sonarr" | "plex" | "jellyfin"; name: string; url: string; apiKey: string }>({
    kind: "radarr",
    name: "",
    url: "",
    apiKey: "",
  });
  const [exclusions, setExclusions] = useState<Exclusion[]>([]);
  const [exclusion, setExclusion] = useState<{ kind: Exclusion["kind"]; value: string }>({ kind: "path", value: "" });
  const [webhookToken, setWebhookToken] = useState<string | null>(null);
  const [widgetKey, setWidgetKey] = useState<string | null>(null);
  const [clusterToken, setClusterToken] = useState<string | null>(null);
  const [mcpToken, setMcpToken] = useState<string | null>(null);
  const [nodes, setNodes] = useState<ClusterNode[]>([]);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [playback, setPlayback] = useState<PlaybackSettingsPayload | null>(null);

  const load = () => {
    void api.settings().then((payload) => {
      setData(payload);
      setUsername(payload.username ?? "");
    });
    void api.playbackSettings().then(setPlayback).catch(() => undefined);
  };
  useEffect(() => {
    load();
    void api.hardware().then(setHw);
    void api.exclusions().then((result) => setExclusions(result.exclusions));
    void api.nodes().then((payload) => setNodes(payload.nodes));
    const id = setInterval(() => {
      void api.nodes().then((payload) => setNodes(payload.nodes)).catch(() => undefined);
    }, 10_000);
    return () => clearInterval(id);
  }, []);

  const loaded = Boolean(data);
  const hasPlayback = Boolean(playback?.connections.length);
  useEffect(() => {
    if (!loaded) return;
    const id = window.location.hash.slice(1);
    if (id === "playback" || id === "connections") document.getElementById(id)?.scrollIntoView({ block: "start" });
  }, [loaded, hasPlayback]);

  async function syncQualityProfiles() {
    if (!data) return;
    try {
      const { results } = await api.syncProfiles();
      const messages = results.map((result) => {
        const name = data.instances.find((row) => row.id === result.instanceId)?.name ?? "Library";
        const counts = `${result.created.length} created, ${result.updated.length} updated`;
        const failure = result.failed.length ? " · Sync failed. " + result.failed.join(", ") : "";
        return `${name} · ${counts}${failure}`;
      });
      const failed = results.some((result) => result.failed.length > 0);
      setNote("caps-sync", failed ? "bad" : "ok", messages.join(" · ") || "No connected libraries to sync.");
    } catch (error) {
      setNote("caps-sync", "bad", error instanceof Error ? error.message : "Profile sync failed.");
    }
  }

  const save = (noteId: string) => {
    if (!data) return;
    void api.saveSettings(data).then(() => api.settings()).then((payload) => {
      setData(payload);
      setUsername(payload.username ?? "");
      setNote(noteId, "ok", "Settings saved.");
      onChange();
    }).catch((error: Error) => setNote(noteId, "bad", error.message));
  };

  const savePlaybackConnection = (connectionId: string, patch: {
    observePlayback?: boolean;
    retainHistory?: boolean;
    protectNodes?: boolean;
    protectedNodeIds?: string[];
    protectReplacement?: boolean;
    coveredArrInstanceIds?: string[];
  }, savedMsg = "Playback settings saved.") => {
    if (!playback) return Promise.resolve();
    const noteId = `playback:${connectionId}`;
    return api.savePlaybackSettings({
      connections: playback.connections.map((row) => row.connectionId === connectionId ? { ...row, ...patch } : {
        connectionId: row.connectionId,
        observePlayback: row.observePlayback,
        retainHistory: row.retainHistory,
        protectNodes: row.protectNodes,
        protectedNodeIds: row.protectedNodeIds,
        protectReplacement: row.protectReplacement,
        coveredArrInstanceIds: row.coveredArrInstanceIds,
      }),
    }).then((payload) => {
      setPlayback(payload);
      setNote(noteId, "ok", savedMsg);
    }).catch((error: Error) => setNote(noteId, "bad", error.message));
  };

  if (!data) return <p>Loading settings…</p>;

  const sections: Array<[string, string]> = [
    ["language", "Language and review"],
    ["account", "Account"],
    ["caps", "Size caps"],
    ["encode", "Encode"],
    ["alerts", "Alerts"],
    ["nodes", "Nodes"],
    ["exclusions", "Exclusions"],
    ["connections", "Connections"],
    ...(playback && playback.connections.length > 0 ? [["playback", "Jellyfin playback"] as [string, string]] : []),
    ["webhooks", "Webhooks"],
    ["widget", "Homepage widget"],
    ["agent", "AI agent access"],
  ];

  return (
    <section className="lg:flex lg:items-start lg:gap-8">
      <nav aria-label="Settings sections" className="mb-4 flex gap-2 overflow-x-auto pb-1 lg:sticky lg:top-4 lg:mb-0 lg:block lg:w-52 lg:shrink-0 lg:space-y-1 lg:overflow-visible lg:pb-0">
        {sections.map(([id, label]) => (
          <a
            key={id}
            href={`#${id}`}
            onClick={(event) => {
              const target = document.getElementById(id);
              if (!target) return;
              event.preventDefault();
              target.scrollIntoView({ block: "start" });
            }}
            className="shrink-0 rounded-full border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:border-brand-300 dark:border-gray-800 dark:bg-white/[0.03] dark:text-gray-300 lg:block lg:rounded-lg lg:border-transparent lg:bg-transparent lg:px-2 lg:py-1.5 lg:text-sm dark:lg:bg-transparent"
          >
            {label}
          </a>
        ))}
      </nav>
      <div className="min-w-0 max-w-4xl flex-1 space-y-6">
      <PageHead title="Settings" />
      {!firstRun.complete && (
        <div className="glass border-amber-400/30 p-4 text-sm">
          First-run is incomplete.
          {!firstRun.languageConfirmed && " Confirm a preferred language."}
          {!firstRun.hasReviewPath && " Set a review folder."}
          {!firstRun.hasArr && " Connect an enabled Radarr or Sonarr."}
        </div>
      )}
      <div id="language" className="glass scroll-mt-24 space-y-4 p-5">
        <h2 className="font-semibold">Language and review</h2>
        <p className="m-0 text-sm text-muted">Language, the review folder, and how a finished file is written.</p>
        <Field label="Preferred language" tip="Preferred language decides which audio and subtitle tracks stay. Confirm it once before any optimize.">
          <input className={FIELD_CONTROL} value={data.preferredLanguage} onChange={(e) => setData({ ...data, preferredLanguage: e.target.value })} />
        </Field>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={data.languageConfirmed} onChange={(e) => setData({ ...data, languageConfirmed: e.target.checked })} />
          I confirm this language before any track cleanup
        </label>
        <Field label="Review folder" tip="The review folder is where finished copies wait for Keep. It must sit outside your movie and show libraries.">
          <input className={FIELD_CONTROL} value={data.reviewPath} onChange={(e) => setData({ ...data, reviewPath: e.target.value })} />
        </Field>
        {data.storage?.note && <p className="help m-0">{data.storage.note}</p>}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={data.localAuthBypass} onChange={(e) => setData({ ...data, localAuthBypass: e.target.checked })} />
          Allow local addresses without a password
        </label>
        <Field label="Write finished files" tip="A sidecar is the new file waiting in Review. Keep replaces the library file with it. Direct write replaces the library file after an integrity check.">
          <select className={FIELD_CONTROL} value={data.writeMode ?? "sidecar"} onChange={(e) => {
            const value = e.target.value;
            if (value !== "sidecar" && value !== "direct") return;
            const next = { ...data, writeMode: value as "sidecar" | "direct" };
            setData(next);
            void api.saveSettings(next).then(() => {
              setNote("language-write", "ok", value === "direct"
                ? "Direct write saved. Waiting bulk jobs replace the library file after the integrity check."
                : "Sidecar write saved. Finished copies wait in Review for Keep.");
              onChange();
            }).catch((error: Error) => setNote("language-write", "bad", error.message));
          }}>
            <option value="sidecar">Sidecar for Review (default)</option>
            <option value="direct">Direct write after integrity check</option>
          </select>
        </Field>
        <ActionSlot notes={notes} id="language-write" />
        <p className="help m-0">Direct write replaces the library file only after the new file passes an integrity check. Waiting bulk jobs pick this up when they start. Queue new Arr imports uses the choice under that checkbox: a Review sidecar, this setting, or a direct replace after the same check. Jobs already in Queue keep the choice they were queued with. Radarr or Sonarr refresh failures stay as a warning.</p>
        <button
          className="btn"
          type="button"
          onClick={() => save("language-save")}
        >
          Save settings
        </button>
        <ActionSlot notes={notes} id="language-save" />
      </div>
      <div id="account" className="glass scroll-mt-24 space-y-4 p-5">
        <h2 className="flex items-center gap-1 font-semibold">
          Account
          <Tip label="Account">Change the sign-in name and password. Polisharr signs you in again after a password change.</Tip>
        </h2>
        <Field label="Username">
          <input className={FIELD_CONTROL} value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" />
        </Field>
        <Field label="New password">
          <input className={FIELD_CONTROL} type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
        </Field>
        <button
          className="btn"
          type="button"
          disabled={!username.trim() || password.length < 8}
          onClick={() => void api.changePassword(username.trim(), password).then(() => {
            setPassword("");
            setNote("account", "ok", "Username and password saved.");
            onChange();
          }).catch((e: Error) => setNote("account", "bad", e.message))}
        >
          Save username and password
        </button>
        <ActionSlot notes={notes} id="account" />
      </div>
      <div id="caps" className="glass scroll-mt-24 space-y-4 p-5">
        <h2 className="flex items-center gap-1 font-semibold">
          Size caps (GB per hour)
          <Tip label="Size caps">Automatic Suggestions transcode when the file is above the cap for its kind.</Tip>
        </h2>
        <p className="m-0 text-sm text-muted">Size caps are GB per hour.</p>
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          {SIZE_CAP_GRID.map((column) => (
            <div key={column.heading} className="space-y-3">
              <h3 className="text-sm font-semibold tracking-wide text-muted">{column.heading}</h3>
              <div className="grid grid-cols-1 gap-3">
                {column.cells.map((cell) => {
                  const preview = (data.profilePreviews ?? []).find((row) => row.category === cell.key);
                  return (
                    <Field key={cell.key} label={cell.row}>
                      <input
                        className={FIELD_CONTROL}
                        type="number"
                        step="0.1"
                        min="0.1"
                        value={data.sizeCaps[cell.key] ?? ""}
                        onChange={(event) => setData({
                          ...data,
                          sizeCaps: { ...data.sizeCaps, [cell.key]: Number(event.target.value) },
                        })}
                      />
                      {preview && (
                        <span className="help m-0">{preview.gbPerHour.toFixed(2)} GB/hr · {preview.mbPerMin.toFixed(1)} MB/min</span>
                      )}
                    </Field>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
        <SuggestionDefaultsSettings
          value={data.suggestionDefaults}
          writeMode={data.queueNewImportWriteMode ?? "sidecar"}
          movieVideoTarget={data.movieVideoTarget}
          tvVideoTarget={data.tvVideoTarget}
          onChange={(suggestionDefaults) => setData({ ...data, suggestionDefaults })}
          onWriteModeChange={(queueNewImportWriteMode) => setData({ ...data, queueNewImportWriteMode })}
          onSave={() => save("caps-defaults")}
          status={<ActionSlot notes={notes} id="caps-defaults" />}
        />
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={data.profileAutoAssign}
            onChange={(event) => setData({ ...data, profileAutoAssign: event.target.checked })}
          />
          Assign a Polisharr profile after an eligible video transcode
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn" type="button" onClick={() => void syncQualityProfiles()}>
            Sync quality profiles
          </button>
          <Tip label="Sync quality profiles">Sync creates or repairs Polisharr-named profiles without changing other profiles or global quality-size limits. Auto-assign applies only after a video transcode and never starts a search. Sonarr assigns the profile to the whole series.</Tip>
        </div>
        <ActionSlot notes={notes} id="caps-sync" />
      </div>
      <div id="encode" className="scroll-mt-24">
      <EncodeSettings
        data={data}
        hardwareLabel={hw ? `${hardwareBackendLabel(hw.backend)}${hw.av1 ? ", AV1 encoder listed" : ", AV1 encoder not listed"}` : "checking…"}
        av1Available={Boolean(nodes.some((node) => node.online && node.enabled && node.hardware.av1) || hw?.av1)}
        onChange={(patch) => setData({ ...data, ...patch })}
        onSave={() => save("encode")}
        status={<ActionSlot notes={notes} id="encode" />}
      />
      </div>
      <div id="alerts" className="scroll-mt-24">
      <NotificationSettings
        alerts={data.alerts}
        onSaved={load}
      />
      </div>
      <div id="nodes" className="glass scroll-mt-24 space-y-4 p-5">
        <h2 className="flex items-center gap-1 font-semibold">
          Nodes
          <Tip label="Nodes">This computer is one encode node: a GPU box that can run optimize jobs. Settings, the library, Review, and Keep stay here. On the always-on host set POLISHARR_ROLE=master so another GPU box can join. Generate a cluster token, then set that token on the worker. The token is shown once. Remove a worker that will not come back. An online worker joins again on its next hello. Move or cancel that node’s waiting jobs first.</Tip>
        </h2>
        {nodes.length > 1 && (
          <>
          <Field label="Default encode node" tip="New jobs run on the default encode node. A named default waits for that machine. Any open node uses the next free capable slot. Jobs already in Queue keep the node they were given.">
            <select
              className={FIELD_CONTROL}
              value={data.defaultEncodeNodeId === ANY_OPEN_NODE_ID ? ANY_OPEN_NODE_ID : (data.defaultEncodeNodeId || data.thisNodeId || "")}
              onChange={(event) => {
                const next = { ...data, defaultEncodeNodeId: event.target.value };
                setData(next);
                void api.saveSettings(next).then(() => {
                  setNote("nodes-default", "ok", "Default encode node saved. Jobs already in Queue keep the node they were given.");
                  onChange();
                }).catch((error: Error) => setNote("nodes-default", "bad", error.message));
              }}
            >
              <option value={ANY_OPEN_NODE_ID}>Any open node</option>
              {nodes.map((node) => (
                <option key={node.id} value={node.id}>
                  {node.name}{node.online ? "" : " (offline)"}
                </option>
              ))}
            </select>
          </Field>
          <ActionSlot notes={notes} id="nodes-default" />
          </>
        )}
        <ul className="grid grid-cols-1 gap-3 text-sm lg:grid-cols-2">
          {nodes.map((node) => (
            <li key={node.id} className="space-y-2 rounded-lg border border-gray-200 bg-white px-3 py-3 dark:border-gray-800 dark:bg-white/[0.03]">
              <div className="flex flex-wrap items-center gap-2">
                <div className="font-medium text-ink">{node.name}</div>
                <Pill tone={node.online ? "good" : "neutral"}>{node.online ? "Online" : "Offline"}</Pill>
                {!node.enabled && <Pill tone="warn">Drained</Pill>}
              </div>
              <div className="text-muted">{node.roleLabel} · {node.hardwareLabel}{nodeBuildText(node)}</div>
              <div className="font-mono text-sm tabular-nums text-ink">{node.runningCount ?? 0} / {node.concurrency}{node.runningTitles?.length ? ` · ${node.runningTitles.join(", ")}` : ""}</div>
              <div className="flex flex-wrap items-end gap-3">
                <label className="block text-sm">
                  <span className="mb-1 block font-medium text-muted">Concurrent jobs</span>
                  <input
                    className="h-10 w-24"
                    type="number"
                    min={1}
                    max={16}
                    value={node.concurrency}
                    onChange={(event) => {
                      const concurrency = Number(event.target.value);
                      void api.saveNode(node.id, { concurrency }).then((result) => {
                        setNodes((current) => current.map((row) => row.id === node.id ? result.node : row));
                        setNote(`node:${node.id}`, "ok", "Node slots saved.");
                      }).catch((error: Error) => setNote(`node:${node.id}`, "bad", error.message));
                    }}
                  />
                </label>
                <button
                  className="btn-secondary h-10"
                  type="button"
                  onClick={() => {
                    void api.saveNode(node.id, { enabled: !node.enabled }).then((result) => {
                      setNodes((current) => current.map((row) => row.id === node.id ? result.node : row));
                      setNote(`node:${node.id}`, "ok", result.node.enabled ? `${node.name} can take new jobs.` : `${node.name} is drained. Waiting jobs stay assigned.`);
                    }).catch((error: Error) => setNote(`node:${node.id}`, "bad", error.message));
                  }}
                >
                  {node.enabled ? "Drain" : "Enable"}
                </button>
                {!node.thisNode && (
                  <button
                    className="btn-secondary danger h-10"
                    type="button"
                    onClick={() => {
                      void api.deleteNode(node.id).then((payload) => {
                        setNodes(payload.nodes);
                        if (data && payload.defaultEncodeNodeId !== data.defaultEncodeNodeId) {
                          setData({ ...data, defaultEncodeNodeId: payload.defaultEncodeNodeId });
                        }
                        setNote("nodes-removed", "ok", `${node.name} removed.`);
                      }).catch((error: Error) => setNote(`node:${node.id}`, "bad", error.message));
                    }}
                  >
                    Remove
                  </button>
                )}
              </div>
              <ActionSlot notes={notes} id={`node:${node.id}`} />
            </li>
          ))}
        </ul>
        <ActionSlot notes={notes} id="nodes-removed" />
        {clusterToken ? (
          <SecretOnce
            label="Cluster token (shown once)"
            value={clusterToken}
            onCopied={() => setNote("nodes-token", "ok", "Cluster token copied.")}
            onFailed={() => setNote("nodes-token", "bad", "Copy failed. Select the token and copy it yourself.")}
          />
        ) : (
          <p className="help">{data.hasClusterToken ? "A cluster token is saved. Generate a new one to replace it." : "No cluster token yet. Generate one before you add another GPU box."}</p>
        )}
        <button
          className="btn"
          type="button"
          onClick={() =>
            void api.mintClusterToken().then((result) => {
              setClusterToken(result.token);
              load();
              setNote("nodes-token", "ok", "Cluster token generated. Copy it now; Polisharr will not show it again.");
            }).catch((e: Error) => setNote("nodes-token", "bad", e.message))
          }
        >
          {data.hasClusterToken ? "Rotate cluster token" : "Generate cluster token"}
        </button>
        <ActionSlot notes={notes} id="nodes-token" />
      </div>
      <div id="exclusions" className="glass scroll-mt-24 space-y-4 p-5">
        <h2 className="flex items-center gap-1 font-semibold">
          Suggestion exclusions
          <Tip label="Suggestion exclusions">An exclusion hides matching files from Suggestions. It does not delete files or cancel queued work.</Tip>
        </h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[12rem_1fr_auto] sm:items-end">
          <Field label="Kind">
            <select className={FIELD_CONTROL} value={exclusion.kind} onChange={(event) => {
              const kind = event.target.value;
              if (kind === "path" || kind === "profile" || kind === "tag" || kind === "title") {
                setExclusion({ ...exclusion, kind });
              }
            }}>
              <option value="path">Path starts with</option>
              <option value="profile">Quality profile</option>
              <option value="tag">Tag id</option>
              <option value="title">Title</option>
            </select>
          </Field>
          <Field label="Value">
            <input className={FIELD_CONTROL} value={exclusion.value} onChange={(event) => setExclusion({ ...exclusion, value: event.target.value })} placeholder="Value to exclude" />
          </Field>
          <button className="btn h-10" type="button" disabled={!exclusion.value.trim()} onClick={() => void api.addExclusion(exclusion.kind, exclusion.value).then((result) => {
            setExclusions(result.exclusions);
            setExclusion({ ...exclusion, value: "" });
          }).catch((error: Error) => setNote("exclusions", "bad", error.message))}>Add exclusion</button>
        </div>
        <ActionSlot notes={notes} id="exclusions" />
        <ul className="space-y-2 text-sm">
          {exclusions.map((rule) => <li key={rule.id} className="flex items-center justify-between gap-2">
            <span>{rule.kind}: {rule.value}</span>
            <button className="btn-secondary danger" type="button" onClick={() => void api.deleteExclusion(rule.id).then((result) => setExclusions(result.exclusions))}>Remove</button>
          </li>)}
        </ul>
      </div>
      <div id="connections" className="glass scroll-mt-24 space-y-4 p-5">
        <h2 className="font-semibold">Connections</h2>
        <p className="m-0 text-sm text-muted">Radarr, Sonarr, Plex, and Jellyfin.</p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Kind">
            <select className={FIELD_CONTROL} value={inst.kind} onChange={(e) => {
              const kind = e.target.value;
              if (kind === "radarr" || kind === "sonarr" || kind === "plex" || kind === "jellyfin") {
                setInst({ ...inst, kind });
              }
            }}>
              <option value="radarr">Radarr</option>
              <option value="sonarr">Sonarr</option>
              <option value="plex">Plex</option>
              <option value="jellyfin">Jellyfin</option>
            </select>
          </Field>
          <Field label="Name">
            <input className={FIELD_CONTROL} placeholder="Name" value={inst.name} onChange={(e) => setInst({ ...inst, name: e.target.value })} />
          </Field>
          <Field label="URL">
            <input className={FIELD_CONTROL} placeholder="URL" value={inst.url} onChange={(e) => setInst({ ...inst, url: e.target.value })} />
          </Field>
          <Field label="API key or token">
            <input className={FIELD_CONTROL} placeholder="API key or token" value={inst.apiKey} onChange={(e) => setInst({ ...inst, apiKey: e.target.value })} />
          </Field>
        </div>
        <button
          className="btn"
          type="button"
          onClick={() =>
            void api
              .saveInstance(inst)
              .then(async () => {
                setInst({ ...inst, name: "", url: "", apiKey: "" });
                load();
                onChange();
                if (inst.kind === "radarr" || inst.kind === "sonarr") {
                  const result = await api.refresh();
                  setNote(
                    "connections-save",
                    result.errors.length ? "bad" : "ok",
                    result.errors.length ? result.errors.join(" ") : `${inst.name} saved. Library lists updated.`,
                  );
                }
              })
              .catch((e: Error) => setNote("connections-save", "bad", e.message))
          }
        >
          Save connection
        </button>
        <ActionSlot notes={notes} id="connections-save" />
        <ul className="space-y-2 text-sm">
          {data.instances.map((row) => (
            <li key={row.id} className="space-y-2 rounded-lg border border-gray-200 bg-white px-3 py-3 dark:border-gray-800 dark:bg-white/[0.03]">
              <div className="min-w-0">
                <div className="font-medium text-ink">{row.name}</div>
                <div className="truncate text-xs text-muted">
                  {row.kind} · {row.url} · {row.enabled ? "enabled" : "paused"} · {row.hasApiKey || row.hasToken ? "key saved" : "no key"}
                </div>
              </div>
              <span className="flex flex-wrap gap-2">
                <button
                  className="btn-secondary"
                  type="button"
                  onClick={() => void api.saveInstance({
                    id: row.id,
                    kind: row.kind,
                    name: row.name,
                    url: row.url,
                    enabled: !row.enabled,
                  }).then(() => {
                    load();
                    onChange();
                    setNote(`instance:${row.id}`, "ok", row.enabled ? `${row.name} paused.` : `${row.name} enabled.`);
                  }).catch((e: Error) => setNote(`instance:${row.id}`, "bad", e.message))}
                >
                  {row.enabled ? "Pause" : "Enable"}
                </button>
                <button
                  className="btn-secondary"
                  type="button"
                  onClick={() => void api.testInstance(row.id).then((result) => {
                    setNote(
                      `instance:${row.id}`,
                      result.ok ? "ok" : "bad",
                      result.ok ? `${row.name} is reachable.` : result.message || "Test failed.",
                    );
                  }).catch((error: Error) => setNote(`instance:${row.id}`, "bad", error.message))}
                >
                  Test
                </button>
                <button className="btn-secondary danger" type="button" onClick={() => void api.deleteInstance(row.id).then(load)}>
                  Remove
                </button>
              </span>
              <ActionSlot notes={notes} id={`instance:${row.id}`} />
            </li>
          ))}
        </ul>
        <RefreshLibrary />
      </div>
      {playback && playback.connections.length > 0 && (
        <div id="playback" className="glass scroll-mt-24 space-y-4 p-5">
          <h2 className="flex items-center gap-1 font-semibold">
            Jellyfin playback
            <Tip label="Jellyfin playback">{PLAYBACK_OBSERVE_HELP}</Tip>
          </h2>
          {playback.connections.map((row) => {
            const arrs = data.instances.filter((inst) => inst.kind === "radarr" || inst.kind === "sonarr");
            return (
              <div key={row.connectionId} className="space-y-3 rounded-lg border border-gray-200 bg-white px-3 py-3 dark:border-gray-800 dark:bg-white/[0.03]">
                <div className="font-medium text-ink">{row.name || "Jellyfin"}</div>
                <div className="text-muted">{playbackHealthLabel(row.health.status, row.health.stale)}</div>
                <label className="flex min-h-11 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={row.observePlayback}
                    onChange={(event) => void savePlaybackConnection(
                      row.connectionId,
                      { observePlayback: event.target.checked },
                      event.target.checked ? "Playback observation is on for this connection." : "Playback observation is off for this connection.",
                    )}
                  />
                  Observe playback
                </label>
                <label className="flex min-h-11 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={row.retainHistory}
                    onChange={(event) => void savePlaybackConnection(
                      row.connectionId,
                      { retainHistory: event.target.checked },
                      event.target.checked ? "Viewing history is kept for this connection." : "New viewing history will not be stored. Live coverage can stay on.",
                    )}
                  />
                  Keep viewing history
                </label>
                <button
                  className="btn-secondary"
                  type="button"
                  onClick={() => void api.testPlaybackAccess(row.connectionId).then((result) => {
                    setNote(
                      `playback:${row.connectionId}`,
                      result.ok ? "ok" : "bad",
                      result.ok ? `${row.name} can see household playback.` : result.playback?.message || "Playback access failed.",
                    );
                  }).catch((error: Error) => setNote(`playback:${row.connectionId}`, "bad", error.message))}
                >
                  Test playback access
                </button>
                <ActionSlot notes={notes} id={`playback:${row.connectionId}`} />
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={row.protectNodes}
                    onChange={(event) => void savePlaybackConnection(row.connectionId, { protectNodes: event.target.checked })}
                  />
                  {PLAYBACK_PRIORITY_LABEL}
                  <Tip label={PLAYBACK_PRIORITY_LABEL}>{`${PLAYBACK_PRIORITY_HELP} ${PLAYBACK_NODE_HELP}`}</Tip>
                </label>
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
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={row.protectReplacement}
                    onChange={(event) => void savePlaybackConnection(row.connectionId, { protectReplacement: event.target.checked })}
                  />
                  {PLAYBACK_REPLACEMENT_LABEL}
                </label>
                <div>
                  <div className="flex items-center gap-1 text-sm font-medium text-muted">
                    {PLAYBACK_COVERAGE_LABEL}
                    <Tip label={PLAYBACK_COVERAGE_LABEL}>{PLAYBACK_COVERAGE_HELP}</Tip>
                  </div>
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
              </div>
            );
          })}
          <button
            className="btn-secondary"
            type="button"
            onClick={() => {
              if (!window.confirm(PLAYBACK_HISTORY_CONFIRM)) return;
              void api.clearPlaybackHistory().then(() => {
                setNote("playback-history", "ok", PLAYBACK_HISTORY_CLEARED);
              }).catch((error: Error) => setNote("playback-history", "bad", error.message));
            }}
          >
            Clear viewing history
          </button>
          <ActionSlot notes={notes} id="playback-history" />
        </div>
      )}
      <div id="webhooks" className="glass scroll-mt-24 space-y-4 p-5">
        <h2 className="flex items-center gap-1 font-semibold">
          Radarr and Sonarr webhooks
          <Tip label="Radarr and Sonarr webhooks">Polisharr can learn about a finished download as soon as Radarr or Sonarr imports it, instead of waiting for the next 15-minute sync. The webhook itself does not start an encode. Turn on Queue new Arr imports automatically if you want a matching suggestion queued as a sidecar.</Tip>
        </h2>
        <p className="flex flex-wrap items-center gap-1 text-sm">
          URL: <code>{typeof window !== "undefined" ? `${window.location.origin}/api/hooks/arr` : "/api/hooks/arr"}</code>
          <Tip label="Webhook URL">On the Arr Docker network use http://polisharr:7373/api/hooks/arr. In Connect, enable On Import, On Upgrade, and On Rename. Paste the token as header X-Api-Key, or as the Connect password. A query apikey works if the form only has a URL; that puts the token in access logs.</Tip>
        </p>
        {webhookToken ? (
          <SecretOnce
            label="Token (shown once)"
            value={webhookToken}
            onCopied={() => setNote("webhooks", "ok", "Webhook token copied.")}
            onFailed={() => setNote("webhooks", "bad", "Copy failed. Select the token and copy it yourself.")}
          />
        ) : (
          <p className="help">{data.hasWebhookToken ? "A token is saved. Generate a new one to replace it." : "No token yet. Generate one before you add the Connect webhook."}</p>
        )}
        <button
          className="btn"
          type="button"
          onClick={() =>
            void api.mintWebhookToken().then((result) => {
              setWebhookToken(result.token);
              load();
              setNote("webhooks", "ok", "Webhook token generated. Copy it now; Polisharr will not show it again.");
            }).catch((e: Error) => setNote("webhooks", "bad", e.message))
          }
        >
          {data.hasWebhookToken ? "Rotate webhook token" : "Generate webhook token"}
        </button>
        <ActionSlot notes={notes} id="webhooks" />
      </div>
      <div id="widget" className="glass scroll-mt-24 space-y-4 p-5">
        <h2 className="flex items-center gap-1 font-semibold">
          Homepage widget
          <Tip label="Homepage widget">Homepage can poll Polisharr for running title, queued, review, suggestions, and errors. The key is shown once.</Tip>
        </h2>
        {widgetKey ? (
          <SecretOnce
            label="Key (shown once)"
            value={widgetKey}
            onCopied={() => setNote("widget", "ok", "Widget key copied.")}
            onFailed={() => setNote("widget", "bad", "Copy failed. Select the key and copy it yourself.")}
          />
        ) : (
          <p className="help">{data.hasWidgetKey ? "A widget key is saved. Generate a new one to replace it." : "No widget key yet. Generate one before you add the Homepage tile."}</p>
        )}
        <button
          className="btn"
          type="button"
          onClick={() =>
            void api.mintWidgetKey().then((result) => {
              setWidgetKey(result.key);
              load();
              setNote("widget", "ok", "Widget key generated. Copy it now; Polisharr will not show it again.");
            }).catch((e: Error) => setNote("widget", "bad", e.message))
          }
        >
          {data.hasWidgetKey ? "Rotate widget key" : "Generate widget key"}
        </button>
        <ActionSlot notes={notes} id="widget" />
      </div>
      <div id="agent" className="glass scroll-mt-24 space-y-4 p-5">
        <h2 className="flex items-center gap-1 font-semibold">
          AI agent access
          <Tip label="AI agent access">An agent token (MCP) lets an assistant on this network search the library and queue sidecar encodes. Keep still needs the word KEEP. Point the agent at the master URL path /mcp. GPU workers do not serve MCP. Discard needs the word DISCARD.</Tip>
        </h2>
        {mcpToken ? (
          <SecretOnce
            label="Token (shown once)"
            value={mcpToken}
            onCopied={() => setNote("agent", "ok", "MCP token copied.")}
            onFailed={() => setNote("agent", "bad", "Copy failed. Select the token and copy it yourself.")}
          />
        ) : (
          <p className="help">{data.hasMcpToken ? "An MCP token is saved. Generate a new one to replace it." : "No MCP token yet. Generate one before an agent can connect."}</p>
        )}
        <button
          className="btn"
          type="button"
          onClick={() =>
            void api.mintMcpToken().then((result) => {
              setMcpToken(result.token);
              load();
              setNote("agent", "ok", "MCP token generated. Copy it now; Polisharr will not show it again.");
            }).catch((e: Error) => setNote("agent", "bad", e.message))
          }
        >
          {data.hasMcpToken ? "Rotate MCP token" : "Generate MCP token"}
        </button>
        <ActionSlot notes={notes} id="agent" />
      </div>
      </div>
    </section>
  );
}

function Field({ label, tip, children }: { label: string; tip?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1.5 text-sm">
      <span className="flex items-center gap-1 font-medium text-muted">
        {label}
        {tip ? <Tip label={label}>{tip}</Tip> : null}
      </span>
      {children}
    </label>
  );
}

function SecretOnce({
  label,
  value,
  onCopied,
  onFailed,
}: {
  label: string;
  value: string;
  onCopied: () => void;
  onFailed: () => void;
}) {
  return (
    <div className="space-y-1.5 text-sm">
      <div className="font-medium text-muted">{label}</div>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <code className="min-w-0 flex-1 break-all rounded-md border border-ink/15 bg-canvas px-3 py-2 text-xs text-ink">{value}</code>
        <button
          className="btn-secondary h-10 shrink-0"
          type="button"
          onClick={() => void navigator.clipboard.writeText(value).then(onCopied).catch(onFailed)}
        >
          Copy
        </button>
      </div>
    </div>
  );
}
