export const queueViews = ["active", "queued", "finished"] as const;
export type QueueView = typeof queueViews[number];
export type QueueFilter = QueueView | "failed";
export type QueueRequest = QueueFilter | "auto";
export type QueueCounts = Record<QueueView | "held" | "paused" | "failed", number>;
export type QueueSummary = { view: QueueFilter; counts: QueueCounts };

export function isQueueFilter(value: string | null): value is QueueFilter {
  return value === "failed" || queueViews.some((view) => view === value);
}
