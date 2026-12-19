import { useState } from "react";
import { api, type LibraryRow } from "../api";
import { languageName, type Track } from "../title-changes";
import {
  MISSING_WHISPER_LID,
  canIdentifyLanguage,
  canIdentifySubtitle,
  formatClipClock,
  isImageSubtitle,
  isUntaggedTrack,
  parseClipClock,
  untaggedAudioNeedsLanguageIdHint,
} from "../title-plan";
import { Button, Input } from "./controls";

export type LanguageTools = {
  audio: boolean;
  pgs: boolean;
  save: (action: () => Promise<LibraryRow>) => Promise<void>;
};

type Props = LanguageTools & { item: LibraryRow; track: Track };

function IdentifyTrack({ item, track, save }: Props) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.detectLanguage>>>();
  const [clock, setClock] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const audio = "channels" in track;
  const seconds = item.report?.durationSec ?? 0;
  const times = [...new Set([30, 600, Math.floor(seconds / 2), Math.floor((seconds * 2) / 3)])].filter((n) => n > 0 && n < seconds);
  async function identify(start = clock) {
    const time = start ? parseClipClock(start) : undefined;
    if (time === null || (time != null && seconds && time >= seconds)) {
      setError("Enter a time within the file in minutes and seconds.");
      return;
    }
    setError("");
    setBusy(true);
    setResult(undefined);
    try {
      const detect = audio ? api.detectLanguage : api.detectSubtitleLanguage;
      const response = await detect(item.id, track.index, time);
      setResult(response);
      if (response.suggestedNextSec != null) setClock(formatClipClock(response.suggestedNextSec));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not identify the language.");
    } finally {
      setBusy(false);
    }
  }
  function apply(language: string, probability: number) {
    return save(async () => {
      const applyTag = audio ? api.applyLanguage : api.applySubtitleLanguage;
      const response = await applyTag(item.id, track.index, language, probability);
      if (!response.item) throw new Error("Polisharr could not save the language tag.");
      return response.item;
    });
  }
  return (
    <details className="track-language">
      <summary>Identify language</summary>
      <fieldset disabled={busy}>
        <label>
          Start time{" "}
          <Input
            aria-label={`Start time for track ${track.index}`}
            placeholder="mm:ss"
            value={clock}
            onChange={(e) => setClock(e.target.value)}
          />
        </label>
        <Button variant="outline" onClick={() => void identify()}>
          {busy ? "Checking…" : "Check clip"}
        </Button>
        {audio &&
          times.map((t) => (
            <Button key={t} variant="outline" onClick={() => void identify(formatClipClock(t))}>
              {formatClipClock(t)}
            </Button>
          ))}
        {error && <p role="alert">{error}</p>}
        {result &&
          (result.ok && result.language && result.probability != null ? (
            <div>
              <Button variant="outline" onClick={() => void apply(result.language!, result.probability!)}>
                Tag as {result.languageName || languageName(result.language)} ({Math.round(result.probability * 100)}%)
              </Button>
              <p>Polisharr saves the label now and writes it to the output when you process the file.</p>
            </div>
          ) : (
            <p>{result.reason || "Could not identify the language. Try another clip."}</p>
          ))}
      </fieldset>
    </details>
  );
}

export function TrackLanguage(props: Props) {
  const { track, audio, pgs } = props;
  if (!isUntaggedTrack(track) || track.languagePending) return null;
  if ("channels" in track) {
    if (untaggedAudioNeedsLanguageIdHint(track, audio, false)) return <small>{MISSING_WHISPER_LID}</small>;
    if (!canIdentifyLanguage(track, audio, false)) return null;
  } else if (!canIdentifySubtitle(track, false, pgs)) {
    return isImageSubtitle(track.codec) ? <small>Language detection is unavailable for these image subtitles.</small> : null;
  }
  return <IdentifyTrack {...props} />;
}
