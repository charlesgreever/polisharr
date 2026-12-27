import { Navigate, Route, Routes } from "react-router-dom";
import { lazy, Suspense, useEffect, useState, type ComponentType } from "react";
import { api, prefetchPageData, warmAllSections, type FirstRun } from "./api";
import { Shell } from "./components/Shell";
import { ErrorsPage } from "./pages/Errors";
import { HistoryPage } from "./pages/History";
import { HomePage } from "./pages/Home";
import { LoginPage } from "./pages/Login";
import { MoviesPage } from "./pages/Movies";
import { OgImagePage } from "./pages/OgImage";
import { PlaybackPage } from "./pages/Playback";
import { QueuePage } from "./pages/Queue";
import { ReviewPage } from "./pages/Review";
import { SeriesPage } from "./pages/Series";
import { SettingsPage } from "./pages/Settings";
import { SetupPage } from "./pages/Setup";
import { SuggestionsPage } from "./pages/Suggestions";
import { WorkerPage } from "./pages/Worker";

function preparePage(path: string) {
  prefetchPageData(path);
}

function lazyPage<Props extends object>(load: () => Promise<{ default: ComponentType<Props> }>) {
  return lazy(() => load().catch(() => ({ default: PageUnavailable })));
}

function PageUnavailable() {
  return <div className="empty" role="alert">Polisharr could not load this page.{" "}
    <button type="button" className="btn-secondary" onClick={() => window.location.reload()}>Reload</button>
  </div>;
}

const loadTitle = () => import("./pages/Title").then(({ TitlePage }) => ({ default: TitlePage }));
const TitlePage = lazyPage(loadTitle);

export function App() {
  const ogImage = window.location.pathname === "/og-image";
  const [auth, setAuth] = useState<{ authenticated: boolean; firstRun: FirstRun; version?: string; role?: "standalone" | "master" | "worker" } | null>(null);

  useEffect(() => {
    if (ogImage) return;
    void api.status().then(setAuth).catch(() => setAuth({ authenticated: false, firstRun: emptyFirst() }));
  }, [ogImage]);

  const ready = Boolean(auth && auth.role !== "worker" && auth.firstRun.hasAdmin && auth.authenticated && auth.firstRun.complete);
  useEffect(() => {
    if (!ready) return;
    // Warm every top-level section and the detail chunk on idle so section switches paint in one frame.
    const cancelWarm = warmAllSections();
    void loadTitle().catch(() => undefined);
    return cancelWarm;
  }, [ready]);

  if (ogImage) return <OgImagePage />;

  if (!auth) {
    return <main className="auth-page" />;
  }
  if (auth.role === "worker") {
    return <WorkerPage />;
  }

  const signedOut = !auth.firstRun.hasAdmin || !auth.authenticated;
  if (signedOut) {
    const firstRun = auth?.firstRun ?? { hasAdmin: true, languageConfirmed: false, hasReviewPath: false, hasArr: false, complete: false };
    return (
      <Routes>
        <Route path="/login" element={<LoginPage firstRun={firstRun} />} />
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    );
  }
  if (!auth.firstRun.complete) {
    return <SetupPage firstRun={auth.firstRun} onReady={() => void api.status().then(setAuth)} />;
  }

  return (
    <Shell version={auth.version} onIntent={preparePage}>
      <Suspense fallback={<p className="empty" role="status">Loading page…</p>}>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/movies" element={<MoviesPage />} />
          <Route path="/movies/:id" element={<TitlePage />} />
          <Route path="/series" element={<SeriesPage />} />
          <Route path="/series/episodes/:id" element={<TitlePage />} />
          <Route path="/suggestions" element={<SuggestionsPage />} />
          <Route path="/queue" element={<QueuePage />} />
          <Route path="/review" element={<ReviewPage />} />
          <Route path="/playback" element={<PlaybackPage />} />
          <Route path="/errors" element={<ErrorsPage />} />
          <Route path="/history" element={<HistoryPage />} />
          <Route path="/settings" element={<SettingsPage firstRun={auth.firstRun} onChange={() => void api.status().then(setAuth)} />} />
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </Shell>
  );
}

function emptyFirst(): FirstRun {
  return { hasAdmin: false, languageConfirmed: false, hasReviewPath: false, hasArr: false, complete: false };
}
