import type { Store } from "./store.ts";
import type { JobService } from "./jobs.ts";
import type { LibraryItem, Settings, Suggestion } from "./types.ts";
import { isArrSearchOnly } from "./arr-search.ts";
import { isTrustedRevision, readFileRevision, revisionsMatch, revisionsMatchContent } from "./file-revision.ts";
import type { ReinspectionResult } from "./inspection-runner.ts";

// Queue new imports right after inspection finishes; content hashing handles post-import timestamp drift.
export const NEW_IMPORT_QUEUE_DELAY_MS = 0;

type ImportQueueInput = {
  settings: Settings;
  item: Pick<LibraryItem, "fileChangedAt" | "sizeBytes" | "keptSizeBytes">;
  suggestion: Suggestion | null;
  now?: number;
  delayMs?: number;
};

export function msUntilNewImportQueue(input: ImportQueueInput): number | null {
  if (!importQueueEligible(input)) return null;
  const now = input.now ?? Date.now();
  const delayMs = input.delayMs ?? NEW_IMPORT_QUEUE_DELAY_MS;
  const changedAt = input.item.fileChangedAt ?? 0;
  return Math.max(0, changedAt + delayMs - now);
}

export function shouldQueueNewImport(input: ImportQueueInput): boolean {
  return msUntilNewImportQueue(input) === 0;
}

function importQueueEligible(input: ImportQueueInput): boolean {
  const { settings, item, suggestion } = input;
  if (!settings.suggestionDefaults.queueNewImports) return false;
  if (settings.queueNewImportsSince <= 0) return false;
  if (!settings.languageConfirmed || !settings.reviewPath.trim()) return false;
  if (!suggestion) return false;
  if (isArrSearchOnly(suggestion.actions)) return false;
  const kept = item.keptSizeBytes ?? 0;
  if (kept > 0 && item.sizeBytes === kept) return false;
  return (item.fileChangedAt ?? 0) >= settings.queueNewImportsSince;
}

export function createImportScheduler(options: {
  store: Store;
  jobs: Pick<JobService, "enqueue">;
  inspectOne: (itemId: string) => Promise<ReinspectionResult>;
  isWorker: boolean;
  gateOptimize: () => string | null;
  delayMs?: number;
}) {
  const { store, jobs, isWorker, gateOptimize, delayMs } = options;
  const importQueueTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const inspections = new Map<string, Promise<ReinspectionResult>>();
  const waitingForInspection = new Set<string>();
  let stopped = false;

  function clearImportQueueTimer(itemId: string): void {
    const timer = importQueueTimers.get(itemId);
    if (!timer) return;
    clearTimeout(timer);
    importQueueTimers.delete(itemId);
  }

  function stopImportQueues(): void {
    stopped = true;
    waitingForInspection.clear();
    for (const itemId of importQueueTimers.keys()) clearImportQueueTimer(itemId);
  }

  function startImportTimer(itemId: string, wait: number): void {
    store.saveImportQueueWait(itemId, Date.now() + wait);
    const timer = setTimeout(() => {
      importQueueTimers.delete(itemId);
      try {
        scheduleAutomaticImport(itemId);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        // The wait can fire after a test closes the database.
        if (!/not open/i.test(message)) throw error;
      }
    }, wait);
    timer.unref?.();
    importQueueTimers.set(itemId, timer);
  }

  function importFileState(item: LibraryItem, allowContentFallback = false): "ready" | "changed" | "blocked" {
    if (store.activeJobForPath(item.path, item.instanceId) || store.pendingReviewForPath(item.path, item.instanceId)) return "blocked";
    if (store.fileErrorReason(item.path)) return "blocked";
    const current = readFileRevision(item.path);
    if (!isTrustedRevision(current)) {
      store.setFileError(item.path, item.id, "Polisharr could not read the file details. Check that the file exists and the folder is readable.");
      return "blocked";
    }
    if (current.sizeBytes !== item.sizeBytes) return "blocked";
    const inspected = store.getInspection(item.id)?.inspectedRevision;
    const matched = allowContentFallback
      ? revisionsMatchContent(inspected, current, item.path)
      : revisionsMatch(inspected, current);
    return matched ? "ready" : "changed";
  }

  function skipImport(item: LibraryItem): void {
    if (store.fileErrorReason(item.path)) store.saveSuggestion(item.id, null);
    store.deleteImportQueueWait(item.id);
  }

  function finishInspection(key: string): void {
    inspections.delete(key);
    if (stopped || !waitingForInspection.size) return;
    const limit = store.getSettings().inspectConcurrency;
    for (const id of waitingForInspection) {
      if (inspections.size >= limit) break;
      scheduleAutomaticImport(id);
    }
  }

  async function refreshImport(item: LibraryItem, limit: number): Promise<void> {
    const key = JSON.stringify([item.instanceId, item.path, item.sizeBytes]);
    let inspection = inspections.get(key);
    if (!inspection) {
      if (inspections.size >= limit) {
        waitingForInspection.add(item.id);
        return;
      }
      inspection = options.inspectOne(item.id).finally(() => finishInspection(key));
      inspections.set(key, inspection);
    }
    const result = await inspection;
    if (stopped || !store.fileStillCurrent(item)) return;
    if (!result.ok) return skipImport(item);
    // Reload the suggestion and settings, but stop if the file changed again during the check.
    scheduleAutomaticImport(item.id, false);
  }

  function scheduleAutomaticImport(itemId: string, allowRefresh = true): void {
    if (isWorker || stopped) return;
    waitingForInspection.delete(itemId);
    clearImportQueueTimer(itemId);
    const item = store.getItem(itemId);
    const suggestion = store.openSuggestionForItem(itemId) ?? null;
    const settings = store.getSettings();
    const wait = item
      ? msUntilNewImportQueue({ settings, item, suggestion, now: Date.now(), delayMs })
      : null;
    if (wait === null || !item || !suggestion || gateOptimize() || !store.getInstance(item.instanceId)?.enabled) {
      store.deleteImportQueueWait(itemId);
      return;
    }
    if (wait > 0) return startImportTimer(itemId, wait);

    const state = importFileState(item, !allowRefresh);
    if (state === "changed" && allowRefresh) {
      void refreshImport(item, settings.inspectConcurrency).catch((error: unknown) => {
        if (!stopped) console.error("Polisharr could not check the imported file before queueing it.", error);
      });
      return;
    }
    if (state !== "ready") return skipImport(item);
    const mode = settings.queueNewImportWriteMode;
    jobs.enqueue(itemId, suggestion, mode === "follow" ? { runNow: false } : { writeMode: mode, runNow: false });
    store.deleteImportQueueWait(itemId);
  }

  function resumeImportQueueWaits(): void {
    for (const row of store.listImportQueueWaits()) scheduleAutomaticImport(row.itemId);
  }

  return { scheduleAutomaticImport, stopImportQueues, resumeImportQueueWaits };
}
