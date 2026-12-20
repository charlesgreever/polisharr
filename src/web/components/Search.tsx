import { Input } from "./controls";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { api, formatSize } from "../api";
import { Icons } from "./icons";

export type SearchOption = { title: string; detail: string; target: string; icon: ReactNode };

async function findTitles(query: string, signal: AbortSignal): Promise<SearchOption[]> {
  const { items } = await api.search(query, signal);
  return items.map((item) => ({
    title: item.displayTitle,
    target: item.href,
    detail: [item.instanceName, item.quality, item.codec?.toUpperCase(),
      item.sizeBytes ? formatSize(item.sizeBytes) : null].filter(Boolean).join(" · "),
    icon: item.type === "movie" ? Icons.film() : Icons.series(),
  }));
}

export function LibrarySearch() {
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <QuickSearch
      key={location.pathname}
      label="Search movies and episodes"
      placeholder="Search library"
      find={findTitles}
      delay={140}
      shortcuts
      onPick={navigate}
      empty="No movies or episodes found"
    />
  );
}

type Results = { query: string; items: SearchOption[]; error?: string };

export function QuickSearch({
  label,
  placeholder,
  find,
  delay = 0,
  shortcuts = false,
  onPick,
  empty,
}: {
  label: string;
  placeholder: string;
  find: (query: string, signal: AbortSignal) => SearchOption[] | Promise<SearchOption[]>;
  delay?: number;
  shortcuts?: boolean;
  onPick: (target: string) => void;
  empty: string;
}) {
  const id = useId();
  const [value, setValue] = useState("");
  const [active, setActive] = useState(-1);
  const [focused, setFocused] = useState(false);
  const [result, setResult] = useState<Results>();
  const input = useRef<HTMLInputElement>(null);
  const [composing, setComposing] = useState(false);
  const query = focused && !composing ? value.trim() : "";
  const current = result?.query === query ? result : undefined;
  const items = current?.items ?? [];

  useEffect(() => {
    if (!shortcuts) return;
    function focusSearch(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
      const command = event.ctrlKey || event.metaKey;
      if (command ? event.key.toLowerCase() !== "k" : event.key !== "/") return;
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]')) return;
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      input.current?.focus();
      input.current?.select();
    }
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, [shortcuts]);

  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function search() {
      try {
        const matches = await find(query, signal);
        if (!signal.aborted) setResult({ query, items: matches });
      } catch {
        if (!signal.aborted) setResult({ query, items: [], error: "Search failed. Try again." });
      }
    }
    const timer = window.setTimeout(search, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, delay, find]);

  function change(text: string) {
    setValue(text);
    setActive(-1);
    if (text.trim() !== value.trim()) setResult(undefined);
  }
  function choose(item: SearchOption) {
    change("");
    input.current?.blur();
    onPick(item.target);
  }
  function highlight(index: number) {
    setActive(index);
    document.getElementById(`${id}-${index}`)?.scrollIntoView({ block: "nearest" });
  }

  return (
    <div className="global-search min-w-0 flex-1">
      <label>
        {Icons.search()}
        <Input
          ref={input}
          role="combobox"
          type="search"
          autoComplete="off"
          spellCheck={false}
          aria-autocomplete="list"
          aria-keyshortcuts={shortcuts ? "/ Control+k Meta+k" : undefined}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          aria-expanded={!!query}
          aria-controls={query ? id : undefined}
          aria-activedescendant={items[active] ? `${id}-${active}` : undefined}
          placeholder={placeholder}
          value={value}
          aria-label={label}
          onChange={(event) => change(event.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            setActive(-1);
            setResult(undefined);
          }}
          onKeyDown={(event) => {
            if (composing || event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              change("");
            } else if (items.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              const next = event.key === "ArrowDown" ? active + 1 : active <= 0 ? items.length - 1 : active - 1;
              highlight(next % items.length);
            } else if (event.key === "Enter" && items.length) {
              event.preventDefault();
              choose(items[Math.max(0, active)]);
            }
          }}
        />
        {shortcuts && !focused && !value && <kbd aria-hidden="true" className="search-shortcut">/</kbd>}
      </label>
      {query && (
        <div className="search-results" id={id} role="listbox" aria-label={`${label} results`} aria-busy={!current}>
          {!items.length && (
            <span className="search-note" role="status">
              {current ? current.error || empty : "Searching…"}
            </span>
          )}
          {items.map((item, index) => (
            <button
              key={item.target}
              type="button"
              role="option"
              id={`${id}-${index}`}
              aria-selected={active === index}
              tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(item)}
            >
              {item.icon}
              <span>
                {item.title}
                <small>{item.detail}</small>
              </span>
              {Icons.arrow()}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// Keep individual keystrokes local. A list with hundreds of rows only needs the settled query.
export function ListSearch({
  label,
  placeholder = label,
  value,
  onQuery,
  onPending,
}: {
  label: string;
  placeholder?: string;
  value: string;
  onQuery: (query: string) => void;
  onPending?: (pending: boolean) => void;
}) {
  const [text, setText] = useState(value);
  const [composing, setComposing] = useState(false);
  const commit = useRef(onQuery);
  const pending = useRef(onPending);
  commit.current = onQuery;
  pending.current = onPending;
  useEffect(() => {
    setText(value);
    pending.current?.(false);
  }, [value]);
  useEffect(() => {
    if (composing || text.trim() === value) return;
    const timer = window.setTimeout(() => commit.current(text.trim()), 220);
    return () => clearTimeout(timer);
  }, [text, value, composing]);

  function submit(next: string) {
    setText(next);
    if (next !== value) onQuery(next);
    else onPending?.(false);
  }
  return (
    <label className="history-search">
      {Icons.search({ width: 16, height: 16 })}
      <Input
        type="search"
        value={text}
        placeholder={placeholder}
        aria-label={label}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onKeyDown={(event) => {
          if (composing || event.nativeEvent.isComposing) return;
          if (event.key === "Enter" || event.key === "Escape") {
            event.preventDefault();
            submit(event.key === "Escape" ? "" : text.trim());
          }
        }}
        onChange={(event) => {
          const next = event.target.value;
          const changed = next.trim() !== value;
          if ((text.trim() !== value) !== changed) onPending?.(changed);
          if (!next && !composing) submit("");
          else setText(next);
        }}
      />
    </label>
  );
}
