import type { Store } from "./store.ts";
import type { JobService } from "./jobs.ts";
import type { LibraryItem, Settings, Suggestion } from "./types.ts";
import { isArrSearchOnly } from "./arr-search.ts";

// The NAS commits a new file's modification time about a second after Radarr or Sonarr closes the import. Queueing in that second snapshots the earlier time, and replacement refuses the finished copy.
export const NEW_IMPORT_QUEUE_DELAY_MS = 5 * 60 * 1000;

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
  isWorker: boolean;
  gateOptimize: () => string | null;
  delayMs?: number;
}) {
  const { store, jobs, isWorker, gateOptimize, delayMs } = options;
  const importQueueTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function clearImportQueueTimer(itemId: string): void {
    const timer = importQueueTimers.get(itemId);
    if (!timer) return;
    clearTimeout(timer);
    importQueueTimers.delete(itemId);
  }

  function stopImportQueues(): void {
    for (const itemId of importQueueTimers.keys()) clearImportQueueTimer(itemId);
  }

  function scheduleAutomaticImport(itemId: string): void {
    if (isWorker) return;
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
    if (wait === 0) {
      const mode = settings.queueNewImportWriteMode;
      jobs.enqueue(itemId, suggestion, mode === "follow" ? { runNow: false } : { writeMode: mode, runNow: false });
      store.deleteImportQueueWait(itemId);
      return;
    }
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

  function resumeImportQueueWaits(): void {
    for (const row of store.listImportQueueWaits()) scheduleAutomaticImport(row.itemId);
  }

  return { scheduleAutomaticImport, stopImportQueues, resumeImportQueueWaits };
}
