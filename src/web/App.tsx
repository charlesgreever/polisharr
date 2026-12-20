import { Navigate, Route, Routes } from "react-router-dom";
import { lazy, Suspense, useEffect, useState, type ComponentType } from "react";
import { api, prefetchPageData, type FirstRun } from "./api";
import { Shell } from "./components/Shell";
import { HomePage } from "./pages/Home";
import { LoginPage } from "./pages/Login";
import { SetupPage } from "./pages/Setup";
import { WorkerPage } from "./pages/Worker";
import { OgImagePage } from "./pages/OgImage";

const pages = {
  "/movies": () => import("./pages/Movies").then((page) => ({ default: page.MoviesPage })),
  "/series": () => import("./pages/Series").then((page) => ({ default: page.SeriesPage })),
  "/suggestions": () => import("./pages/Suggestions").then((page) => ({ default: page.SuggestionsPage })),
  "/queue": () => import("./pages/Queue").then((page) => ({ default: page.QueuePage })),
  "/review": () => import("./pages/Review").then((page) => ({ default: page.ReviewPage })),
  "/playback": () => import("./pages/Playback").then((page) => ({ default: page.PlaybackPage })),
  "/errors": () => import("./pages/Errors").then((page) => ({ default: page.ErrorsPage })),
  "/history": () => import("./pages/History").then((page) => ({ default: page.HistoryPage })),
  "/settings": () => import("./pages/Settings").then((page) => ({ default: page.SettingsPage })),
};

const preloads = new Map<string, () => Promise<unknown>>(Object.entries(pages));

function preparePage(path: string) {
  // The route handles any load failure when the operator opens the page.
  void preloads.get(path)?.().catch(() => undefined);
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

const MoviesPage = lazyPage(pages["/movies"]);
const SeriesPage = lazyPage(pages["/series"]);
const SuggestionsPage = lazyPage(pages["/suggestions"]);
const QueuePage = lazyPage(pages["/queue"]);
const ReviewPage = lazyPage(pages["/review"]);
const PlaybackPage = lazyPage(pages["/playback"]);
const ErrorsPage = lazyPage(pages["/errors"]);
const HistoryPage = lazyPage(pages["/history"]);
const SettingsPage = lazyPage(pages["/settings"]);
const loadTitle = () => import("./pages/Title").then(({ TitlePage }) => ({ default: TitlePage }));
const TitlePage = lazyPage(loadTitle);

export function App() {
  const ogImage = window.location.pathname === "/og-image";
  const [auth, setAuth] = useState<{ authenticated: boolean; firstRun: FirstRun; version?: string; role?: "standalone" | "master" | "worker" } | null>(null);

  useEffect(() => {
    if (ogImage) return;
    void api.status().then(setAuth).catch(() => setAuth({ authenticated: false, firstRun: emptyFirst() }));
  }, [ogImage]);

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
