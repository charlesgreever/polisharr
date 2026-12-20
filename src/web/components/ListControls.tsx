import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Icons } from "./icons";

export const Poster = memo(function Poster({ itemId, series }: { itemId?: string | null; series?: boolean }) {
  const [failed, setFailed] = useState<string>();
  return (
    <span className="poster" aria-hidden="true">
      {itemId && failed !== itemId
        ? <img src={`/api/library/${encodeURIComponent(itemId)}/poster`} loading="lazy" decoding="async" alt="" onError={() => setFailed(itemId)} />
        : series ? Icons.series() : Icons.film()}
    </span>
  );
});

export function ActionMenu({ label, children }: { label: string; children: ReactNode }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const element = menu.current;
    if (!element || !open) return;
    const panel = element.querySelector(".action-menu-panel");
    const height = panel?.getBoundingClientRect().height ?? 0;
    const { top, bottom } = element.getBoundingClientRect();
    element.toggleAttribute("data-above", bottom + height + 10 > window.innerHeight && top > height + 80);
    function dismiss(event: PointerEvent) {
      if (element && event.target instanceof Node && !element.contains(event.target)) element.open = false;
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  return (
    <details className="action-menu" ref={menu}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.currentTarget.open = false;
        event.currentTarget.querySelector("summary")?.focus();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}>
      <summary aria-label={label} title={label}>{Icons.more({ strokeWidth: 3 })}</summary>
      <div className="action-menu-panel" onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("button") && menu.current) {
          menu.current.open = false;
          menu.current.querySelector("summary")?.focus();
        }
      }}>
        {children}
      </div>
    </details>
  );
}

export function StateLabel({ tone = "neutral", children }: {
  tone?: "good" | "warn" | "bad" | "neutral" | "accent";
  children: ReactNode;
}) {
  return <span className={`state-label state-${tone}`}>{children}</span>;
}
