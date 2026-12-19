import { Navigate, Route, Routes } from "react-router-dom";
import { lazy, Suspense, useEffect, useState } from "react";
import { api, type FirstRun } from "./api";
import { Shell } from "./components/Shell";
import { HomePage } from "./pages/Home";
import { MoviesPage } from "./pages/Movies";
import { SeriesPage } from "./pages/Series";
import { SuggestionsPage } from "./pages/Suggestions";
import { QueuePage } from "./pages/Queue";
import { ReviewPage } from "./pages/Review";
import { ErrorsPage } from "./pages/Errors";
import { HistoryPage } from "./pages/History";
import { SettingsPage } from "./pages/Settings";
import { PlaybackPage } from "./pages/Playback";
import { LoginPage } from "./pages/Login";
import { SetupPage } from "./pages/Setup";
import { WorkerPage } from "./pages/Worker";
import { OgImagePage } from "./pages/OgImage";

const TitlePage = lazy(() => import("./pages/Title").then(({ TitlePage }) => ({ default: TitlePage })));

function TitleRoute() {
  return (
    <Suspense fallback={<p className="empty" role="status">Loading file details…</p>}>
      <TitlePage />
    </Suspense>
  );
}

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
    <Shell version={auth.version}>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/movies" element={<MoviesPage />} />
        <Route path="/movies/:id" element={<TitleRoute />} />
        <Route path="/series" element={<SeriesPage />} />
        <Route path="/series/episodes/:id" element={<TitleRoute />} />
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
    </Shell>
  );
}

function emptyFirst(): FirstRun {
  return { hasAdmin: false, languageConfirmed: false, hasReviewPath: false, hasArr: false, complete: false };
}
