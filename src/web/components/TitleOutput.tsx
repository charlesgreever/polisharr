import { Link } from "react-router-dom";
import { formatSize, type ExecutablePlan, type LibraryRow, type NodesPayload } from "../api";
import { ANY_OPEN_NODE_ID, capableEncodeNodes, encodeNeedFromPlan } from "../encode-node";
import { containerName, sizePreview, trackCounts, videoResult, type TitleDraft } from "../title-changes";
import { codecName } from "./FileComparison";
import { EncodeNodeSelect } from "./EncodeNodeSelect";
import { Button, NativeSelect } from "./controls";
import { Icons } from "./icons";

export type PreviewState = { plan: ExecutablePlan | null; pending?: boolean; errors?: string[]; unchanged?: boolean };
type Props = {
  item: LibraryRow;
  preview: PreviewState;
  custom: boolean;
  nodes: NodesPayload;
  nodeId: string;
  selectNode: (value: string) => void;
  writeMode: TitleDraft["writeMode"];
  changeWriteMode: (value: TitleDraft["writeMode"]) => void;
  defaultMode: ExecutablePlan["writeMode"];
  nodeError?: string;
  queue: (nodeId?: string) => void;
  busy: boolean;
  error: string;
};

function OutputSize({ source, plan }: { source: number; plan: ExecutablePlan }) {
  const { bytes, label } = sizePreview(plan);
  const percent = bytes && source > 0 ? Math.round((Math.abs(source - bytes) * 100) / source) : 0;
  const max = Math.max(source, bytes || 0, 1);
  return (
    <div className="output-size">
      <div>
        Original size <strong>{source > 0 ? formatSize(source) : "Unknown"}</strong>
      </div>
      {bytes && source > 0 ? (
        <div className="size-track">
          <span style={{ width: `${(source / max) * 100}%` }} />
        </div>
      ) : null}
      <div>
        {label} <strong>{bytes ? formatSize(bytes) : "After processing"}</strong>
      </div>
      {bytes && source > 0 ? (
        <>
          <div className="size-track">
            <span style={{ width: `${(bytes / max) * 100}%` }} />
          </div>
          {percent > 0 && (
            <p>
              {label} is {formatSize(Math.abs(source - bytes))} ({percent}%) {bytes < source ? "below" : "above"} the original.
            </p>
          )}
        </>
      ) : null}
    </div>
  );
}

function PlanComparison({ item, plan }: { item: LibraryRow; plan: ExecutablePlan }) {
  const report = item.report;
  const rows: { name: string; before: string; after: string; summary?: string }[] = [
    { name: "Container", before: containerName(item.path), after: plan.container.toUpperCase() },
    { name: "Video", before: codecName(report?.videoCodec ?? null) || "Unknown", after: videoResult(plan.video) },
  ];
  if (report?.listingState === "complete") {
    for (const [name, tracks] of [
      ["Audio", report.audio],
      ["Subtitles", report.subtitles],
    ] as const) {
      const counts = trackCounts(tracks, plan);
      rows.push({ name, before: String(tracks.length), after: String(counts.total), summary: counts.summary });
    }
  }
  return (
    <div className="output-preview" aria-live="polite">
      <OutputSize source={item.sizeBytes} plan={plan} />
      <table aria-label="File comparison">
        <thead>
          <tr>
            <th>File</th>
            <th>Before</th>
            <th>Planned</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            return (
              <tr key={row.name}>
                <th scope="row">{row.name}</th>
                <td>{row.before}</td>
                <td>
                  {row.after}
                  {row.summary && <span>{row.summary}</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function WriteDestination({ item, preview, custom, writeMode, changeWriteMode, defaultMode }: Props) {
  const plan = preview.plan;
  const direct = plan ? plan.writeMode === "direct" : (writeMode === "default" ? defaultMode : writeMode) === "direct";
  const follows = plan ? !plan.writeModeLocked : writeMode === "default";
  const started = item.existingWork?.status === "running";
  if (item.existingWork?.destination === "review") return <p>The original stays in your library until you choose Keep in Review.</p>;
  return (
    <div className="file-destination">
      {custom && (
        <label>
          When processing finishes
          <NativeSelect
            value={writeMode}
            onChange={(e) => {
              const value = e.target.value;
              if (value === "default" || value === "sidecar" || value === "direct") changeWriteMode(value);
            }}
          >
            <option value="default">Use Settings ({defaultMode === "direct" ? "Direct write" : "Review"})</option>
            <option value="sidecar">Save a copy for Review</option>
            <option value="direct">Replace original after checks</option>
          </NativeSelect>
        </label>
      )}
      <div className={direct ? "plan-alert" : "output-note"}>
        <strong>{direct ? "Direct write" : "Save a copy for Review"}</strong>
        <p>
          {direct
            ? "Polisharr replaces the original after the file passes its checks. This skips Review."
            : "The original stays in your library until you choose Keep in Review."}
        </p>
        {follows && !started && <p>Follows Settings when the job starts.</p>}
      </div>
    </div>
  );
}

function outputHeading(work: LibraryRow["existingWork"]) {
  if (!work) return "Output Preview";
  if (work.status === "keeping") return "Replacing Original";
  if (work.status === "discarding") return "Discarding Copy";
  if (work.status === "waiting") return "Waiting to Replace";
  if (work.destination === "review") return "Ready for Review";
  if (work.status === "paused") return "Paused in Queue";
  if (work.status === "held") return "On Hold";
  if (work.status === "running") return "Processing";
  return "In Queue";
}

function WorkLink({ work }: { work: NonNullable<LibraryRow["existingWork"]> }) {
  const review = work.destination === "review";
  return (
    <Link className="btn" to={review ? "/review" : "/queue"}>
      Open {review ? "Review" : "Queue"} {Icons.arrow()}
    </Link>
  );
}

function PreviewMessage({ preview }: { preview: PreviewState }) {
  if (preview.pending)
    return (
      <div className="plan-pending" role="status">
        Checking your changes…
      </div>
    );
  if (preview.unchanged) return <p>Choose a video or track change to preview the output.</p>;
  if (!preview.plan)
    return (
      <div role="alert">
        {preview.errors?.map((message, i) => (
          <p key={i}>{message}</p>
        ))}
      </div>
    );
  return null;
}

export function TitleOutput(props: Props) {
  const { preview, item, nodes, nodeId, selectNode, queue, error, busy } = props;
  const { plan } = preview;
  const need = encodeNeedFromPlan(plan);
  const capable = capableEncodeNodes(nodes.nodes, need);
  const selected = nodeId === ANY_OPEN_NODE_ID || capable.some((n) => n.id === nodeId) ? nodeId : (capable[0]?.id ?? ANY_OPEN_NODE_ID);
  const unavailable = Boolean(plan && nodes.nodes.length && !capable.length);
  const work = item.existingWork;
  return (
    <aside className="file-panel file-output" id="plan-output" tabIndex={-1}>
      <h2>
        {Icons.layers()}
        {outputHeading(work)}
      </h2>
      {plan && <PlanComparison item={item} plan={plan} />}
      {work ? (
        <>
          {plan ? (
            <WriteDestination {...props} />
          ) : (
            <p>Open {work.destination === "queue" ? "Queue" : "Review"} for details about this file.</p>
          )}
          <WorkLink work={work} />
        </>
      ) : (
        <>
          <PreviewMessage preview={preview} />
          <WriteDestination {...props} />
          {props.nodeError && (
            <p className="plan-alert">Could not load encode nodes. {props.nodeError} Polisharr will use the default node selection.</p>
          )}
          <EncodeNodeSelect
            nodes={nodes.nodes}
            value={selected}
            need={need}
            defaultNodeId={nodes.defaultEncodeNodeId}
            disabled={!plan}
            onChange={selectNode}
          />
          {unavailable && nodes.nodes.length === 1 && (
            <p role="alert">This computer cannot encode {need.toUpperCase()}. Choose another video mode or check Settings.</p>
          )}
          {error && <p role="alert">{error}</p>}
          <Button disabled={!plan || busy || unavailable} onClick={() => queue(nodes.nodes.length > 1 ? selected : undefined)}>
            {Icons.queue()}
            {busy ? "Saving…" : "Queue this plan"}
          </Button>
        </>
      )}
    </aside>
  );
}
