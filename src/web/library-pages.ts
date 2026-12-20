export function mergePage<T extends { id: string }>(current: T[], incoming: T[]): T[] {
  return mergeByKey(current, incoming, (row) => row.id);
}

export function mergeByKey<T>(current: T[], incoming: T[], keyOf: (row: T) => string): T[] {
  const rows = new Map(current.map((row) => [keyOf(row), row]));
  for (const row of incoming) rows.set(keyOf(row), row);
  return [...rows.values()];
}

export function needsFocusedPage<T extends { id: string }>(
  focusId: string | null,
  rows: T[],
  nextOffset: number | null,
): boolean {
  return focusId !== null && nextOffset !== null && !rows.some((row) => row.id === focusId);
}

export function refreshFirstPage<T extends { id: string }>(
  current: T[],
  incoming: T[],
  pageSize: number,
  total: number,
): T[] {
  return refreshFirstPageByKey(current, incoming, pageSize, total, (row) => row.id);
}

export function refreshFirstPageByKey<T>(
  current: T[],
  incoming: T[],
  pageSize: number,
  total: number,
  keyOf: (row: T) => string,
): T[] {
  if (current.length <= pageSize) return incoming;
  const first = current.slice(0, pageSize);
  const last = incoming.at(-1);
  const pivot = last ? first.findIndex((row) => keyOf(row) === keyOf(last)) : -1;
  const firstIds = new Set(first.slice(0, pivot < 0 ? pageSize : pivot + 1).map(keyOf));
  const incomingIds = new Set(incoming.map(keyOf));
  const tail = current.filter((row) => !firstIds.has(keyOf(row)) && !incomingIds.has(keyOf(row)));
  return [...incoming, ...tail].slice(0, total);
}

export function retainedNextOffset(loaded: number, total: number): number | null {
  return loaded < total ? loaded : null;
}

type Rows<T> = { items: T[]; nextOffset: number | null };

export async function loadRetainedPages<T>(
  loadPage: (offset: number) => Promise<Rows<T>>,
  loadedCount: number,
  keyOf: (row: T) => string,
): Promise<Rows<T>> {
  const rows = new Map<string, T>();
  let nextOffset: number | null = 0;
  while (nextOffset != null && rows.size < Math.max(1, loadedCount)) {
    const page = await loadPage(nextOffset);
    for (const row of page.items) rows.set(keyOf(row), row);
    if (!page.items.length || (page.nextOffset != null && page.nextOffset <= nextOffset)) {
      nextOffset = null;
      break;
    }
    nextOffset = page.nextOffset;
  }
  return { items: [...rows.values()], nextOffset };
}
