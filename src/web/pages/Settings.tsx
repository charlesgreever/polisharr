import "../settings.css";
import { pollWhileVisible } from "../poll";
import { Fragment, memo, useCallback, useEffect, useState, type ReactNode } from "react";
import { PreferredLanguages } from "../components/PreferredLanguages";
import { api, type ClusterNode, type FirstRun, type Hardware, type NodesPayload, type PlaybackSettingsPayload } from "../api";
import { readCached, samePayload } from "../cache";
import { Link } from "react-router-dom";
import { useSettingsForm } from "../use-settings-form";
import { Icons } from "../components/icons";
import { SettingsLayout, useSettingsSection } from "../components/SettingsNavigation";
import { ActionSlot, Field, SettingRow, SettingSwitch, SettingsActions } from "../components/SettingRow";
import { EncodeSettings } from "../components/EncodeSettings";
import { NotificationSettings } from "../components/NotificationSettings";
import { SuggestionDefaultsSettings } from "../components/SuggestionDefaultsSettings";
import { ConnectionSettings } from "../components/ConnectionSettings";
import { PlaybackSettings } from "../components/PlaybackSettings";
import { NodeSettings } from "../components/NodeSettings";
import { ExclusionSettings } from "../components/ExclusionSettings";
import { SecretControl } from "../components/SecretControl";
import { FIELD_CONTROL, hardwareBackendLabel, SIZE_CAP_GRID } from "../settings-copy";

// Preserve unfinished edits when a section closes, without rendering it on every poll.
const SettingsPanel = memo(function SettingsPanel({ active, children, id }: {
  active: boolean; children: ReactNode; id?: string;
}) {
  const [visited, setVisited] = useState(active);
  if (active && !visited) setVisited(true);
  if (!visited && !active) return null;
  return <div id={id} hidden={!active}>{children}</div>;
}, (previous, next) => !previous.active && !next.active);

export function SettingsPage({ firstRun, onChange }: { firstRun: FirstRun; onChange: () => void }) {
  const section = useSettingsSection();
  const settings = useSettingsForm(onChange);
  const { data, saved, setSaved, error, reload, notes, setNote, edit, dirty, saving, persist, form } = settings;
  const [hardwareError, setHardwareError] = useState("");
  const [nodeError, setNodeError] = useState("");
  const [playbackError, setPlaybackError] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [alertsDirty, setAlertsDirty] = useState(false);
  const [hw, setHw] = useState<Hardware | null>(() => readCached<Hardware>("/api/hardware") ?? null);
  const [nodes, setNodes] = useState<ClusterNode[]>(() => readCached<NodesPayload>("/api/nodes")?.nodes ?? []);
  const [username, setUsername] = useState(() => saved?.username ?? "");
  const [password, setPassword] = useState("");
  const [playback, setPlayback] = useState<PlaybackSettingsPayload | null>(
    () => readCached<PlaybackSettingsPayload>("/api/playback/settings") ?? null,
  );

  const loadPlayback = useCallback(() => {
    setPlaybackError("");
    void api
      .playbackSettings()
      .then((next) => setPlayback((previous) => (samePayload(previous, next) ? previous : next)))
      .catch((cause: Error) => setPlaybackError(cause.message));
  }, []);
  function load() {
    void reload();
    setPlayback(null);
  }
  useEffect(() => {
    setUsername(saved?.username ?? "");
  }, [saved?.username]);
  useEffect(() => {
    if (section === "playback") loadPlayback();
  }, [section, loadPlayback]);
  useEffect(() => {
    if (section !== "encode") return;
    setHardwareError("");
    void api
      .hardware()
      .then((next) => setHw((previous) => (samePayload(previous, next) ? previous : next)))
      .catch(() => setHardwareError("Hardware check failed."));
  }, [section]);
  const needsNodes = section === "nodes" || section === "encode" || section === "playback";
  useEffect(() => {
    if (!needsNodes) return;
    return pollWhileVisible(10000, async (signal) => {
      try {
        const payload = await api.nodes(signal);
        if (signal.aborted) return;
        setNodes((previous) => (samePayload(previous, payload.nodes) ? previous : payload.nodes));
        setNodeError("");
      } catch (cause) {
        if (!signal.aborted) setNodeError(cause instanceof Error ? cause.message : "Could not load encode nodes.");
      }
    });
  }, [needsNodes]);

  async function syncQualityProfiles() {
    if (!data) return;
    setSyncing(true);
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
    } finally {
      setSyncing(false);
    }
  }

  if (!data)
    return error ? (
      <div role="alert" className="form-error">
        {error}{" "}
        <button type="button" className="btn-secondary" onClick={() => void reload()}>
          Retry
        </button>
      </div>
    ) : (
      <p>Loading settings…</p>
    );

  const model = { ...settings, data };
  return (
    <SettingsLayout
      section={section}
      dirty={(key) =>
        key === "account" ? Boolean(password || username !== (saved?.username ?? "")) : key === "alerts" ? alertsDirty : dirty(key)
      }
      setup={
        !firstRun.complete && (
          <div className="setting-caution">
            {Icons.errors()}
            <div>
              <strong>Finish setup</strong>
              {!firstRun.languageConfirmed && (
                <Link className="section-link" to="#language/language">
                  Confirm your language
                </Link>
              )}
              {!firstRun.hasReviewPath && (
                <Link className="section-link" to="#language/folder">
                  Choose a review folder
                </Link>
              )}
              {!firstRun.hasArr && (
                <Link className="section-link" to="#connections">
                  Connect Radarr or Sonarr
                </Link>
              )}
            </div>
          </div>
        )
      }
    >
      {error && (
        <p className="form-error" role="alert">
          {error}{" "}
          <button type="button" onClick={() => void reload()}>
            Retry
          </button>
        </p>
      )}
      {section === "language" && (
        <>
          <div className="prefs-block">
            <h3>Audio &amp; Subtitles</h3>
            <PreferredLanguages preferredLanguage={data.preferredLanguage} additionalLanguages={data.additionalLanguages}
              onChange={(choice) => edit("language", choice)} />
            <SettingSwitch
              name="confirm"
              label="Confirm language for cleanup"
              value={data.languageConfirmed}
              help="Polisharr waits for your confirmation before it can optimize files."
              onChange={(languageConfirmed) => edit("language", { languageConfirmed })}
            />
          </div>
          <div className="prefs-block">
            <h3>Review Copies</h3>
            <SettingRow
              name="folder"
              label="Review folder"
              help="Store finished copies here until you choose Keep or Discard. Pick a folder outside your movie and TV libraries."
            >
              <input
                value={data.reviewPath}
                aria-label="Review folder"
                placeholder="/media/review"
                onChange={(event) => edit("language", { reviewPath: event.target.value })}
              />
            </SettingRow>
            {data.storage?.note && data.reviewPath === saved?.reviewPath && (
              <small className="storage-note">{data.storage.note}</small>
            )}
            <SettingRow
              name="write"
              label="Write finished files"
              help="Saves immediately. Waiting bulk jobs use this choice when they start. A choice made for one title takes priority."
            >
              <select
                aria-label="Write finished files"
                value={data.writeMode ?? "sidecar"}
                disabled={!!saving}
                onChange={(event) => {
                  const writeMode = event.target.value;
                  if (writeMode !== "sidecar" && writeMode !== "direct") return;
                  void persist(
                    "language-write",
                    { writeMode },
                    writeMode === "direct" ? "Direct write saved." : "Finished copies will wait in Review.",
                  );
                }}
              >
                <option value="sidecar">Sidecar for Review (default)</option>
                <option value="direct">Direct write after integrity check</option>
              </select>
            </SettingRow>
            <ActionSlot notes={notes} id="language-write" />
            <div className={data.writeMode === "direct" ? "setting-caution" : "setting-context"}>
              {data.writeMode === "direct" ? Icons.errors() : Icons.review()}
              <div>
                <strong>{data.writeMode === "direct" ? "Automatic replacement" : "You approve each replacement"}</strong>
                <p>
                  {data.writeMode === "direct"
                    ? "Polisharr replaces the original as soon as the new file passes its integrity check. These files skip Review."
                    : "Polisharr leaves your original in place and sends a separate copy to Review. Keep replaces the original. Discard removes the copy."}
                </p>
                <Link to="#suggestions/finish" className="section-link">
                  Check how automatic imports finish {Icons.arrow()}
                </Link>
              </div>
            </div>
          </div>
          <SettingsActions {...form("language")} label="Save settings" status={<ActionSlot notes={notes} id="language" />} />
        </>
      )}
      {section === "suggestions" && (
        <SuggestionDefaultsSettings
          value={data.suggestionDefaults}
          writeMode={data.queueNewImportWriteMode ?? "sidecar"}
          defaultWriteMode={data.writeMode ?? "sidecar"}
          movieVideoTarget={saved?.movieVideoTarget}
          tvVideoTarget={saved?.tvVideoTarget}
          onChange={(suggestionDefaults) => edit("suggestions", { suggestionDefaults })}
          onWriteModeChange={(queueNewImportWriteMode) => edit("suggestions", { queueNewImportWriteMode })}
          {...form("suggestions")}
          status={<ActionSlot notes={notes} id="suggestions" />}
        />
      )}
      {section === "caps" && (
        <>
          <div className="prefs-block" data-setting="limits">
            <h3>Size per Hour</h3>
            <p>Polisharr compares each file with the limit for its format. A two-hour movie at 3 GB per hour has a 6 GB target.</p>
            <div className="cap-grid">
              <span>Format</span>
              {SIZE_CAP_GRID.map(({ heading }) => (
                <span key={heading}>{heading}</span>
              ))}
              {SIZE_CAP_GRID[0].cells.map(({ row }, index) => (
                <Fragment key={row}>
                  <strong>{row}</strong>
                  {SIZE_CAP_GRID.map(({ heading, cells }) => {
                    const key = cells[index].key;
                    const value = data.sizeCaps[key];
                    return (
                      <label key={key}>
                        <input
                          aria-label={`${heading} ${row} GB per hour`}
                          type="number"
                          step="0.1"
                          min="0.1"
                          value={value || ""}
                          onChange={(event) => edit("caps", { sizeCaps: { ...data.sizeCaps, [key]: Number(event.target.value) } })}
                        />
                        <span>GB/h</span>
                        {value > 0 && <small>{((value * 1024) / 60).toFixed(1)} MB/min</small>}
                      </label>
                    );
                  })}
                </Fragment>
              ))}
            </div>
            <Link className="section-link" to="#suggestions/transcodeToSizeCap">
              Check the size rule in Suggestions {Icons.arrow()}
            </Link>
          </div>
          <div className="prefs-block" data-setting="profiles">
            <h3>Quality Profiles</h3>
            <SettingSwitch
              label="Assign a Polisharr profile after encoding"
              help="After an eligible video encode, update the movie in Radarr or the whole series in Sonarr. This never starts a search."
              value={data.profileAutoAssign}
              onChange={(profileAutoAssign) => edit("caps", { profileAutoAssign })}
            />
            <p>
              Sync creates or repairs Polisharr profiles using your saved size caps. Other profiles and global limits stay unchanged.
            </p>
            <button
              className="btn-secondary"
              type="button"
              disabled={dirty("caps") || !!saving || syncing}
              onClick={() => void syncQualityProfiles()}
            >
              {syncing ? "Syncing profiles…" : "Sync quality profiles"}
            </button>
            {dirty("caps") && <small>Save changes before syncing.</small>}
            <ActionSlot notes={notes} id="caps-sync" />
          </div>
          <SettingsActions {...form("caps")} label="Save size caps" status={<ActionSlot notes={notes} id="caps" />} />
        </>
      )}
      {section === "encode" && (
        <EncodeSettings
          data={data}
          hardwareLabel={
            hw
              ? `${hardwareBackendLabel(hw.backend)}${hw.av1 ? ", AV1 encoder listed" : ", AV1 encoder not listed"}`
              : hardwareError || "Checking…"
          }
          av1Available={Boolean(nodes.some((node) => node.online && node.enabled && node.hardware.av1) || hw?.av1)}
          onChange={(patch) => edit("encode", patch)}
          {...form("encode")}
          status={<ActionSlot notes={notes} id="encode" />}
        />
      )}
      <SettingsPanel id="alerts" active={section === "alerts"}>
        <NotificationSettings alerts={data.alerts} onSaved={reload} onDirty={setAlertsDirty} />
      </SettingsPanel>
      {section === "account" && (
        <>
          <div className="prefs-block" data-setting="password">
            <h3>Sign-In Details</h3>
            <p>Use at least eight characters. Polisharr signs you in again after a password change.</p>
            <div className="prefs-pair">
              <Field label="Username">
                <input
                  className={FIELD_CONTROL}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="username"
                />
              </Field>
              <Field label="New password">
                <input
                  className={FIELD_CONTROL}
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="new-password"
                />
              </Field>
            </div>
            <button
              className="btn"
              type="button"
              disabled={!username.trim() || password.length < 8}
              onClick={() =>
                void api
                  .changePassword(username.trim(), password)
                  .then(() => {
                    setPassword("");
                    setSaved((current) => current && { ...current, username: username.trim() });
                    setNote("account", "ok", "Username and password saved.");
                    onChange();
                  })
                  .catch((e: Error) => setNote("account", "bad", e.message))
              }
            >
              Save username and password
            </button>
            <ActionSlot notes={notes} id="account" />
          </div>

          <div className="prefs-block">
            <h3>Network Access</h3>
            <SettingSwitch
              name="local"
              label="Allow local addresses without a password"
              value={data.localAuthBypass}
              disabled={!!saving}
              help="Saves immediately. Anyone connecting from a local address can use Polisharr without signing in. Only enable this on a trusted network."
              onChange={(localAuthBypass) => void persist("local", { localAuthBypass }, "Local access saved.")}
            />
            <ActionSlot notes={notes} id="local" />
          </div>
        </>
      )}
      <SettingsPanel active={section === "nodes"}>
        <NodeSettings model={model} nodes={nodes} setNodes={setNodes} nodeError={nodeError} />
      </SettingsPanel>
      <SettingsPanel active={section === "exclusions"}>
        <ExclusionSettings model={model} />
      </SettingsPanel>
      <SettingsPanel active={section === "connections"}>
        <ConnectionSettings model={model} load={load} onChange={onChange} />
      </SettingsPanel>
      {section === "playback" && (
        <PlaybackSettings
          model={model}
          nodes={nodes}
          playback={playback}
          setPlayback={setPlayback}
          playbackError={playbackError}
          loadPlayback={loadPlayback}
        />
      )}
      <div className="prefs-block" hidden={section !== "webhooks"} data-setting="imports">
        <h3>Notify Polisharr about Imports</h3>
        <p>Radarr and Sonarr can send changes immediately. Otherwise Polisharr checks every 15 minutes.</p>
        <ol>
          <li>
            In Radarr or Sonarr, open Connect and add a webhook. Use this address if the service can reach it.
            <br />
            <code>{window.location.origin}/api/hooks/arr</code>
          </li>
          <li>
            Enable On Import, On Upgrade and On Rename. Send the token in the <code>X-Api-Key</code> header or use it as the Connect
            password.
          </li>
        </ol>
        <p>
          The webhook updates your library.{" "}
          <Link className="section-link" to="#suggestions/queueNewImports">
            Choose whether to queue imports
          </Link>
        </p>
        <SecretControl
          name="webhook token"
          exists={data.hasWebhookToken}
          generate={async () => (await api.mintWebhookToken()).token}
          reload={reload}
        />
      </div>
      <div className="prefs-block" hidden={section !== "widget"} data-setting="homepage">
        <h3>Show Activity in Homepage</h3>
        <p>
          Use this address for a Homepage custom API widget. Send the widget key in the <code>X-Api-Key</code> header.
        </p>
        <code>{window.location.origin}/api/widget</code>
        <p>Homepage can read the running title and job phase, plus counts for Queue, Review, Suggestions and Errors.</p>
        <SecretControl
          name="widget key"
          exists={data.hasWidgetKey}
          generate={async () => (await api.mintWidgetKey()).key}
          reload={reload}
        />
      </div>
      <div className="prefs-block" hidden={section !== "agent"} data-setting="mcp">
        <h3>Connect an Assistant</h3>
        <p>Use this Model Context Protocol (MCP) address on the master server. Workers do not accept agent connections.</p>
        <code>{window.location.origin}/mcp</code>
        <p className="setting-caution">
          Anyone with this token can search the library and queue copies for Review. Replacing or discarding a file requires the
          confirmation word KEEP or DISCARD.
        </p>
        <SecretControl
          name="MCP token"
          exists={data.hasMcpToken}
          generate={async () => (await api.mintMcpToken()).token}
          reload={reload}
        />
      </div>
    </SettingsLayout>
  );
}
