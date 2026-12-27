import { pollWhileVisible } from "../poll";
import { Link, NavLink, useLocation } from "react-router-dom";
import { useEffect, useRef, useState } from "react";
import { api, type InspectState, type WorkSnapshot } from "../api";
import { readCached, samePayload } from "../cache";
import { inspectBannerView } from "../inspect-banner";
import { emptyWorkSnapshot, headerWorkLine, navBadgeCount } from "../nav-work";
import { buildReportIssueUrl, type ReportKind } from "../reportIssue";
import { Button } from "./controls";
import { Icons } from "./icons";
import { Tip } from "./ui";
import { LibrarySearch } from "./Search";
import { ThemeToggle } from "./ThemeToggle";

const NAV = [
  { to: "/", label: "Home", icon: Icons.home },
  { to: "/movies", label: "Movies", icon: Icons.movies },
  { to: "/series", label: "Series", icon: Icons.series },
  { to: "/suggestions", label: "Suggestions", icon: Icons.suggestions },
  { to: "/queue", label: "Queue", icon: Icons.queue },
  { to: "/review", label: "Review", icon: Icons.review },
  { to: "/playback", label: "Playback", icon: Icons.playback },
  { to: "/errors", label: "Errors", icon: Icons.errors },
  { to: "/history", label: "History", icon: Icons.history },
  { to: "/settings", label: "Settings", icon: Icons.settings },
];

export function Shell({ children, version, onIntent }: {
  children: React.ReactNode; version?: string; onIntent?: (path: string) => void;
}) {
  const [inspect, setInspect] = useState<InspectState | null>(() => readCached<InspectState>("/api/inspect/status") ?? null);
  const [work, setWork] = useState<WorkSnapshot>(() => readCached<WorkSnapshot>("/api/work") ?? emptyWorkSnapshot());
  const [dismissedFailed, setDismissedFailed] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    void api.refresh().catch(() => undefined);
  }, []);

  useEffect(() => pollWhileVisible(4000, async (signal) => {
    const [inspection, snapshot] = await Promise.allSettled([api.inspect(signal), api.work(signal)]);
    if (signal.aborted) return;
    if (inspection.status === "fulfilled") {
      setInspect((previous) => (samePayload(previous, inspection.value) ? previous : inspection.value));
    }
    if (snapshot.status === "fulfilled") {
      setWork((previous) => (samePayload(previous, snapshot.value) ? previous : snapshot.value));
    }
  }), []);

  useEffect(() => {
    if (!sidebarOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSidebarOpen(false);
        menuBtnRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sidebarOpen]);

  const banner = inspectBannerView(inspect, dismissedFailed);
  const inspecting = banner.inspecting;

  return (
    <div className="flex h-screen overflow-hidden bg-canvas">
      {sidebarOpen && (
        <button
          type="button"
          className="fixed inset-0 z-40 bg-gray-900/50 lg:hidden"
          aria-label="Close menu"
          onClick={() => {
            setSidebarOpen(false);
            menuBtnRef.current?.focus();
          }}
        />
      )}
      <aside
        className={`fixed top-0 left-0 z-50 flex h-screen w-60 flex-col border-r border-gray-200 bg-white duration-300 motion-reduce:transition-none lg:static lg:translate-x-0 dark:border-gray-800 dark:bg-gray-dark ${
          sidebarOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="flex items-center gap-3 px-5 py-4">
          <b className="grid h-8 w-8 place-items-center rounded-lg bg-ink text-sm font-semibold text-canvas">P</b>
          <div className="min-w-0">
            <strong className="block text-base font-semibold tracking-tight text-ink">Polisharr</strong>
            {version && <span className="text-xs font-medium text-muted">{version}</span>}
          </div>
        </div>
        <nav className="app-nav flex flex-col gap-0.5 overflow-y-auto px-3 pb-6">
          <h2 className="sr-only">Menu</h2>
          {NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              onPointerEnter={() => onIntent?.(item.to)}
              onPointerDown={() => onIntent?.(item.to)}
              onFocus={() => onIntent?.(item.to)}
              end={item.to === "/"}
              onClick={() => setSidebarOpen(false)}
              className={({ isActive }) =>
                `flex min-h-10 items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium ${
                  isActive
                    ? "bg-[var(--sidebar-accent)] text-ink"
                    : "text-gray-700 hover:bg-gray-100 hover:text-gray-700 dark:text-gray-300 dark:hover:bg-white/5 dark:hover:text-gray-300"
                }`
              }
            >
              {item.icon()}
              <span>{item.label}</span>
              {navBadgeCount(item.to, work) != null && (
                <span className="ml-auto rounded-md border border-gray-200 bg-canvas px-1.5 py-0.5 text-xs font-medium tabular-nums text-muted dark:border-gray-700">{navBadgeCount(item.to, work)}</span>
              )}
            </NavLink>
          ))}
        </nav>
      </aside>
      <div className="relative flex flex-1 flex-col overflow-x-hidden overflow-y-auto">
        <header className="sticky top-0 z-30 flex items-center gap-3 border-b border-gray-200 bg-white px-4 py-3 md:px-6 dark:border-gray-800 dark:bg-gray-dark">
          <button
            ref={menuBtnRef}
            type="button"
            className="inline-flex h-11 w-11 items-center justify-center rounded-lg border border-gray-200 text-gray-500 lg:hidden dark:border-gray-800 dark:text-gray-400"
            aria-label="Open menu"
            aria-expanded={sidebarOpen}
            onClick={() => setSidebarOpen(true)}
          >
            {Icons.menu()}
          </button>
          <LibrarySearch />
          <div className="hidden max-w-[28%] shrink-0 truncate font-mono text-xs text-gray-500 dark:text-gray-400 md:block">
            {headerWorkLine(inspecting, inspect?.pending ?? 0, work.runningTitle, work.nodes)}
          </div>
          <ThemeToggle />
          <ReportBug inspect={inspect} version={version} />
        </header>
        {inspecting && (
          <div className="inspect-banner mx-4 mt-4 md:mx-6">
            Movie and series lists are ready. Inspecting leftover files. {banner.pending} left.
            {banner.failed > 0 ? ` ${banner.failed} files could not be read.` : ""}
          </div>
        )}
        {banner.showFailed && (
          <div className="inspect-banner mx-4 mt-4 flex flex-wrap items-center justify-between gap-2 md:mx-6">
            <span>
              {banner.failed} files could not be probed.{" "}
              <Link className="font-medium text-brand-500 hover:text-brand-600" to="/errors">Open Errors</Link>
            </span>
            <Button variant="outline" onClick={() => setDismissedFailed(true)}>Dismiss</Button>
          </div>
        )}
        <main className="mx-auto w-full max-w-screen-2xl p-4 md:p-6">{children}</main>
      </div>
    </div>
  );
}

function ReportBug({ inspect, version }: { inspect: InspectState | null; version?: string }) {
  const location = useLocation();
  const [busy, setBusy] = useState(false);

  async function report(kind: ReportKind) {
    setBusy(true);
    try {
      const jobs = await api.jobs();
      const running = jobs.items.find((job) => job.status === "running") ?? null;
      window.open(
        buildReportIssueUrl(kind, { route: location.pathname, inspect, running, version }),
        "_blank",
        "noopener,noreferrer",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="report-controls flex shrink-0 items-center gap-1">
      <Button variant="outline" aria-label="Report a bug" onClick={() => void report("bug")} disabled={busy}>
        <span className="sm:hidden">{Icons.bug()}</span><span className="hidden sm:inline">Bug</span>
      </Button>
      <Button variant="outline" aria-label="Change request" onClick={() => void report("change")} disabled={busy}>
        <span className="sm:hidden">{Icons.suggestions()}</span><span className="hidden sm:inline">Change request</span>
      </Button>
    </div>
  );
}

export function PageHead({ title, tip, children }: { title: string; tip?: string; children?: React.ReactNode }) {
  return (
    <div className="page-heading">
      <div className="flex items-center gap-2">
        <div>
          <p className="eyebrow">POLISHARR</p>
          <h1>{title}</h1>
        </div>
        {tip ? <Tip label={title}>{tip}</Tip> : null}
      </div>
      {children}
    </div>
  );
}
