export const DAY_MS = 86_400_000;
export type HistoryRange = { from: number; until: number };

export function readHistoryRange(params: URLSearchParams): HistoryRange | undefined {
  const from = Number(params.get("from") ?? NaN);
  const until = Number(params.get("until") ?? NaN);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from < 0 || until <= from || until > 8.64e15) return;
  return { from, until };
}

export function utcDate(time: number, year = false): string {
  return new Date(time).toLocaleDateString(undefined, {
    month: "short", day: "numeric", year: year ? "numeric" : undefined, timeZone: "UTC",
  });
}

export function rangeLabel({ from, until }: HistoryRange, year = false): string {
  const end = until - 1;
  if (Math.floor(from / DAY_MS) === Math.floor(end / DAY_MS)) return utcDate(from, year);
  return utcDate(from, year && new Date(from).getUTCFullYear() !== new Date(end).getUTCFullYear()) + " – " + utcDate(end, year);
}
