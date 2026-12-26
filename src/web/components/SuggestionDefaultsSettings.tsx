import type { ReactNode } from "react";
import type { ImportWriteMode, SettingsPayload } from "../api";
import { FIELD_CONTROL, transcodeBelowTargetLabel } from "../settings-copy";
import { SettingRow, SettingSwitch, SettingsActions } from "./SettingRow";

type SuggestionDefaults = SettingsPayload["suggestionDefaults"];

export function SuggestionDefaultsSettings({
  value,
  writeMode,
  defaultWriteMode,
  onChange,
  onWriteModeChange,
  onSave,
  movieVideoTarget = "hevc",
  tvVideoTarget = "hevc",
  status = null,
  onReset,
  busy,
}: {
  value: SuggestionDefaults;
  writeMode: ImportWriteMode;
  defaultWriteMode?: SettingsPayload["writeMode"];
  onChange: (value: SuggestionDefaults) => void;
  onWriteModeChange: (mode: ImportWriteMode) => void;
  onSave: () => void;
  movieVideoTarget?: "hevc" | "av1";
  tvVideoTarget?: "hevc" | "av1";
  status?: ReactNode;
  onReset?: () => void;
  busy?: boolean;
}) {
  const replaces = writeMode === "direct" || (writeMode === "follow" && defaultWriteMode === "direct");
  const toggle = (field: keyof SuggestionDefaults, label: string, help: string) => (
    <SettingSwitch
      name={field}
      label={label}
      help={help}
      value={value[field]}
      onChange={(checked) => onChange({ ...value, [field]: checked })}
    />
  );

  return (
    <>
      <div className="prefs-block">
        <h3>Automatic Imports</h3>
        {toggle(
          "queueNewImports",
          "Queue new imports automatically",
          "Apply these rules to new or upgraded files from Radarr and Sonarr. This leaves your existing library out of the queue.",
        )}
        <SettingRow
          name="finish"
          label="How those imports finish"
          help={
            value.queueNewImports
              ? "Jobs already in Queue keep the choice they were queued with."
              : "Turn on automatic queuing to change this choice. Jobs already in Queue keep the choice they were queued with."
          }
        >
          <select
            className={FIELD_CONTROL}
            value={writeMode}
            disabled={!value.queueNewImports}
            onChange={(event) => {
              const next = event.target.value;
              if (next === "sidecar" || next === "follow" || next === "direct") onWriteModeChange(next);
            }}
          >
            <option value="sidecar">Sidecar for Review</option>
            <option value="follow">Use Write finished files</option>
            <option value="direct">Direct write</option>
          </select>
        </SettingRow>
        {value.queueNewImports && (
          <p className={replaces ? "setting-caution" : "setting-context"}>
            {writeMode === "sidecar" ? (
              "You get a separate copy in Review. Choose Keep to replace the original or Discard to remove the copy."
            ) : writeMode === "follow" ? (
              <>
                Polisharr checks Write finished files when each import starts.{" "}
                {replaces
                  ? "The current setting replaces originals after the integrity check."
                  : "The current setting sends a copy to Review."}
              </>
            ) : (
              "Direct write replaces the library file after the integrity check."
            )}
          </p>
        )}
        <details className="setting-more">
          <summary>When will an import start?</summary>
          <p>
            Polisharr queues a new or upgraded import as soon as inspection finishes. It checks the file&apos;s content hash so a
            post-import timestamp update does not cancel the job.
          </p>
          <p>
            Keep replaces the original. It does not queue that file again. A later upgrade from Radarr or Sonarr can still queue that
            file.
          </p>
        </details>
      </div>
      <div className="prefs-block">
        <h3>Audio &amp; Subtitles</h3>
        {toggle(
          "removeNonPreferredAudio",
          "Remove non-preferred audio tracks",
          "Suggest dropping audio in other languages. Polisharr keeps at least one main soundtrack when available.",
        )}
        {toggle(
          "removeCommentary",
          "Remove commentary tracks",
          "Remove audio marked as commentary from suggested copies and automatic imports. Polisharr keeps the only soundtrack.",
        )}
        {toggle("removeNonPreferredSubtitles", "Remove non-preferred subtitles", "Suggest removing subtitles in other languages.")}
        {toggle(
          "addStereo",
          "Add stereo from surround audio",
          "Add AAC stereo for each preferred language that has surround sound and no main stereo track. Keep the original mix. Commentary never counts as stereo.",
        )}
        {toggle(
          "identifyUnknownLanguages",
          "Identify unknown languages",
          "Check untagged audio and subtitles on new imports and files that already need changes. Polisharr tags the finished copy when confidence reaches 75%. A file with no other changes keeps its current tags until a new copy arrives.",
        )}
        {toggle(
          "searchPreferredLanguage",
          "Search for preferred audio",
          "Offer a Radarr or Sonarr search when the only soundtrack is in another language. Confirming the search removes the current file.",
        )}
      </div>
      <div className="prefs-block">
        <h3>Video &amp; File Format</h3>
        {toggle(
          "transcodeToSizeCap",
          "Transcode files over their size cap",
          "Suggest a smaller video when the file exceeds its limit in GB per hour.",
        )}
        {toggle(
          "transcodeBelowHevc",
          transcodeBelowTargetLabel(movieVideoTarget, tvVideoTarget),
          "Include older formats even under the size cap. Episodes use the TV target. An AV1 target also includes HEVC video.",
        )}
        {toggle("convertMp4ToMkv", "Convert MP4 to MKV", "Move MP4 tracks into an MKV file. This step keeps the video quality.")}
        {toggle("convertIsoToMkv", "Convert ISO to MKV", "Suggest an MKV copy of the main title on a disc image.")}
      </div>
      <SettingsActions onSave={onSave} label="Save suggestion defaults" onReset={onReset} busy={busy} status={status} />
    </>
  );
}
