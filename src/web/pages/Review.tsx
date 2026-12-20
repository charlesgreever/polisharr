import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { Link } from "react-router-dom";
import { isSourceChangedError } from "../../server/review-recovery.ts";
import { api, formatSize, type PreviewStatus, type ReviewRow } from "../api";
import { ConfirmAll, LoadedSelection } from "../components/DecisionControls";
import { Icons } from "../components/icons";
import { StateLabel } from "../components/ListControls";
import { canKeep, ReviewCard, type ReviewAction } from "../components/ReviewCard";
import { PagedListControls } from "../components/PagedListControls";
import { PageHead } from "../components/Shell";
import { Tip } from "../components/ui";
import { FIELD_CONTROL } from "../settings-copy";
import { usePagedList } from "../use-paged-list";
import {
  PREVIEW_KEYBOARD_COPY,
  PREVIEW_LIMITS_COPY,
  PREVIEW_POLL_MS,
  PREVIEW_PRESETS,
  actualIntervalCopy,
  cancelPreviewThen,
  commonDurationMs,
  compareHotkey,
  compareLayout,
  createExclusiveRunner,
  defaultPreviewAudio,
  initialLinkedPlayer,
  previewClipUrl,
  previewRequestBody,
  previewStatusCopy,
  previewTrackOption,
  previewTransformLines,
  previewUiKind,
  reduceLinkedPlayer,
  selectionAfterRemoval,
  type CompareLayout,
  type CompareSide,
  type LinkedPlayerEvent,
  type PreviewPresetId,
  type PreviewSample,
} from "../review-compare";

export function keepAllConfirmCopy(count: number): string {
  const noun = count === 1 ? "file" : "files";
  return `Keep all ${count} ${noun}? This replaces each library file with its new copy.`;
}

export function keepStartedCopy(started: number, skipped: number, waiting = 0): string {
  if (waiting === 0 && skipped === 0) return `Keep started for ${started}.`;
  if (waiting === 0) return `Keep started for ${started}; skipped ${skipped}.`;
  if (started === 0 && skipped === 0) return `Waiting for playback on ${waiting}.`;
  if (skipped === 0) return `Keep started for ${started}; waiting for playback on ${waiting}.`;
  if (started === 0) return `Waiting for playback on ${waiting}; skipped ${skipped}.`;
  return `Keep started for ${started}; waiting for playback on ${waiting}; skipped ${skipped}.`;
}

function selectionSize(chosen: ReviewRow[]) {
  let delta = 0;
  for (const { source, sidecar } of chosen) {
    if (source.sizeBytes == null || sidecar.sizeBytes == null) return "Some sizes unavailable";
    delta += source.sizeBytes - sidecar.sizeBytes;
  }
  if (!delta) return "No net size change";
  return `${formatSize(Math.abs(delta))} ${delta > 0 ? "smaller" : "larger"} in total`;
}

export function ReviewPage() {
  const list = usePagedList({
    cacheKey: "/api/review?offset=0&limit=50",
    loadPage: api.review,
    keyOf: (row: ReviewRow) => row.id,
    pollMs: 3000,
  });
  const items = list.items;
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [msg, setMsg] = useState("");
  const [batchError, setBatchError] = useState("");
  const [confirmAll, setConfirmAll] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [active, setActive] = useState(0);
  const [compareId, setCompareId] = useState<string | null>(null);
  const [compareTaskId, setCompareTaskId] = useState<string | null>(null);

  const available = items.filter(canKeep);
  const chosen = available.filter((item) => selected[item.id]);
  const pendingCount = list.pendingCount || items.filter((item) => item.status === "pending").length;
  const pendingFlags = available.filter((item) => item.flagged).length;
  const liveCompare = items.find((item) => item.id === compareId);
  const batchLocked = batchBusy || active > 0;

  useEffect(() => {
    if (compareId && !liveCompare) {
      setCompareId(null);
      setCompareTaskId(null);
    }
  }, [liveCompare, compareId]);

  async function cancelOpenPreview() {
    if (!compareId) return;
    if (compareTaskId) {
      try {
        await api.cancelReviewPreview(compareId, compareTaskId);
      } catch {
        // The server waits for any remaining preview readers before replacing a file.
      }
    }
    setCompareId(null);
    setCompareTaskId(null);
  }

  async function afterMutation(removedIds: string[]) {
    setSelected((current) => selectionAfterRemoval(current, removedIds));
    await list.refresh();
  }

  async function keepBatch(all: boolean) {
    if (batchLocked || !pendingCount || (!all && !chosen.length)) return;
    const ids = (all ? available : chosen).map((row) => row.id);
    setBatchBusy(true);
    setBatchError("");
    setMsg("");
    try {
      if (compareId && (all || ids.includes(compareId))) await cancelOpenPreview();
      const result = all ? await api.keepAll() : await api.keepSelected(ids);
      setMsg(keepStartedCopy(result.started ?? result.accepted, result.skipped, result.waiting ?? 0));
      await afterMutation(ids);
    } catch (cause) {
      setBatchError(cause instanceof Error ? cause.message : "Keep failed. Try again.");
    } finally {
      setBatchBusy(false);
    }
  }

  async function mutate(item: ReviewRow, action: ReviewAction) {
    setActive((count) => count + 1);
    setBatchError("");
    setMsg("");
    try {
      if (compareId === item.id) await cancelOpenPreview();
      switch (action) {
        case "keep": await api.keep(item.id); break;
        case "discard": await api.discard(item.id); break;
        case "cancel-wait": await api.cancelKeep(item.id); break;
        case "again":
          await api.encodeAgain(item.id);
          setMsg("Queued the same plan for the current file.");
          break;
        case "smaller":
          await api.requeueFlagged(item.id);
          setMsg("Queued a smaller encode.");
          break;
      }
      await afterMutation([item.id]);
    } finally {
      setActive((count) => count - 1);
    }
  }

  return (
    <>
      <section className="collection decisions">
        <PageHead title="Review">
          {!!items.length && <div className="review-counts">
            <StateLabel tone="accent">{pendingCount} pending</StateLabel>
            {list.total > pendingCount && <StateLabel>{list.total - pendingCount} in progress</StateLabel>}
          </div>}
        </PageHead>
        {!items.length && list.loading && <div className="empty">Loading Review…</div>}
        {!items.length && !list.loading && !list.error && <div className="list-panel decision-empty">
          {Icons.check()}
          <strong>No Copies Waiting for Review</strong>
          <p>When a copy is ready, compare it with the original here before deciding which to keep.</p>
          <div className="button-row">
            <Link className="btn-secondary" to="/queue">{Icons.queue()}View queue</Link>
            <Link className="btn-secondary" to="/history">{Icons.history()}View history</Link>
          </div>
        </div>}
        {!!items.length && <div className="decision-bulk list-panel">
          <LoadedSelection total={available.length} count={chosen.length} label="Select loaded reviews" disabled={batchLocked}
            onChange={(on) => setSelected(on ? Object.fromEntries(available.map((row) => [row.id, true])) : {})}>
            {chosen.length ? `${chosen.length} selected` : "Select loaded"}
            {chosen.length > 0 && <small>{selectionSize(chosen)}</small>}
          </LoadedSelection>
          <span className="decision-hint">Keep replaces the original. Discard deletes only the finished copy.</span>
          <div className="button-row">
            <button className="btn-secondary" type="button" disabled={batchLocked || !pendingCount || (!available.length && list.nextOffset == null)}
              onClick={() => setConfirmAll(true)}>Keep all</button>
            <button className="btn" type="button" disabled={batchLocked || !chosen.length}
              onClick={() => void keepBatch(false)}>{Icons.check()}Keep selected ({chosen.length})</button>
            <Tip label="Keep">Keep waits for playback to finish. Cancel wait leaves both copies in place. Keep all includes pending files on every page and asks for confirmation.</Tip>
          </div>
        </div>}
        {msg && <p className="decision-message" role="status">{msg}</p>}
        {batchError && <p className="form-error" role="alert">{batchError}</p>}
        <ul className="review-list">
          {items.map((item) => <ReviewCard key={item.id} item={item} selected={canKeep(item) && Boolean(selected[item.id])}
            disabled={batchBusy} onSelect={(checked) => setSelected((current) => ({ ...current, [item.id]: checked }))}
            onCompare={() => setCompareId(item.id)} onAction={(action) => mutate(item, action)} />)}
        </ul>
        <PagedListControls loading={list.loading} error={list.error} nextOffset={list.nextOffset} noun="reviews" onLoadMore={list.loadMore} onRetry={list.reload} />
      </section>
      {confirmAll && <ConfirmAll title="Keep All Files?" action="Keep all" onCancel={() => setConfirmAll(false)}
        onConfirm={() => { setConfirmAll(false); void keepBatch(true); }}>
        {keepAllConfirmCopy(pendingCount)}{(pendingFlags > 0 || list.nextOffset != null) && " This includes flagged copies on every page."}
        {" "}Polisharr skips files whose originals have changed.
      </ConfirmAll>}
      {liveCompare && (
        <CompareClipsDialog
          item={liveCompare}
          onClose={() => {
            setCompareId(null);
            setCompareTaskId(null);
          }}
          onTaskChange={setCompareTaskId}
          onMutated={async (kind) => {
            if (kind === "keep") await api.keep(liveCompare.id);
            else if (kind === "discard") await api.discard(liveCompare.id);
            else await api.cancelKeep(liveCompare.id);
            await afterMutation([liveCompare.id]);
          }}
        />
      )}
    </>
  );
}

export function CompareClipsDialog({
  item,
  onClose,
  onTaskChange,
  onMutated,
}: {
  item: ReviewRow;
  onClose: () => void;
  onTaskChange: (taskId: string | null) => void;
  onMutated: (kind: "keep" | "discard" | "cancel-wait") => Promise<void>;
}) {
  const defaults = defaultPreviewAudio(item.source.audio ?? [], item.sidecar.audio ?? []);
  const [sample, setSample] = useState<PreviewSample | null>(null);
  const [customClock, setCustomClock] = useState("0:00");
  const [originalAudioIndex, setOriginalAudioIndex] = useState<number | null>(defaults.originalAudioIndex);
  const [sidecarAudioIndex, setSidecarAudioIndex] = useState<number | null>(defaults.sidecarAudioIndex);
  const [task, setTask] = useState<PreviewStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [audible, setAudible] = useState<CompareSide>("original");
  const [viewSide, setViewSide] = useState<CompareSide>("original");
  const [layout, setLayout] = useState<CompareLayout>("split");
  const firstControl = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const playerRef = useRef<{ dispatch: (event: LinkedPlayerEvent) => void; currentTime: () => number } | null>(null);

  useEffect(() => {
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    firstControl.current?.focus();
    return () => previousFocus.current?.focus();
  }, []);

  useEffect(() => {
    const update = () => setLayout(compareLayout(window.innerWidth));
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  useEffect(() => {
    onTaskChange(task?.id ?? null);
  }, [onTaskChange, task?.id]);

  useEffect(() => {
    if (!task || (task.status !== "queued" && task.status !== "running")) return;
    const runner = createExclusiveRunner();
    const controller = new AbortController();
    let stopped = false;
    const poll = () => {
      void runner.run(async () => {
        try {
          const next = await api.reviewPreviewStatus(item.id, task.id, { signal: controller.signal });
          if (!stopped) setTask(next);
        } catch (cause) {
          if (stopped || (cause instanceof DOMException && cause.name === "AbortError")) return;
          if (!stopped) setError(cause instanceof Error ? cause.message : "Preview status could not be loaded.");
        }
      });
    };
    poll();
    const timer = window.setInterval(poll, PREVIEW_POLL_MS);
    return () => {
      stopped = true;
      controller.abort();
      window.clearInterval(timer);
    };
  }, [item.id, task?.id, task?.status]);

  const loadPreview = useCallback(async (
    nextSample: PreviewSample,
    clock = customClock,
    originalIndex = originalAudioIndex,
    sidecarIndex = sidecarAudioIndex,
  ) => {
    const body = previewRequestBody({
      sample: nextSample,
      customClock: clock,
      durationMs: commonDurationMs(item),
      originalAudioIndex: originalIndex,
      sidecarAudioIndex: sidecarIndex,
    });
    if (!body) {
      setError("Enter a timestamp that still has at least one second left on both copies.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      if (task && (task.status === "queued" || task.status === "running")) {
        await api.cancelReviewPreview(item.id, task.id).catch(() => undefined);
      }
      setTask(await api.requestReviewPreview(item.id, body));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Polisharr could not start that preview.");
    } finally {
      setBusy(false);
    }
  }, [customClock, item, originalAudioIndex, sidecarAudioIndex, task]);

  async function mutate(kind: "keep" | "discard" | "cancel-wait") {
    setBusy(true);
    try {
      await cancelPreviewThen({
        task,
        cancel: () => api.cancelReviewPreview(item.id, task!.id),
        mutate: () => onMutated(kind),
      });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That Review action failed.");
    } finally {
      setBusy(false);
    }
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const target = event.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement) {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
      return;
    }
    const hotkey = compareHotkey(event.key);
    if (!hotkey) return;
    event.preventDefault();
    if (hotkey.action === "close") onClose();
    if (hotkey.action === "playpause") playerRef.current?.dispatch({ type: "toggle" });
    if (hotkey.action === "audible") setAudible(hotkey.side);
    if (hotkey.action === "view") setViewSide(hotkey.side);
    if (hotkey.action === "seek") {
      const time = Math.max(0, (playerRef.current?.currentTime() ?? 0) + hotkey.deltaSec);
      playerRef.current?.dispatch({ type: "seek", timeSec: time });
    }
  }

  return (
    <div className="modal-scrim" role="presentation" onClick={onClose}>
      <div
        className="modal-card compare-modal glass space-y-4 p-5"
        role="dialog"
        aria-labelledby="compare-title"
        aria-describedby="compare-limits"
        aria-modal="true"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <CompareClipsView
          item={item}
          task={task}
          sample={sample}
          customClock={customClock}
          originalAudioIndex={originalAudioIndex}
          sidecarAudioIndex={sidecarAudioIndex}
          audible={audible}
          viewSide={viewSide}
          layout={layout}
          error={error}
          busy={busy}
          firstControl={firstControl}
          playerRef={playerRef}
          onClose={onClose}
          onSelectPreset={(id) => {
            setSample(id);
            void loadPreview(id);
          }}
          onCustomClock={setCustomClock}
          onLoadCustom={() => {
            setSample("custom");
            void loadPreview("custom");
          }}
          onOriginalAudio={(index) => {
            setOriginalAudioIndex(index);
            if (sample) void loadPreview(sample, customClock, index, sidecarAudioIndex);
          }}
          onSidecarAudio={(index) => {
            setSidecarAudioIndex(index);
            if (sample) void loadPreview(sample, customClock, originalAudioIndex, index);
          }}
          onAudible={setAudible}
          onViewSide={setViewSide}
          onPlayPause={() => playerRef.current?.dispatch({ type: "toggle" })}
          onRetry={() => {
            if (sample) void loadPreview(sample);
          }}
          onCancelPreview={() => {
            if (!task) return;
            void api.cancelReviewPreview(item.id, task.id).then(() => {
              setTask((current) => current ? { ...current, status: "cancelled", waitReason: null } : current);
            }).catch((cause: Error) => setError(cause.message));
          }}
          onKeep={() => void mutate("keep")}
          onDiscard={() => void mutate("discard")}
          onCancelWait={() => void mutate("cancel-wait")}
        />
      </div>
    </div>
  );
}

export function CompareClipsView({
  item,
  task,
  sample,
  customClock,
  originalAudioIndex,
  sidecarAudioIndex,
  audible,
  viewSide,
  layout,
  error,
  busy = false,
  firstControl,
  playerRef,
  onClose,
  onSelectPreset,
  onCustomClock,
  onLoadCustom,
  onOriginalAudio,
  onSidecarAudio,
  onAudible,
  onViewSide,
  onPlayPause,
  onRetry,
  onCancelPreview,
  onKeep,
  onDiscard,
  onCancelWait,
}: {
  item: ReviewRow;
  task: PreviewStatus | null;
  sample: PreviewSample | null;
  customClock: string;
  originalAudioIndex: number | null;
  sidecarAudioIndex: number | null;
  audible: CompareSide;
  viewSide: CompareSide;
  layout: CompareLayout;
  error?: string;
  busy?: boolean;
  firstControl?: RefObject<HTMLButtonElement | null>;
  playerRef?: RefObject<{ dispatch: (event: LinkedPlayerEvent) => void; currentTime: () => number } | null>;
  onClose: () => void;
  onSelectPreset: (id: PreviewPresetId) => void;
  onCustomClock: (value: string) => void;
  onLoadCustom: () => void;
  onOriginalAudio: (index: number) => void;
  onSidecarAudio: (index: number) => void;
  onAudible: (side: CompareSide) => void;
  onViewSide: (side: CompareSide) => void;
  onPlayPause: () => void;
  onRetry: () => void;
  onCancelPreview: () => void;
  onKeep: () => void;
  onDiscard: () => void;
  onCancelWait: () => void;
}) {
  const kind = previewUiKind(task);
  const originalTracks = item.source.audio ?? [];
  const finishedTracks = item.sidecar.audio ?? [];
  const originalUrl = kind === "ready" && task ? previewClipUrl(item.id, task.id, "original") : null;
  const finishedUrl = kind === "ready" && task ? previewClipUrl(item.id, task.id, "finished") : null;
  const fallbackPlayer = useRef<{ dispatch: (event: LinkedPlayerEvent) => void; currentTime: () => number } | null>(null);
  const linkedPlayer = playerRef ?? fallbackPlayer;
  const intervalCopy = actualIntervalCopy(task?.interval);
  const keepDisabled = !canKeep(item);
  const discardDisabled = item.status !== "pending" && item.status !== "waiting";

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="compare-title" className="text-sm font-semibold tracking-wide text-ink">Compare clips</h2>
          <p className="m-0 mt-1 text-sm text-muted">{item.displayTitle}</p>
        </div>
        <button className="btn-secondary" type="button" onClick={onClose}>Close</button>
      </div>
      <p id="compare-status" className="m-0 text-sm" aria-live="polite">{previewStatusCopy(task)}</p>
      {intervalCopy && <p className="m-0 text-sm text-muted">{intervalCopy}</p>}
      <div>
        <p className="mb-2 text-sm font-medium">Sample position</p>
        <div className="flex flex-wrap gap-2">
          {PREVIEW_PRESETS.map((preset, index) => (
            <button
              key={preset.id}
              ref={index === 0 ? firstControl : undefined}
              className="btn-secondary"
              type="button"
              aria-pressed={sample === preset.id}
              onClick={() => onSelectPreset(preset.id)}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-muted">Custom timestamp</span>
            <input
              className={FIELD_CONTROL}
              value={customClock}
              onChange={(event) => onCustomClock(event.target.value)}
              inputMode="numeric"
              aria-label="Custom timestamp"
              placeholder="0:00"
            />
          </label>
          <button className="btn-secondary" type="button" onClick={onLoadCustom}>Load custom clip</button>
        </div>
      </div>
      {(originalTracks.length > 0 || finishedTracks.length > 0) && (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-muted">Original audio</span>
            <select
              className={FIELD_CONTROL}
              value={originalAudioIndex ?? ""}
              aria-label="Original audio"
              onChange={(event) => onOriginalAudio(Number(event.target.value))}
            >
              {originalTracks.map((track) => (
                <option key={track.index} value={track.index}>{previewTrackOption(track, "original", finishedTracks)}</option>
              ))}
            </select>
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-muted">Finished copy audio</span>
            <select
              className={FIELD_CONTROL}
              value={sidecarAudioIndex ?? ""}
              aria-label="Finished copy audio"
              onChange={(event) => onSidecarAudio(Number(event.target.value))}
            >
              {finishedTracks.map((track) => (
                <option key={track.index} value={track.index}>{previewTrackOption(track, "finished", originalTracks)}</option>
              ))}
            </select>
          </label>
        </div>
      )}
      {layout === "ab" && (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Visible side">
          <button className="btn-secondary" type="button" aria-pressed={viewSide === "original"} onClick={() => onViewSide("original")}>
            Show original
          </button>
          <button className="btn-secondary" type="button" aria-pressed={viewSide === "finished"} onClick={() => onViewSide("finished")}>
            Show finished copy
          </button>
        </div>
      )}
      <div className="flex flex-wrap gap-2" role="group" aria-label="Audible side">
        <button className="btn-secondary" type="button" aria-pressed={audible === "original"} onClick={() => onAudible("original")}>
          Hear original
        </button>
        <button className="btn-secondary" type="button" aria-pressed={audible === "finished"} onClick={() => onAudible("finished")}>
          Hear finished copy
        </button>
        {kind === "ready" && (
          <button className="btn" type="button" onClick={onPlayPause}>Play or pause</button>
        )}
      </div>
      {originalUrl && finishedUrl ? (
        <LinkedClips
          originalUrl={originalUrl}
          finishedUrl={finishedUrl}
          audible={audible}
          viewSide={viewSide}
          layout={layout}
          playerRef={linkedPlayer}
        />
      ) : (
        <p className="m-0 text-sm text-muted">
          {layout === "ab" ? `Showing ${viewSide === "original" ? "original" : "finished copy"}. ` : ""}
          Clips appear here after you pick a sample.
        </p>
      )}
      <ul className="m-0 list-disc space-y-1 pl-5 text-sm text-muted">
        {previewTransformLines(task?.transform ?? null).map((line) => <li key={line}>{line}</li>)}
      </ul>
      <p id="compare-limits" className="m-0 text-sm text-muted">{PREVIEW_LIMITS_COPY}</p>
      <p className="m-0 text-sm text-muted">{PREVIEW_KEYBOARD_COPY}</p>
      {isSourceChangedError(item.error) && <p className="m-0 text-sm text-bad">{item.error}</p>}
      {error && <p className="m-0 text-sm text-bad">{error}</p>}
      <div className="flex flex-wrap gap-2">
        {(kind === "failed" || kind === "unavailable" || kind === "cancelled") && (
          <button className="btn-secondary" type="button" disabled={busy || !sample} onClick={onRetry}>Retry preview</button>
        )}
        {(kind === "queued" || kind === "playback-held" || kind === "generating") && (
          <button className="btn-secondary" type="button" disabled={busy} onClick={onCancelPreview}>Cancel preview</button>
        )}
        <button className="btn" type="button" disabled={keepDisabled || busy} onClick={onKeep}>
          {item.status === "keeping" ? "Keeping…" : item.status === "waiting" ? "Waiting…" : "Keep"}
        </button>
        {item.status === "waiting" && item.cancellable !== false && (
          <button className="btn-secondary" type="button" disabled={busy} onClick={onCancelWait}>Cancel wait</button>
        )}
        <button className="btn-secondary danger" type="button" disabled={discardDisabled || busy} onClick={onDiscard}>
          Discard
        </button>
      </div>
    </>
  );
}

function LinkedClips({
  originalUrl,
  finishedUrl,
  audible,
  viewSide,
  layout,
  playerRef,
}: {
  originalUrl: string;
  finishedUrl: string;
  audible: CompareSide;
  viewSide: CompareSide;
  layout: CompareLayout;
  playerRef: RefObject<{ dispatch: (event: LinkedPlayerEvent) => void; currentTime: () => number } | null>;
}) {
  const originalEl = useRef<HTMLVideoElement>(null);
  const finishedEl = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState(() => initialLinkedPlayer(audible));
  const stateRef = useRef(state);
  stateRef.current = state;

  const dispatch = useCallback((event: LinkedPlayerEvent) => {
    setState((current) => {
      const next = reduceLinkedPlayer(current, event);
      const original = originalEl.current;
      const finished = finishedEl.current;
      if (original && finished && (event.type === "play" || event.type === "pause" || event.type === "toggle")) {
        original.muted = next.originalMuted;
        finished.muted = next.finishedMuted;
        if (next.pauseOriginal) original.pause();
        else void original.play().catch(() => undefined);
        if (next.pauseFinished) finished.pause();
        else void finished.play().catch(() => undefined);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    setState(initialLinkedPlayer(audible));
    // Reset only when the clip pair changes; audio switching must not rebuild the players.
  }, [originalUrl, finishedUrl]);

  useEffect(() => {
    dispatch({ type: "audible", side: audible });
  }, [audible, dispatch]);

  useEffect(() => {
    playerRef.current = {
      dispatch,
      currentTime: () => {
        const master = stateRef.current.audible === "original" ? originalEl.current : finishedEl.current;
        return master?.currentTime ?? 0;
      },
    };
    return () => {
      playerRef.current = null;
    };
  }, [dispatch, playerRef]);

  useEffect(() => {
    const original = originalEl.current;
    const finished = finishedEl.current;
    if (!original || !finished) return;
    original.muted = state.originalMuted;
    finished.muted = state.finishedMuted;
    if (state.seekToSec != null) {
      const time = state.seekToSec;
      if (Math.abs(original.currentTime - time) > 0.05) original.currentTime = time;
      if (Math.abs(finished.currentTime - time) > 0.05) finished.currentTime = time;
    }
    if (state.pauseOriginal) original.pause();
    else void original.play().catch(() => undefined);
    if (state.pauseFinished) finished.pause();
    else void finished.play().catch(() => undefined);
  }, [state]);

  function onTimeUpdate() {
    const original = originalEl.current;
    const finished = finishedEl.current;
    if (!original || !finished) return;
    dispatch({ type: "tick", originalTimeSec: original.currentTime, finishedTimeSec: finished.currentTime });
  }

  return (
    <div className={`compare-players ${layout}`}>
      <ComparePlayer
        side="original"
        label="Original"
        url={originalUrl}
        videoRef={originalEl}
        active={layout === "split" || viewSide === "original"}
        audible={audible === "original"}
        onWaiting={() => dispatch({ type: "waiting", side: "original" })}
        onReady={() => dispatch({ type: "ready", side: "original" })}
        onTimeUpdate={onTimeUpdate}
      />
      <ComparePlayer
        side="finished"
        label="Finished copy"
        url={finishedUrl}
        videoRef={finishedEl}
        active={layout === "split" || viewSide === "finished"}
        audible={audible === "finished"}
        onWaiting={() => dispatch({ type: "waiting", side: "finished" })}
        onReady={() => dispatch({ type: "ready", side: "finished" })}
        onTimeUpdate={onTimeUpdate}
      />
    </div>
  );
}

function ComparePlayer({
  side,
  label,
  url,
  videoRef,
  active,
  audible,
  onWaiting,
  onReady,
  onTimeUpdate,
}: {
  side: CompareSide;
  label: string;
  url: string;
  videoRef: RefObject<HTMLVideoElement | null>;
  active: boolean;
  audible: boolean;
  onWaiting: () => void;
  onReady: () => void;
  onTimeUpdate: () => void;
}) {
  return (
    <div className="compare-player" data-side={side} data-active={active ? "true" : "false"}>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <p className="m-0 text-sm font-medium">{label}</p>
        <p className="m-0 text-xs text-muted">{audible ? "Playing audio" : "Muted"}</p>
      </div>
      {active && <p className="sr-only">{`Showing ${label.toLowerCase()}`}</p>}
      <video
        ref={videoRef}
        src={url}
        playsInline
        muted={!audible}
        preload="metadata"
        onWaiting={onWaiting}
        onPlaying={onReady}
        onCanPlay={onReady}
        onSeeked={onReady}
        onTimeUpdate={onTimeUpdate}
      />
    </div>
  );
}
