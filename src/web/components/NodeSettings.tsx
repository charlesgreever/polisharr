import type { Dispatch, SetStateAction } from "react";
import { api, type ClusterNode } from "../api";
import { FIELD_CONTROL } from "../settings-copy";
import { ANY_OPEN_NODE_ID } from "../encode-node";
import type { SettingsModel } from "../use-settings-form";
import { ActionSlot, Field } from "./SettingRow";
import { SecretControl } from "./SecretControl";
import { Pill } from "./ui";

function nodeBuildText(node: ClusterNode): string {
  const polisharr = node.version.trim();
  const ffmpeg = node.ffmpegVersion?.trim() ?? "";
  const build = [polisharr, ffmpeg ? `ffmpeg ${ffmpeg}` : ""].filter(Boolean).join(" · ");
  return build ? ` · ${build}` : "";
}

export function NodeSettings({
  model,
  nodes,
  setNodes,
  nodeError,
}: {
  model: SettingsModel;
  nodes: ClusterNode[];
  setNodes: Dispatch<SetStateAction<ClusterNode[]>>;
  nodeError: string;
}) {
  const { data, notes, setNote, persist, saving, setSaved, reload } = model;
  return (
    <>
      <div className="prefs-block" data-setting="machines">
        <h3>Job Assignment</h3>
        <p>
          Each node is a computer that can process files. Choose how many jobs each computer can run at once. Changes save immediately.
          Drain lets running jobs finish and holds new work. Move waiting jobs before removing a node.
        </p>
        {nodeError && (
          <p role="alert" className="form-error">
            {nodeError}
          </p>
        )}
        {nodes.length > 1 && (
          <>
            <Field
              label="Default encode node"
              tip="Saves immediately for new jobs. A named default waits for that machine. Any open node uses the next free capable slot. Jobs already in Queue keep the node they were given."
            >
              <select
                className={FIELD_CONTROL}
                value={
                  data.defaultEncodeNodeId === ANY_OPEN_NODE_ID ? ANY_OPEN_NODE_ID : data.defaultEncodeNodeId || data.thisNodeId || ""
                }
                onChange={(event) => {
                  void persist(
                    "nodes-default",
                    { defaultEncodeNodeId: event.target.value },
                    "Default encode node saved. Jobs already in Queue keep the node they were given.",
                  );
                }}
                disabled={!!saving}
              >
                <option value={ANY_OPEN_NODE_ID}>Any open node</option>
                {nodes.map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.name}
                    {node.online ? "" : " (offline)"}
                  </option>
                ))}
              </select>
            </Field>
            <ActionSlot notes={notes} id="nodes-default" />
          </>
        )}
        <ul className="machine-list">
          {nodes.map((node) => (
            <li
              key={node.id}
              className="space-y-2 rounded-lg border border-gray-200 bg-white px-3 py-3 dark:border-gray-800 dark:bg-white/[0.03]"
            >
              <div className="flex flex-wrap items-center gap-2">
                <div className="font-medium text-ink">{node.name}</div>
                <Pill tone={node.online ? "good" : "neutral"}>{node.online ? "Online" : "Offline"}</Pill>
                {!node.enabled && <Pill tone="warn">Drained</Pill>}
              </div>
              <div className="text-muted">
                {node.roleLabel} · {node.hardwareLabel}
                {nodeBuildText(node)}
              </div>
              <div className="text-sm tabular-nums text-ink">
                {node.online ? (node.runningCount ? `Running ${node.runningCount} of ${node.concurrency} jobs` : "Idle") : "Offline"}
                {node.runningTitles?.length ? ` · ${node.runningTitles.join(", ")}` : ""}
              </div>
              <div className="flex flex-wrap items-end gap-3">
                <label className="block text-sm">
                  <span className="mb-1 block font-medium text-muted">Concurrent jobs</span>
                  <select
                    className="h-10 w-24"
                    value={node.concurrency}
                    onChange={(event) => {
                      const concurrency = Number(event.target.value);
                      void api
                        .saveNode(node.id, { concurrency })
                        .then((result) => {
                          setNodes((current) => current.map((row) => (row.id === node.id ? result.node : row)));
                          setNote(`node:${node.id}`, "ok", "Node slots saved.");
                        })
                        .catch((error: Error) => setNote(`node:${node.id}`, "bad", error.message));
                    }}
                  >
                    {Array.from({ length: 16 }, (_, i) => (
                      <option key={i} value={i + 1}>
                        {i + 1}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  className="btn-secondary h-10"
                  type="button"
                  onClick={() => {
                    void api
                      .saveNode(node.id, { enabled: !node.enabled })
                      .then((result) => {
                        setNodes((current) => current.map((row) => (row.id === node.id ? result.node : row)));
                        setNote(
                          `node:${node.id}`,
                          "ok",
                          result.node.enabled
                            ? `${node.name} can take new jobs.`
                            : `${node.name} is drained. Waiting jobs stay assigned.`,
                        );
                      })
                      .catch((error: Error) => setNote(`node:${node.id}`, "bad", error.message));
                  }}
                >
                  {node.enabled ? "Drain" : "Enable"}
                </button>
                {!node.thisNode && (
                  <button
                    className="btn-secondary danger h-10"
                    type="button"
                    onClick={() => {
                      if (!window.confirm(`Remove ${node.name}? An online worker can rejoin automatically.`)) return;
                      void api
                        .deleteNode(node.id)
                        .then((payload) => {
                          setNodes(payload.nodes);
                          if (payload.defaultEncodeNodeId !== data.defaultEncodeNodeId) {
                            setSaved((current) => current && { ...current, defaultEncodeNodeId: payload.defaultEncodeNodeId });
                          }
                          setNote("nodes-removed", "ok", `${node.name} removed.`);
                        })
                        .catch((error: Error) => setNote(`node:${node.id}`, "bad", error.message));
                    }}
                  >
                    Remove
                  </button>
                )}
              </div>
              <ActionSlot notes={notes} id={`node:${node.id}`} />
            </li>
          ))}
        </ul>
        <ActionSlot notes={notes} id="nodes-removed" />
      </div>
      <div className="prefs-block" data-setting="cluster">
        <h3>Add a Worker</h3>
        <p>
          Set <code>POLISHARR_ROLE=master</code> on the computer with your library. Give the worker the cluster token so it can join
          and take jobs.
        </p>
        <SecretControl
          name="cluster token"
          exists={data.hasClusterToken}
          generate={async () => (await api.mintClusterToken()).token}
          reload={reload}
        />
      </div>
    </>
  );
}
