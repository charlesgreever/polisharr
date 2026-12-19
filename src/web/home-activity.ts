import type { ActivityOutcomes, HomePayload } from "./api";
import { DAY_MS, type HistoryRange } from "./activity-dates";

export type Period = "7 days" | "30 days" | "12 weeks";
export type Metric = "bytesSaved" | "files";
export type Bucket = HistoryRange & { bytesSaved: number; files: number };

export const outcomeLabels: Record<keyof ActivityOutcomes, string> = {
  kept: "Kept", failed: "Failed", flagged: "Flagged", discarded: "Discarded",
  cancelled: "Cancelled", searched: "Asked to search", removed: "Removed",
};
export const outcomeKeys = Object.keys(outcomeLabels) as (keyof ActivityOutcomes)[];

export function activitySeries(data: HomePayload, period: Period) {
  const weekly = period === "12 weeks";
  const days = data.activityByDay.slice(period === "7 days" ? -7 : -30);
  const until = days[days.length - 1].dayStart + DAY_MS;
  const outcomes = { ...data.outcomes };
  if (!weekly) {
    for (const key of outcomeKeys) outcomes[key] = days.reduce((total, day) => total + day.outcomes[key], 0);
  }
  const buckets: Bucket[] = weekly
    ? data.savingsByWeek.map(({ weekStart, bytesSaved, files }) => ({
      from: weekStart, until: Math.min(weekStart + DAY_MS * 7, until), bytesSaved, files,
    }))
    : days.map(({ dayStart, bytesSaved, outcomes }) => ({
      from: dayStart, until: dayStart + DAY_MS, bytesSaved, files: outcomes.kept,
    }));
  const bytesSaved = buckets.reduce((total, item) => total + item.bytesSaved, 0);
  return { buckets, outcomes, bytesSaved, files: outcomes.kept, from: buckets[0].from, until };
}

export function historyUrl({ from, until }: HistoryRange, outcome?: keyof ActivityOutcomes) {
  const params = new URLSearchParams({ from: String(from), until: String(until) });
  if (outcome) params.set("outcome", outcome);
  return "/history?" + params;
}

const units = ["B", "KB", "MB", "GB", "TB", "PB"];

function storageUnit(bytes: number) {
  return Math.min(units.length - 1, Math.max(0, Math.floor(Math.log2(Math.max(Math.abs(bytes), 1)) / 10)));
}

export function storage(bytes: number): string {
  if (!bytes) return "0 B";
  const power = storageUnit(bytes);
  const amount = bytes / 1024 ** power;
  return amount.toLocaleString(undefined, { maximumFractionDigits: power < 3 ? 0 : 2 }) + " " + units[power];
}

export function storageChange(bytes: number): string {
  return storage(Math.abs(bytes)) + (bytes < 0 ? " added" : " saved");
}

export function chartScale(peak: number, metric: Metric, minimum = 0) {
  const signed = minimum < 0;
  const max = signed ? Math.max(peak, -minimum) * 2 : peak;
  const power = metric === "files" ? 0 : storageUnit(max);
  const divisor = 1024 ** power;
  const step = Math.max(max / divisor / 4, metric === "files" || !power ? 1 : 0.01);
  const magnitude = 10 ** Math.floor(Math.log10(step));
  const nice = [1, 2, 2.5, 5, 10].find((n) => n * magnitude >= step && (power > 0 || Number.isInteger(n * magnitude))) ?? 10;
  const tick = magnitude * nice;
  return {
    ceiling: divisor * tick * (signed ? 2 : 4),
    floor: signed ? -divisor * tick * 2 : 0,
    labels: (signed ? [2, 1, 0, -1, -2] : [4, 3, 2, 1, 0]).map((i) =>
      (i * tick).toLocaleString() + (metric === "bytesSaved" && i ? " " + units[power] : "")),
  };
}
