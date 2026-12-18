import { useState } from "react";
import { Icons } from "./icons";
import { ActionNote } from "./ui";
import { api } from "../api";

export function RefreshLibrary({ onDone }: { onDone?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [failed, setFailed] = useState(false);

  async function run() {
    setBusy(true);
    setMsg("");
    try {
      const result = await api.refresh();
      setFailed(Boolean(result.errors.length));
      setMsg(result.errors.length ? result.errors.join(" ") : "Movie and series lists updated.");
      onDone?.();
    } catch (error) {
      setFailed(true);
      setMsg(error instanceof Error ? error.message : "Refresh failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      <button className="btn" type="button" disabled={busy} onClick={() => void run()}>
        {Icons.refresh()}
        {busy ? "Refreshing…" : "Refresh library"}
      </button>
      {msg && <ActionNote tone={failed ? "bad" : "ok"}>{msg}</ActionNote>}
    </div>
  );
}
