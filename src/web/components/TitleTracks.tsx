import { useState } from "react";
import { formatSize, type ExecutablePlan, type LibraryRow } from "../api";
import {
  audioChoice,
  languageName,
  trackCodec,
  trackCounts,
  trackResult,
  type TitleDraft,
  type Track,
  type TrackResult,
} from "../title-changes";
import { channelLabel, fileNameFromPath, usefulTrackTitle } from "../title-display";
import { TrackLanguage, type LanguageTools } from "./TrackLanguage";
import { NativeSelect, Input } from "./controls";
import { Icons } from "./icons";

type Props = {
  kind: "audio" | "subtitles";
  item: LibraryRow;
  plan: ExecutablePlan | null;
  custom: boolean;
  draft: TitleDraft;
  onChange: (draft: TitleDraft) => void;
  languages?: LanguageTools;
};

function trackDetails(track: Track) {
  const bitrate = track.bitrateBps && `${Math.round(track.bitrateBps / 1000)} kbps`;
  const size =
    track.sizeBytes && (track.sizeBytes < 1024 ** 2 ? `${Math.ceil(track.sizeBytes / 1024)} KB` : formatSize(track.sizeBytes));
  return [trackCodec(track.codec), "channels" in track && channelLabel(track.channels), bitrate, size].filter(Boolean).join(" · ");
}

function TrackSource({ track, item }: { track: Track; item: LibraryRow }) {
  const title = usefulTrackTitle(track.title, fileNameFromPath(item.path));
  const flags = [
    track.default && "Default",
    "channels" in track ? track.commentary && "Commentary" : track.forced && "Forced",
    !("channels" in track) && (track.sdh || track.hearingImpaired) && "SDH",
    track.languagePending && "Tag pending",
  ];
  return (
    <div className="track-source">
      <span className="track-index">#{track.index}</span>
      <div>
        <div className="track-label">
          <strong>{track.languagePending ? "Untagged" : languageName(track.language)}</strong>
          {flags.map((flag) => flag && <span key={flag}>{flag}</span>)}
        </div>
        <p>{trackDetails(track)}</p>
        {title && <p>{title}</p>}
      </div>
    </div>
  );
}

type Choice = TitleDraft["audio"][number];
function choiceKey(choice: Choice) {
  return [choice.action, choice.channels].filter(Boolean).join("-");
}

function audioOptions(index: number, channels: number) {
  const options = [
    { value: audioChoice(index, "keep"), label: "Keep original" },
    { value: audioChoice(index, "replace_aac"), label: `Replace with AAC ${channelLabel(channels)}` },
  ];
  for (const count of [2, 6]) {
    if (channels <= count) continue;
    options.push(
      { value: audioChoice(index, "add_downmix", count), label: `Add AAC ${channelLabel(count)}` },
      { value: audioChoice(index, "replace_downmix", count), label: `Replace with AAC ${channelLabel(count)}` },
    );
  }
  options.push({ value: audioChoice(index, "remove"), label: "Remove" });
  return options;
}

function TrackEditor({ track, draft, onChange }: Pick<Props, "draft" | "onChange"> & { track: Track }) {
  const { index } = track;
  if ("channels" in track) {
    const options = audioOptions(index, track.channels);
    const value = draft.audio.find((c) => c.index === index);
    return (
      <NativeSelect
        aria-label={`Audio track ${index}`}
        value={value && choiceKey(value)}
        onChange={(e) => {
          const selected = options.find((o) => choiceKey(o.value) === e.target.value);
          if (selected) onChange({ ...draft, audio: draft.audio.map((c) => (c.index === index ? selected.value : c)) });
        }}
      >
        {options.map(({ value, label }) => (
          <option value={choiceKey(value)} key={choiceKey(value)}>
            {label}
          </option>
        ))}
      </NativeSelect>
    );
  }
  return (
    <NativeSelect
      aria-label={`Subtitle track ${index}`}
      value={draft.subtitles.find((c) => c.index === index)?.action}
      onChange={(e) => {
        const action = e.target.value === "remove" ? "remove" : "keep";
        onChange({ ...draft, subtitles: draft.subtitles.map((c) => (c.index === index ? { index, action } : c)) });
      }}
    >
      <option value="keep">Keep</option>
      <option value="remove">Remove</option>
    </NativeSelect>
  );
}

function TrackChange({ result, custom }: { result: TrackResult; custom: boolean }) {
  const showLabel = !custom || result.kind === "edit";
  const icon = { keep: Icons.check, replace: Icons.replace, add: Icons.stereo, edit: Icons.arrow, remove: Icons.trash }[result.kind];
  return (
    <div data-change={result.kind}>
      {showLabel && (
        <span className="track-outcome">
          {icon()}
          {result.label}
        </span>
      )}
      {result.note && <p>{result.note}</p>}
    </div>
  );
}

export function TitleTracks(props: Props) {
  const { kind, item, plan, custom, languages } = props;
  const [filtered, setFiltered] = useState(false);
  const tracks = item.report?.[kind] ?? [];
  const counts = plan && trackCounts(tracks, plan);
  const filterable = !custom && counts && counts.changed > 0 && counts.changed < tracks.length;
  return (
    <section className="file-panel track-list">
      <h2>
        {kind === "audio" ? <>{Icons.stereo()}Audio</> : <>{Icons.tracks()}Subtitles</>}
        <span className="file-count">{tracks.length}</span>
        {filterable && (
          <label className="track-check">
            <Input type="checkbox" checked={filtered} onChange={(e) => setFiltered(e.target.checked)} />
            Changes only ({counts.changed})
          </label>
        )}
      </h2>
      {!tracks.length && <p>No {kind === "audio" ? "audio" : "subtitle"} tracks in this file.</p>}
      {tracks.map((track) => {
        const result = plan && trackResult(track, plan);
        if (filterable && filtered && result?.kind === "keep") return null;
        return (
          <div className="track-row" key={track.index}>
            <TrackSource track={track} item={item} />
            <div className="track-choice" data-action={result?.kind}>
              {custom && <TrackEditor {...props} track={track} />}
              {result && <TrackChange result={result} custom={custom} />}
            </div>
            {languages && <TrackLanguage {...languages} track={track} item={item} />}
          </div>
        );
      })}
    </section>
  );
}
