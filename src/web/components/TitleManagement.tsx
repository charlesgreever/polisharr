import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, type LibraryRow } from "../api";
import { arrAppName, replaceSearchConfirm, requestReplacement, untrackConfirm } from "../library-replace";
import { copyVideoOnly } from "../title-changes";
import { isUntaggedTrack } from "../title-plan";
import { Button } from "./controls";
import { Icons } from "./icons";

type Props = { item: LibraryRow; preferredLanguage: string; additionalLanguages?: string[]; locked: boolean };

export function TitleManagement({ item, preferredLanguage, additionalLanguages = [], locked }: Props) {
  const navigate = useNavigate();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const app = arrAppName(item.type);
  const series = item.type === "episode";
  const kind = series ? "series" : "movie";
  const report = item.report;
  const audio = report?.audio.filter((t) => t.channels > 0) ?? [];
  const wrongLanguage = audio.length === 1 && !isUntaggedTrack(audio[0]) && ![preferredLanguage, ...additionalLanguages].includes(audio[0].language);
  const incompatible = copyVideoOnly(item);
  const search = item.suggestion?.actions.some((a) => a === "search_language" || a === "search_release");
  async function run(action: "untrack" | "replace-search" | "search-preferred") {
    const title = (series && item.showTitle) || item.displayTitle;
    const confirmation = action === "untrack" ? untrackConfirm(app, title, kind) : replaceSearchConfirm(app, item.sharedFileLabel);
    if (!window.confirm(confirmation)) return;
    setBusy(true);
    setError("");
    try {
      if (action === "untrack") await api.untrackItem(item.id);
      else await requestReplacement(item.id, action);
      navigate(series ? "/series" : "/movies");
    } catch (e) {
      setError(e instanceof Error ? e.message : `Could not update ${app}.`);
      setBusy(false);
    }
  }
  return (
    <details className="file-panel file-manage" id="manage-file">
      <summary>
        {Icons.chevron()}Replace or Remove Files in {app}
      </summary>
      <fieldset disabled={busy}>
        <p>{app} deletes this file before searching for another copy.</p>
        {!locked && (wrongLanguage || incompatible || search) && (
          <Button variant="destructive" onClick={() => void run("search-preferred")}>
            {incompatible ? "Search for an HDR10 or Dolby Vision 8 release" : "Search for a preferred-language copy"}
          </Button>
        )}
        <Button variant="destructive" onClick={() => void run("replace-search")}>
          Replace this file
        </Button>
        <p>
          {app} stops tracking this {kind} and deletes {series ? "every episode in the series" : "its files"}.
        </p>
        <Button variant="destructive" onClick={() => void run("untrack")}>
          Remove this {kind} from {app}
        </Button>
        {error && <p role="alert">{error}</p>}
      </fieldset>
    </details>
  );
}
