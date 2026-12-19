import { ActionNote } from "./ui";
import type { Note } from "../use-settings-form";
import type { ReactNode } from "react";

export function SettingRow({ name, label, help, children }: { name?: string; label: string; help?: ReactNode; children: ReactNode }) {
  return (
    <label className="setting-row" data-setting={name}>
      <span>
        <strong>{label}</strong>
        {help && <small>{help}</small>}
      </span>
      {children}
    </label>
  );
}

export function SettingSwitch({
  name,
  label,
  help,
  value,
  onChange,
  disabled,
}: {
  name?: string;
  label: string;
  help?: string;
  value: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <SettingRow name={name} label={label} help={help}>
      <input
        className="setting-switch"
        type="checkbox"
        aria-label={label}
        checked={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </SettingRow>
  );
}

export function SettingsActions({
  onSave,
  onReset,
  busy,
  label,
  status,
}: {
  onSave: () => void;
  onReset?: () => void;
  busy?: boolean;
  label: string;
  status?: ReactNode;
}) {
  return (
    <div className="prefs-actions">
      {status}
      <div className="button-row">
        {onReset && (
          <button className="btn-secondary" type="button" disabled={busy} onClick={onReset}>
            Discard changes
          </button>
        )}
        <button className="btn" type="button" disabled={busy} onClick={onSave}>
          {busy ? "Saving…" : label}
        </button>
      </div>
    </div>
  );
}

export function ActionSlot({ notes, id }: { notes: Record<string, Note>; id: string }) {
  const note = notes[id];
  if (!note?.text) return null;
  return <ActionNote tone={note.tone}>{note.text}</ActionNote>;
}

export function Field({ label, tip, children }: { label: string; tip?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1.5 text-sm">
      <span className="flex items-center gap-1 font-medium text-muted">{label}</span>
      {children}
      {tip && <small>{tip}</small>}
    </label>
  );
}
