import { useSearchParams } from "react-router-dom";

export function useListParams() {
  const [params, setParams] = useSearchParams();
  const query = params.get("q")?.trim() ?? "";
  const work = params.get("work") === "1";
  function update(changes: Record<string, string | undefined>) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    if (next.toString() !== params.toString()) setParams(next, { replace: true });
  }
  return {
    params, setParams, query, work, update,
    setQuery: (value: string) => update({ q: value.trim(), focus: undefined }),
    setSort: (value: string) => update({ sort: value === "title" ? undefined : value }),
    setWork: (active: boolean) => update({ work: active ? "1" : undefined, focus: undefined }),
  };
}
