import { pollWhileVisible } from "../poll";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { isQueueFilter, queueViews, type QueueCounts, type QueueFilter, type QueueSummary, type QueueView } from "../../queue-view";
import { api, cachedGet, formatSize, type ClusterNode, type JobRow, type LibraryPage, type NodesPayload } from "../api";
import { EncodeNodeSelect } from "../components/EncodeNodeSelect";
import { ANY_OPEN_NODE_ID, encodeNeedFromPlan } from "../encode-node";
import { ActionMenu, StateLabel } from "../components/ListControls";
import { Icons } from "../components/icons";
import { PagedListControls } from "../components/PagedListControls";
import { PageHead } from "../components/Shell";
import { Tip } from "../components/ui";
import { usePagedList } from "../use-paged-list";

type QueueAssignment = {
  assignedNodeName?: string | null;
  assignedNodeId?: string | null;
  waitingForNode?: boolean;
  waitingReason?: JobRow["waitingReason"];
  status: string;
  playbackHold?: { sentence?: string | null; detail?: string | null; observedAt?: number | null } | null;
};

export function queueNodeLine(job: QueueAssignment): string | null {
  if (job.playbackHold?.detail) return job.playbackHold.detail;
  if (job.waitingReason === "busy" && job.assignedNodeName) return `Waiting for ${job.assignedNodeName} (busy)`;
  if (job.waitingForNode && job.assignedNodeName) return `Waiting for ${job.assignedNodeName}`;
  if ((job.status === "queued" || job.status === "held") && job.assignedNodeId == null && !job.assignedNodeName) {
    return "Any open node";
  }
  if (!job.assignedNodeName) return null;
  return `On ${job.assignedNodeName}`;
}

export function queueWaitingStatus(job: QueueAssignment): string {
  if (job.status === "paused") return "Paused";
  if (job.status === "held") return "Waiting for off-peak hours";
  if (job.waitingReason === "av1") return "Waiting for an AV1 encoder";
  if (job.waitingReason === "missing") return "The assigned node is missing";
  if (job.playbackHold?.sentence) return job.playbackHold.sentence;
  if (job.waitingReason === "offline" && job.assignedNodeName) return `${job.assignedNodeName} is offline`;
  if (job.waitingReason === "busy" && job.assignedNodeName) return `Waiting for ${job.assignedNodeName} (busy)`;
  if (job.waitingForNode && job.assignedNodeName) return `Waiting for ${job.assignedNodeName}`;
  if (job.assignedNodeId == null && !job.assignedNodeName) return "Any open node";
  return job.status;
}

export function queueFinishedWhen(at: number | null | undefined): string {
  if (at == null) return "";
  return new Date(at).toLocaleString();
}

function useQueueJobs() {
  const [params, setParams] = useSearchParams();
  const value = params.get("view");
  const requested = isQueueFilter(value) ? value : null;
  const cacheKey = `/api/jobs?offset=0&limit=50&view=${requested ?? "auto"}`;
  const cachedPage = cachedGet<LibraryPage<JobRow>>(cacheKey);
  const cachedQueue = cachedPage?.queue;
  const [initialView, setInitialView] = useState<QueueFilter | undefined>(() => (requested ? undefined : cachedQueue?.view));
  const [summary, setSummary] = useState<QueueSummary | undefined>(cachedQueue);
  const viewParam = requested ?? initialView ?? "auto";
  const list = usePagedList({
    queryKey: requested ?? "auto",
    cacheKey,
    loadPage: (offset, limit, signal) => api.jobs(offset, limit, viewParam, signal),
    onPage: ({ queue }) => {
      if (!queue) return;
      // A job finishing during a poll should never switch the list under the operator.
      if (!requested && !initialView) setInitialView(queue.view);
      setSummary(queue);
    },
    keyOf: (row: JobRow) => row.id,
    pollMs: 1000,
  });
  const filter = requested ?? initialView ?? "active";
  const view = filter === "failed" ? "finished" : filter;
  const activeSummary = summary?.view === filter ? summary : cachedQueue?.view === filter ? cachedQueue : summary;
  const items = activeSummary?.view === filter ? list.items : [];
  const top = useRef<HTMLElement>(null);
  function select(next: QueueFilter) {
    top.current?.scrollIntoView({ block: "start" });
    setParams({ view: next });
  }
  return { top, list, items, view, failedOnly: filter === "failed", counts: activeSummary?.counts, select };
}

export function QueuePage() {
  const { top, list, items, view, failedOnly, counts, select } = useQueueJobs();
  const cachedNodes = cachedGet<NodesPayload>("/api/nodes");
  const [nodes, setNodes] = useState<ClusterNode[]>(cachedNodes?.nodes ?? []);
  const [defaultNodeId, setDefaultNodeId] = useState(cachedNodes?.defaultEncodeNodeId ?? "");
  const [nodeError, setNodeError] = useState(false);
  const [mutationError, setMutationError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => pollWhileVisible(8000, async (signal) => {
    try {
      const payload = await api.nodes(signal);
      if (signal.aborted) return;
      setNodes(payload.nodes);
      setDefaultNodeId(payload.defaultEncodeNodeId);
      setNodeError(false);
    } catch {
      if (!signal.aborted) setNodeError(true);
    }
  }), []);
  const waitingIds = view === "queued" ? items.map((job) => job.id) : [];
  const activeCount = counts ? counts.active + counts.queued : 0;
  const finishedCount = counts?.finished ?? 0;

  async function moveJob(id: string, delta: number) {
    const index = waitingIds.indexOf(id);
    const next = index + delta;
    if (index < 0 || next < 0 || next >= waitingIds.length) return;
    const ids = [...waitingIds];
    const [moved] = ids.splice(index, 1);
    if (!moved) return;
    ids.splice(next, 0, moved);
    await mutate(() => api.reorderJobs(ids));
  }

  async function mutate(action: () => Promise<unknown>) {
    setBusy(true);
    setMutationError("");
    try {
      await action();
      await list.refresh();
    } catch (cause) {
      setMutationError(cause instanceof Error ? cause.message : "Queue could not be updated.");
    } finally {
      setBusy(false);
    }
  }

  const actions = { busy, waitingIds, nodes, defaultNodeId, onMove: moveJob, onMutate: mutate };
  const section = sections[view];
  return (
    <section className="collection queue-page" ref={top}>
      <PageHead title="Queue">
        <div className="button-row">
          {view === "finished" && !failedOnly && finishedCount > 0 && (
            <button className="btn-secondary" type="button" disabled={busy} onClick={() => {
              if (window.confirm(`Remove all ${finishedCount} finished jobs from Queue? History and copies in Review will stay available.`)) {
                void mutate(api.clearFinishedJobs);
              }
            }}>
              {Icons.clear()} Clear finished
            </button>
          )}
          {view !== "finished" && activeCount > 0 && (
            <button className="btn-secondary danger" type="button" disabled={busy} onClick={() => {
              if (window.confirm(`Cancel all work (${counts?.active} active, ${counts?.queued} queued, including paused jobs)? Polisharr will delete unfinished copies and keep the original files.`)) {
                void mutate(api.cancelAll);
              }
            }}>
              {Icons.stop()} Cancel all ({activeCount})
            </button>
          )}
        </div>
      </PageHead>
      {nodeError ? <p className="form-error">Could not refresh the machine status. Retrying…</p>
        : nodes.length > 0 && <NodeStatus nodes={nodes} />}
      <QueueViews view={view} counts={counts} select={select} />
      {view === "finished" && (
        <div className="queue-results">
          <div className="work-filter">
            {(failedOnly || Boolean(counts?.failed)) && (
              <div role="group" aria-label="Finished jobs">
                <button type="button" aria-pressed={!failedOnly} onClick={() => select("finished")}>All results</button>
                <button type="button" aria-pressed={failedOnly} onClick={() => select("failed")}>Failed ({counts?.failed ?? 0})</button>
              </div>
            )}
          </div>
          <Link className="section-link" to="/history">View file history {Icons.arrow()}</Link>
        </div>
      )}
      {mutationError && <p className="form-error" role="alert">{mutationError}</p>}
      {!list.loaded && list.loading && <div className="empty">Loading jobs…</div>}
      {list.loaded && !items.length && !list.error && (
        <div className="list-panel decision-empty">
          {section.icon()}
          <strong>{failedOnly ? "No failed jobs" : section.empty}</strong>
          {view === "finished" ? <p>File history and copies in Review stay available when you clear finished jobs.</p>
            : view === "active" && counts?.queued ? <Link className="section-link" to="?view=queued">Check waiting jobs {Icons.arrow()}</Link>
            : view === "active" && counts?.finished ? <Link className="section-link" to="?view=finished">See finished jobs {Icons.arrow()}</Link>
            : <Link className="section-link" to="/suggestions">Browse suggestions {Icons.arrow()}</Link>}
        </div>
      )}
      {items.length > 0 && (
        <QueueSection label={failedOnly ? "Failed Jobs" : section.heading} count={list.total} tip={section.tip}
          action={view === "queued" && nodes.length > 1 && (
              <button className="btn-secondary" type="button" disabled={busy} onClick={() => void mutate(api.moveWaitingToOpenNodes)}>
                {Icons.replace()} Move waiting jobs to open nodes
              </button>
            )}>
          {items.map((job) => <QueueJob key={job.id} job={job} actions={actions} kind={section.kind} />)}
        </QueueSection>
      )}
      <PagedListControls loading={list.loading} error={list.error} nextOffset={list.nextOffset} noun="jobs" onLoadMore={list.loadMore} onRetry={list.reload} />
    </section>
  );
}

const sections = {
  active: {
    label: "Active", heading: "Working Now", kind: "working", icon: Icons.tracks,
    empty: "No jobs are running",
    tip: "The bar shows progress on this file. Direct write replaces the original after checks pass. Review lets you check the copy first.",
  },
  queued: {
    label: "Queued", heading: "Waiting to Start", kind: "waiting", icon: Icons.queue,
    empty: "No jobs are waiting",
    tip: "Move jobs up or down to change their order. Pause keeps a job in the queue. Cancel leaves the original in place.",
  },
  finished: {
    label: "Finished", heading: "Recent Results", kind: "finished", icon: Icons.history,
    empty: "No finished jobs to show",
    tip: "Check History for file replacements. Removing a job here keeps its history and any copy in Review.",
  },
} as const;

function queueHint(view: QueueView, counts: QueueCounts) {
  if (view === "active") return counts.active ? "Processing now" : "Idle";
  if (view === "finished") return counts.failed ? `${counts.failed} failed` : "Most recent first";
  return [counts.paused && `${counts.paused} paused`, counts.held && `${counts.held} off-peak`].filter(Boolean).join(" · ") || "In queue order";
}

function QueueViews({ view, counts, select }: {
  view: QueueView; counts?: QueueCounts; select: (view: QueueView) => void;
}) {
  return (
    <div className="queue-views" role="group" aria-label="Queue status">
      {queueViews.map((key) => (
        <button type="button" key={key} aria-pressed={view === key} onClick={() => select(key)}>
          <span>{sections[key].icon()}{sections[key].label}</span>
          <strong>{counts ? counts[key].toLocaleString() : "…"}</strong>
          <small className={key === "finished" && counts?.failed ? "has-failure" : undefined}>
            {counts && queueHint(key, counts)}
          </small>
        </button>
      ))}
    </div>
  );
}

function NodeStatus({ nodes }: { nodes: ClusterNode[] }) {
  return (
    <div className="node-status" aria-label="Encode nodes">
      {nodes.map((node) => {
        const running = node.runningCount ?? 0;
        const state = !node.online ? "Offline" : !node.enabled ? "Drained" : running ? `${running} of ${node.concurrency} busy` : "Idle";
        return (
          <span key={node.id}>
            {Icons.node()} <strong>{node.name}</strong>
            <StateLabel tone={!node.online || !node.enabled ? "warn" : running ? "accent" : "good"}>{state}</StateLabel>
          </span>
        );
      })}
    </div>
  );
}

function QueueSection({ label, count, tip, action, children }: {
  label: string; count: number; tip: string; action?: ReactNode; children: ReactNode;
}) {
  return (
    <section className="queue-section">
      <div className="queue-heading">
        <h2>{label} <span>{count.toLocaleString()}</span><Tip label={label}>{tip}</Tip></h2>
        {action}
      </div>
      <div className="list-panel">{children}</div>
    </section>
  );
}

type JobActions = {
  busy: boolean;
  waitingIds: string[];
  nodes: ClusterNode[];
  defaultNodeId: string;
  onMove: (id: string, delta: number) => Promise<void>;
  onMutate: (action: () => Promise<unknown>) => Promise<void>;
};

type JobKind = "working" | "waiting" | "finished";

const reviewLabels: Record<NonNullable<JobRow["reviewStatus"]>, string> = {
  pending: "Awaiting review",
  waiting: "Waiting to replace",
  keeping: "Replacing original",
  discarding: "Discarding copy",
};

function QueueJob({ job, kind, actions }: { job: JobRow; kind: JobKind; actions: JobActions }) {
  const [log, setLog] = useState<string | null>(null);
  const [loadingLog, setLoadingLog] = useState(false);
  const [logError, setLogError] = useState("");
  async function readLog() {
    setLoadingLog(true);
    setLogError("");
    try {
      const result = await api.jobLogs(job.id);
      setLog(result.log || "This job has no log entries.");
    } catch (cause) {
      setLogError(cause instanceof Error ? cause.message : "Could not load the log.");
    } finally {
      setLoadingLog(false);
    }
  }

  const logButton = (
    <button type="button" className="btn-secondary" disabled={loadingLog} aria-expanded={log != null}
      onClick={() => log == null ? void readLog() : setLog(null)}>
      {Icons.logs()} {loadingLog ? "Loading…" : log == null ? "Logs" : "Hide logs"}
    </button>
  );
  const cancel = (
    <button type="button" className="btn-secondary" disabled={actions.busy} onClick={() => void actions.onMutate(() => api.cancel(job.id))}>
      {Icons.close()} Cancel
    </button>
  );
  const node = job.assignedNodeName;
  return (
    <article className={`queue-job job-${kind}`}>
      <div className="job-main">
        <div className="job-title">
          {kind === "waiting" && <span className="queue-position">#{actions.waitingIds.indexOf(job.id) + 1}</span>}
          {job.href ? <Link to={job.href}>{job.displayTitle}</Link> : job.displayTitle}
          <small>{planLabel(job)}</small>
        </div>
        {kind === "working" && <span className="job-node">{node && <>{Icons.node()} {queueNodeLine(job)}</>}</span>}
        {kind === "waiting" && <WaitingStatus job={job} />}
        {kind === "finished" && (
          <div>
            {job.status === "succeeded" && job.reviewStatus ? (
              <Link to="/review" className="section-link">{reviewLabels[job.reviewStatus]} {Icons.arrow()}</Link>
            ) : (
              <StateLabel tone={job.status === "failed" ? "bad" : job.status === "succeeded" ? "good" : "neutral"}>
                {job.status === "succeeded" ? "Completed" : job.status === "failed" ? "Failed" : "Cancelled"}
              </StateLabel>
            )}
            <small>{[node, queueFinishedWhen(job.finishedAt)].filter(Boolean).join(" · ")}</small>
          </div>
        )}
        <div className="button-row job-actions">
          {kind === "waiting" ? <WaitingActions job={job} actions={actions} logButton={logButton} cancel={cancel} /> : logButton}
          {kind === "working" && cancel}
          {kind === "finished" && (
            <button className="btn-secondary" type="button" disabled={actions.busy} onClick={() => void actions.onMutate(() => api.removeJob(job.id))}>
              {Icons.trash()} Remove
            </button>
          )}
        </div>
      </div>
      {kind === "working" && <JobProgress job={job} />}
      {job.error && job.error !== "Cancelled." && <p className="job-problem">{job.error}</p>}
      {job.warning && <p className="job-warning">{job.warning}</p>}
      {job.promoteError && <p className="job-warning">{job.promoteError}</p>}
      {logError && <p className="job-problem" role="alert">{logError}</p>}
      {log != null && (
        <div className="job-log">
          <div className="button-row">
            <strong>Job Log</strong>
            <button type="button" className="btn-secondary" disabled={loadingLog} onClick={() => void readLog()}>{Icons.refresh()} Refresh</button>
            <button type="button" className="btn-secondary" onClick={() => setLog(null)}>{Icons.close()} Close</button>
          </div>
          <pre>{log}</pre>
        </div>
      )}
    </article>
  );
}

function WaitingStatus({ job }: { job: JobRow }) {
  const status = queueWaitingStatus(job);
  const waiting = status === "queued" || status === "Any open node";
  const reason = waiting ? "Waiting for a slot" : status;
  const node = job.assignedNodeName ?? (job.assignedNodeId == null ? "Any open node" : "");
  return (
    <div>
      <StateLabel tone={job.status === "queued" && !job.playbackHold && !job.waitingForNode ? "neutral" : "warn"}>{reason}</StateLabel>
      {node && !reason.includes(node) && <small>{node}</small>}
      {job.waitingReason === "missing" && (
        <small>{job.status !== "queued" && "The assigned node is missing. "}Choose “Move to an open node” under More actions.</small>
      )}
      {job.playbackHold?.detail && <small>{job.playbackHold.detail}</small>}
      {job.playbackHold && <Link className="section-link" to="/playback?view=observations">Check playback {Icons.arrow()}</Link>}
      {job.playbackHold?.observedAt != null && <small>Last check {new Date(job.playbackHold.observedAt).toLocaleString()}</small>}
    </div>
  );
}

function WaitingActions({ job, actions, logButton, cancel }: {
  job: JobRow; actions: JobActions; logButton: ReactNode; cancel: ReactNode;
}) {
  const paused = job.status === "paused";
  const index = actions.waitingIds.indexOf(job.id);
  return (
    <>
      <div className="reorder">
        <button type="button" className="btn-secondary" disabled={actions.busy || index <= 0}
          aria-label={`Move ${job.displayTitle} up`} title="Move up" onClick={() => void actions.onMove(job.id, -1)}>{Icons.up()}</button>
        <button type="button" className="btn-secondary" disabled={actions.busy || index === actions.waitingIds.length - 1}
          aria-label={`Move ${job.displayTitle} down`} title="Move down" onClick={() => void actions.onMove(job.id, 1)}>{Icons.down()}</button>
      </div>
      {job.status === "held" && (
        <button className="btn" type="button" disabled={actions.busy} onClick={() => void actions.onMutate(() => api.runNow(job.id))}>
          {Icons.play()} Run now
        </button>
      )}
      <button className={paused ? "btn" : "btn-secondary"} type="button" disabled={actions.busy}
        onClick={() => void actions.onMutate(() => paused ? api.resumeJob(job.id) : api.pauseJob(job.id))}>
        {paused ? Icons.play() : Icons.pause()} {paused ? "Resume" : "Pause"}
      </button>
      {cancel}
      <ActionMenu label={`More actions for ${job.displayTitle}`}>
        {(actions.nodes.length > 1 || job.waitingReason === "missing") && (
          <div role="group" aria-label="Machine assignment">
            <EncodeNodeSelect nodes={actions.nodes}
              value={job.assignedNodeId === null ? ANY_OPEN_NODE_ID : job.assignedNodeId ?? actions.defaultNodeId}
              defaultNodeId={actions.defaultNodeId} need={encodeNeedFromPlan(job.plan)} disabled={actions.busy}
              onChange={(id) => void actions.onMutate(() => api.assignJob(job.id, id))} />
            <button type="button" className="btn-secondary" disabled={actions.busy}
              onClick={() => void actions.onMutate(() => api.moveJobToOpenNode(job.id))}>
              {Icons.replace()} Move to an open node
            </button>
          </div>
        )}
        <div role="group" aria-label="Job details">{logButton}</div>
      </ActionMenu>
    </>
  );
}

function JobProgress({ job }: { job: JobRow }) {
  const percent = Math.max(0, Math.min(100, Math.round(job.progress * 100)));
  const [icon, phase] = phaseDisplay(job);
  return (
    <div className="progress-block">
      <div>{icon} {phase}<strong>{percent}%</strong></div>
      <progress value={percent} max={100} aria-label={`${phase} for ${job.displayTitle}`} />
    </div>
  );
}

function phaseDisplay(job: JobRow): [ReactNode, string] {
  switch (job.phase) {
    case "copying": return [Icons.layers(), "Copying the file"];
    case "muxing": return [Icons.tracks(), "Combining tracks"];
    case "creating_stereo": return [Icons.stereo(), "Creating stereo audio"];
    case "transcoding": return [Icons.film(), job.plan?.video?.codec ? `Encoding to ${job.plan.video.codec.toUpperCase()}` : "Encoding video"];
    case "finishing": return [Icons.review(), "Checking the finished file"];
    default: return [Icons.history(), "Preparing the job"];
  }
}

export function planLabel(job: JobRow): string {
  const video = job.plan?.video;
  const write = job.pendingWriteMode ?? job.dispatchedWriteMode ?? job.writeMode ?? job.plan?.writeMode;
  const codec = video?.codec?.toUpperCase() ?? "Video";
  const aim = video?.kind === "size" ? `${codec} · ${video.targetBytes ? formatSize(video.targetBytes) + " target" : "Target size"}`
    : video?.kind === "quality" ? `${codec} · Quality ${video.quality ?? "target"}`
    : video?.kind === "copy" ? "Copy video" : null;
  const mode = write === "direct" ? "Direct write" : write === "sidecar" ? "Review copy" : null;
  return [aim, mode].filter(Boolean).join(" · ");
}
