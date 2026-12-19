import { useEffect, useId, useRef, type ReactNode } from "react";
import { formatSize } from "../api";
import { Icons } from "./icons";

function amount(bytes: number) {
  return bytes > 0 && bytes < 1024 ** 2 ? "<1 MB" : formatSize(bytes);
}

export function SizeComparison({ before, after, estimate = false, fallback }: {
  before: number | null;
  after: number | null;
  estimate?: boolean;
  fallback?: string;
}) {
  const delta = before != null && after != null ? before - after : null;
  const largest = Math.max(before ?? 0, after ?? 0, 1);
  const percent = before && delta ? Math.round(Math.abs(delta) / before * 100) || "<1" : null;
  const tone = delta ? delta > 0 ? "good" : "warn" : "neutral";
  function bar(label: string, size: number | null) {
    return (
      <div className="file-meter">
        <span>{label}</span>
        <i aria-hidden="true">{size != null && <i style={{ width: `${size / largest * 100}%` }} />}</i>
        <span>{size == null ? "Unknown" : amount(size)}</span>
      </div>
    );
  }
  return (
    <div className={`file-sizes state-${tone}`}>
      {delta != null && (
        <strong>{delta === 0 ? "Same size" : <>
          {amount(Math.abs(delta))} {delta > 0 ? "smaller" : "larger"}{percent && ` · ${percent}%`}
        </>}</strong>
      )}
      {bar("Original", before)}
      {after != null ? bar(estimate ? "Estimate" : "Finished", after) : <small>{fallback || "Finished size unavailable"}</small>}
    </div>
  );
}

export function LoadedSelection({ total, count, disabled, label, onChange, children }: {
  total: number;
  count: number;
  disabled: boolean;
  label: string;
  onChange: (checked: boolean) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = count > 0 && count < total;
  }, [count, total]);
  return (
    <label className="loaded-selection">
      <input type="checkbox" ref={ref} aria-label={label} disabled={disabled || !total}
        checked={total > 0 && count === total} onChange={(e) => onChange(e.target.checked)} />
      <span>{children}</span>
    </label>
  );
}

export function DetailToggle({ open, title, onClick, children }: {
  open: boolean; title: string; onClick: () => void; children: string;
}) {
  return (
    <button className="detail-toggle" type="button" onClick={onClick} aria-expanded={open}
      aria-label={`${open ? "Hide" : "Show"} ${children.toLowerCase()} for ${title}`}>
      {children}{open ? Icons.up() : Icons.down()}
    </button>
  );
}

export function ConfirmAll({ action, title, onCancel, onConfirm, children }: {
  action: string;
  title: string;
  onCancel: () => void;
  onConfirm: () => void;
  children: ReactNode;
}) {
  const first = useRef<HTMLButtonElement>(null);
  const last = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    const previous = document.activeElement;
    first.current?.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, []);
  return (
    <div className="modal-scrim" role="presentation" onClick={onCancel}>
      <div className="modal-card glass space-y-3 p-5" role="dialog" aria-labelledby={id}
        aria-modal="true" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
          if (e.key === "Tab") {
            e.preventDefault();
            (document.activeElement === first.current ? last : first).current?.focus();
          }
        }}>
        <h2 id={id} className="text-base font-semibold text-ink">{title}</h2>
        <p className="m-0 text-sm leading-5 text-muted">{children}</p>
        <div className="button-row justify-end pt-3">
          <button ref={first} className="btn-secondary" type="button" onClick={onCancel}>Cancel</button>
          <button ref={last} className="btn" type="button" onClick={onConfirm}>{action}</button>
        </div>
      </div>
    </div>
  );
}
