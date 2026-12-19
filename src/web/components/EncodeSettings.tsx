import type { ReactNode } from "react";
import type { SettingsPayload } from "../api";
import { FIELD_CONTROL } from "../settings-copy";
import { SettingRow, SettingSwitch, SettingsActions } from "./SettingRow";

type EncodeSettingsData = Pick<
  SettingsPayload,
  "movieVideoTarget" | "tvVideoTarget" | "concurrency" | "conservativeMode" | "offPeakEnabled" | "offPeakStart" | "offPeakEnd"
>;

function TargetField({
  label,
  value,
  av1Available,
  onChange,
}: {
  label: string;
  value: "hevc" | "av1";
  av1Available: boolean;
  onChange: (target: "hevc" | "av1") => void;
}) {
  return (
    <label className="block space-y-1.5 text-sm">
      <span className="font-medium text-muted">{label}</span>
      <select
        className={FIELD_CONTROL}
        aria-label={`${label} encode target`}
        value={value}
        onChange={(event) => {
          const target = event.target.value;
          if (target === "hevc" || (target === "av1" && av1Available)) onChange(target);
        }}
      >
        <option value="hevc">HEVC</option>
        {av1Available && <option value="av1">AV1</option>}
        {!av1Available && value === "av1" && (
          <option value="av1" disabled>
            AV1 (unavailable)
          </option>
        )}
      </select>
    </label>
  );
}

export function EncodeSettings({
  data,
  hardwareLabel,
  av1Available = true,
  onChange,
  onSave,
  status = null,
  onReset,
  busy,
}: {
  data: EncodeSettingsData;
  hardwareLabel: string;
  av1Available?: boolean;
  onChange: (patch: Partial<EncodeSettingsData>) => void;
  onSave: () => void;
  status?: ReactNode;
  onReset?: () => void;
  busy?: boolean;
}) {
  return (
    <>
      <div className="prefs-block" data-setting="target">
        <h3>Video Format</h3>
        <p>Suggestions use the Movies target or the TV target when changing video. You can override it for one movie or series.</p>
        <p className="hardware-note">Local hardware · {hardwareLabel}</p>
        {!av1Available && <small>AV1 requires a machine with an available AV1 encoder.</small>}
        <div className="prefs-pair">
          <TargetField
            label="Movies"
            value={data.movieVideoTarget}
            av1Available={av1Available}
            onChange={(movieVideoTarget) => onChange({ movieVideoTarget })}
          />
          <TargetField
            label="TV"
            value={data.tvVideoTarget}
            av1Available={av1Available}
            onChange={(tvVideoTarget) => onChange({ tvVideoTarget })}
          />
        </div>
      </div>
      <div className="prefs-block" data-setting="jobs">
        <h3>Local Performance</h3>
        <SettingRow
          label="Concurrent jobs"
          help="How many files this computer can process at once. Start with one if you also use it for playback."
        >
          <input
            aria-label="Concurrent jobs"
            type="number"
            min={1}
            max={16}
            value={data.concurrency || ""}
            onChange={(event) => onChange({ concurrency: Number(event.target.value) })}
          />
        </SettingRow>
        <SettingSwitch
          name="conservative"
          label="Conservative performance mode"
          value={data.conservativeMode}
          help="Uses a lower bitrate for new AAC audio tracks. The number of simultaneous jobs stays the same."
          onChange={(conservativeMode) => onChange({ conservativeMode })}
        />
      </div>
      <div className="prefs-block" data-setting="hours">
        <h3>Off-Peak Hours</h3>
        <SettingSwitch
          label="Hold jobs outside off-peak hours"
          value={data.offPeakEnabled}
          help="Start new jobs only during this window, using the server clock. Jobs already running can finish."
          onChange={(offPeakEnabled) => onChange({ offPeakEnabled })}
        />
        <div className="prefs-pair">
          <label>
            Off-peak start
            <input
              type="time"
              disabled={!data.offPeakEnabled}
              value={data.offPeakStart}
              onChange={(event) => onChange({ offPeakStart: event.target.value })}
            />
          </label>
          <label>
            Off-peak end
            <input
              type="time"
              disabled={!data.offPeakEnabled}
              value={data.offPeakEnd}
              onChange={(event) => onChange({ offPeakEnd: event.target.value })}
            />
          </label>
        </div>
      </div>
      <SettingsActions onSave={onSave} label="Save encode settings" busy={busy} onReset={onReset} status={status} />
    </>
  );
}
