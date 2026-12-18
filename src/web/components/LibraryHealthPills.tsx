import { StateLabel } from "./ListControls";
import { FilterChip, Tip } from "./ui";

export function LibraryHealthCounts({
  healthyCount,
  suggestionCount,
}: {
  healthyCount: number;
  suggestionCount: number;
}) {
  return (
    <span className="health-counts">
      <StateLabel tone="good">{healthyCount.toLocaleString()} healthy</StateLabel>
      <StateLabel tone={suggestionCount > 0 ? "accent" : "neutral"}>{suggestionCount.toLocaleString()} {suggestionCount === 1 ? "suggestion" : "suggestions"}</StateLabel>
    </span>
  );
}

export function LibraryWorkFilter({
  work,
  onWorkChange,
  noun,
}: {
  work: boolean;
  onWorkChange: (work: boolean) => void;
  noun: "movies" | "episodes" | "series";
}) {
  return (
    <div className="work-filter">
      <div role="group" aria-label={`Filter ${noun}`}>
        <FilterChip pressed={!work} onToggle={() => onWorkChange(false)}>{`All ${noun}`}</FilterChip>
        <FilterChip pressed={work} onToggle={() => onWorkChange(true)}>Needs work</FilterChip>
      </div>
      <Tip label="Needs work">{noun === "series" ? "Show series with suggestions, unread episodes or files Polisharr could not read."
        : work ? "Suggestions, unread files, and files Polisharr could not read." : "Healthy files plus anything that still needs work. Choose Needs work to hide healthy files."}</Tip>
    </div>
  );
}

export function LibraryHealthPills({
  healthyCount,
  suggestionCount,
  work,
  onWorkChange,
  noun,
}: {
  healthyCount: number;
  suggestionCount: number;
  work: boolean;
  onWorkChange: (work: boolean) => void;
  noun: "movies" | "episodes" | "series";
}) {
  return (
    <div className="library-health">
      <LibraryHealthCounts healthyCount={healthyCount} suggestionCount={suggestionCount} />
      <LibraryWorkFilter work={work} onWorkChange={onWorkChange} noun={noun} />
    </div>
  );
}
