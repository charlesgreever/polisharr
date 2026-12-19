import { useState } from "react";
import { ActionNote } from "./ui";
import type { Note } from "../use-settings-form";

export function SecretControl({
  name,
  exists,
  generate,
  reload,
}: {
  name: string;
  exists?: boolean;
  generate: () => Promise<string>;
  reload: () => Promise<void>;
}) {
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>();
  const rotate = Boolean(exists || secret);
  async function issue() {
    if (rotate && !window.confirm(`Replace the ${name}? Anything using the old value will need the new one.`)) return;
    setBusy(true);
    try {
      setSecret(await generate());
      setNote({ tone: "ok", text: "Copy it now. Polisharr cannot show it again after you leave Settings." });
      await reload();
    } catch (cause) {
      setNote({ tone: "bad", text: cause instanceof Error ? cause.message : "Could not generate a new value." });
    } finally {
      setBusy(false);
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(secret);
      setNote({ tone: "ok", text: "Copied to clipboard." });
    } catch {
      setNote({ tone: "bad", text: "Select the value and copy it manually. Clipboard access is unavailable." });
    }
  }
  return (
    <>
      {secret ? (
        <div className="secret-value">
          <code>{secret}</code>
          <button type="button" className="btn-secondary" onClick={() => void copy()}>
            Copy
          </button>
        </div>
      ) : (
        <p>
          {exists
            ? "Polisharr already has one. After rotating it, update every client that uses the old value."
            : "Save the new value somewhere private. Polisharr shows it only once."}
        </p>
      )}
      <button className="btn" type="button" disabled={busy} onClick={() => void issue()}>
        {rotate ? "Rotate" : "Generate"} {name}
      </button>
      {note && <ActionNote tone={note.tone}>{note.text}</ActionNote>}
    </>
  );
}
