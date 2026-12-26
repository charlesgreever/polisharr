import { useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api, cachedGet, type LibraryRow, type NodesPayload, type PlaybackRepairDraft, type PlaybackTitleSummary } from "../api";
import { EncodeTargetSelect } from "../components/EncodeTargetSelect";
import { TitleFacts } from "../components/TitleFacts";
import { TitleTracks } from "../components/TitleTracks";
import { TitleVideo } from "../components/TitleVideo";
import { TitleManagement } from "../components/TitleManagement";
import { TitleOutput, type PreviewState } from "../components/TitleOutput";
import { Button } from "../components/controls";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "../components/tabs";
import "../title.css";
import { Icons } from "../components/icons";
import { titleOptimizeLocked } from "../title-plan";
import { conditionalEncode, copyVideoOnly, draftFromSuggestion, titleDraft, videoResult, type TitleDraft } from "../title-changes";

type TitleData = Awaited<ReturnType<typeof api.title>>;
type LoadedTitle = { detail: TitleData; nodes: NodesPayload; nodeError?: string; repair: PlaybackRepairDraft | null };
type CheckedDraft = PreviewState & { item: LibraryRow; draft: TitleDraft };

export function TitlePage() {
  const { id = "" } = useParams();
  const [params] = useSearchParams();
  const repairId = params.get("repair");
  return <LoadTitle key={JSON.stringify([id, repairId])} id={id} repairId={repairId} />;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "Could not load this file. Try again.";
}

function LoadTitle({ id, repairId }: { id: string; repairId: string | null }) {
  const [data, setData] = useState<LoadedTitle>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    setError("");
    const cachedNodes = cachedGet<NodesPayload>("/api/nodes");
    const availableNodes = cachedNodes
      ? Promise.resolve(cachedNodes)
      : api.nodes().catch((e: unknown) => ({ error: message(e) }));
    void Promise.all([api.title(id, true), availableNodes, repairId ? api.playbackRepairDraft(repairId) : null])
      .then(([detail, nodes, repair]) => {
        if (!current) return;
        if (repair && repair.itemId !== id) throw new Error("This playback repair belongs to a different title.");
        if ("error" in nodes) {
          setData({ detail, repair, nodes: { nodes: [], defaultEncodeNodeId: "", thisNodeId: "" }, nodeError: nodes.error });
        } else setData({ detail, nodes, repair });
      })
      .catch((e) => {
        if (current) setError(message(e));
      });
    return () => {
      current = false;
    };
  }, [id, repairId, retry]);
  if (error)
    return (
      <div className="empty">
        <p role="alert">{error}</p>
        <Button variant="outline" onClick={() => setRetry(retry + 1)}>
          Try again
        </Button>
        {repairId && <Link to=".">Open without repair</Link>}
      </div>
    );
  if (!data)
    return (
      <p role="status" className="empty">
        Loading file details…
      </p>
    );
  return <FileDetail {...data} />;
}

function useCustomPreview(item: LibraryRow, draft: TitleDraft, enabled: boolean): PreviewState {
  const [checked, setChecked] = useState<CheckedDraft>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => {
      void api
        .previewPlan(item.id, draft, signal)
        .then((result) => {
          if (signal.aborted) return;
          const unchanged = result.errors?.length === 1 && result.errors[0].field === "plan";
          const errors = result.errors?.map((e) => e.message) ?? [result.error || "Could not validate this plan."];
          const plan = result.ok && !result.errors?.length && result.plan ? result.plan : null;
          setChecked({ item, draft, plan, unchanged, errors: plan ? [] : errors });
        })
        .catch((e) => {
          if (!signal.aborted) setChecked({ item, draft, plan: null, errors: [message(e)] });
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [item, draft, enabled]);
  // An edit invalidates the previous preview during render, before the next request starts.
  return checked?.draft === draft && checked.item === item ? checked : { plan: null, pending: enabled };
}

function useFilePlan({ detail, repair, nodes }: LoadedTitle) {
  const [item, setItem] = useState(detail.item);
  useEffect(() => {
    const controller = new AbortController();
    void api.titleLinks(detail.item.id, controller.signal)
      .then(({ links }) => {
        if (!controller.signal.aborted && Array.isArray(links) && links.length > 0) {
          setItem((current) => (current.id === detail.item.id ? { ...current, links } : current));
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [detail.item.id]);
  const [draft, setDraft] = useState(() => titleDraft(item, repair?.draft));
  const [mode, setMode] = useState<"suggested" | "custom">(item.suggestedPlan && !repair ? "suggested" : "custom");
  const [nodeId, setNodeId] = useState(nodes.defaultEncodeNodeId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const locked = titleOptimizeLocked(item) || !item.report;
  const custom = !locked && !item.existingWork && (mode === "custom" || !item.suggestedPlan);
  const incompatible = copyVideoOnly(item) && draft.video.mode !== "copy";
  const checked = useCustomPreview(item, draft, custom && !incompatible);
  let preview: PreviewState = { plan: locked ? null : (item.suggestedPlan ?? null) };
  if (item.existingWork) preview = { plan: item.existingWork.plan };
  if (custom) preview = incompatible ? { plan: null, errors: ["Choose Copy video for Dolby Vision Profile 5."] } : checked;

  async function save(action: () => Promise<LibraryRow>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await action();
      setItem({ ...result, links: result.links ?? item.links });
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  function queue(assignedNodeId?: string) {
    const plan = preview.plan;
    if (!plan || locked || item.existingWork) return;
    void save(async () => {
      if (custom) {
        const result = await api.queueCustom(item.id, draft, false, assignedNodeId, repair?.diagnosticId);
        return { ...item, existingWork: { destination: "queue", plan: result.plan } };
      }
      if (!item.suggestion) throw new Error("Reload this title to check its current suggestion.");
      await api.queue({ suggestionId: item.suggestion.id, assignedNodeId });
      return { ...item, existingWork: { destination: "queue", plan } };
    });
  }
  function edit(next: TitleDraft) {
    setError("");
    setDraft(next);
  }
  function switchMode(next: string) {
    setError("");
    setMode(next === "suggested" ? "suggested" : "custom");
  }
  return { item, custom, draft, edit, switchMode, preview, locked, save, queue, error, busy, nodeId, setNodeId };
}

type FilePlan = ReturnType<typeof useFilePlan>;

function PlanSelector({ state, repair }: { state: FilePlan; repair: PlaybackRepairDraft | null }) {
  const { item, custom, edit, busy } = state;
  if (item.existingWork)
    return <h2 className="plan-heading">{item.existingWork.destination === "review" ? "Plan Sent to Review" : "Queued Plan"}</h2>;
  const suggested = item.suggestedPlan;
  function copySuggestion() {
    if (!suggested) return;
    edit(draftFromSuggestion(item, suggested));
    state.switchMode("custom");
  }
  return (
    <div className="file-mode">
      {suggested && !repair ? (
        <TabsList aria-label="Plan to queue">
          <TabsTrigger value="suggested" disabled={busy}>
            Suggested
          </TabsTrigger>
          <TabsTrigger value="custom" disabled={busy}>
            Custom
          </TabsTrigger>
        </TabsList>
      ) : (
        <h2>{repair ? "Playback Repair" : "Custom Plan"}</h2>
      )}
      <div>
        {suggested && !repair && (
          <Button variant="outline" onClick={copySuggestion}>
            {Icons.sliders()}
            {custom ? "Use suggestion" : "Edit suggestion"}
          </Button>
        )}
        {custom && (
          <Button variant="outline" onClick={() => edit(titleDraft(item, repair?.draft))}>
            {Icons.refresh()}Reset
          </Button>
        )}
      </div>
      {custom && suggested && conditionalEncode(suggested.video) && state.draft.video.mode === "size" && (
        <p className="custom-notice">
          Custom target size always re-encodes the video. The suggested plan can skip encoding after track changes.
        </p>
      )}
    </div>
  );
}

function SuggestionSettings({ state, house, av1 }: { state: FilePlan; house: "av1" | "hevc"; av1: boolean }) {
  const { item, save } = state;
  const reasons = item.suggestion?.reasons ?? [];
  return (
    <details className="file-panel suggestion-settings">
      <summary>
        {Icons.chevron()}
        {item.type === "movie" ? "Suggestions and Encode Target" : "Series Suggestions"}
      </summary>
      {reasons.length > 0 && (
        <ul>
          {reasons.map((reason, i) => (
            <li key={i}>{reason}</li>
          ))}
        </ul>
      )}
      {item.type === "episode" ? (
        <p>Series suggestions use {(item.videoTarget ?? house).toUpperCase()}. Change this on the Series page.</p>
      ) : (
        <>
          <p>This setting applies to future suggestions for this movie. Polisharr saves it immediately.</p>
          <EncodeTargetSelect
            value={item.videoTarget ?? null}
            houseTarget={house}
            av1Available={av1}
            onChange={(value) => void save(async () => (await api.setItemVideoTarget(item.id, value)).item)}
          />
        </>
      )}
    </details>
  );
}

function OutputShortcut({ state }: { state: FilePlan }) {
  const { preview, error, item } = state;
  if (state.locked && !item.existingWork) return null;
  const { plan } = preview;
  const status = plan
    ? videoResult(plan.video)
    : preview.pending
      ? "Checking changes…"
      : preview.unchanged
        ? "No changes yet"
        : "Check plan";
  return (
    <a href="#plan-output" className="jump-output">
      <span>{error ? "Check plan" : status}</span>
      <strong>
        {item.existingWork ? "View plan" : "Review plan"} {Icons.down()}
      </strong>
    </a>
  );
}

function FileContents({ state, detail }: { state: FilePlan; detail: TitleData }) {
  const { item, custom, save, preview, edit, draft, locked } = state;
  const av1 = Boolean(detail.av1Available ?? detail.hardware.av1);
  const target = item.type === "episode" ? detail.settings.tvVideoTarget : detail.settings.movieVideoTarget;
  const house = target === "av1" ? "av1" : "hevc";
  const defaultCodec = (item.videoTarget ?? house) === "av1" ? "av1" : "hevc";
  const languages =
    locked || item.existingWork
      ? undefined
      : { audio: Boolean(detail.languageId?.available), pgs: Boolean(detail.pgsOcr?.available), save };
  const tracks = { item, custom, plan: preview.plan, draft, onChange: edit, languages };
  return (
    <div className="file-contents">
      {item.report && (
        <TitleVideo
          item={item}
          custom={custom}
          plan={preview.plan}
          video={draft.video}
          defaultCodec={defaultCodec}
          av1={av1}
          onChange={(video) => edit({ ...draft, video })}
        />
      )}
      {item.report?.listingState === "complete" ? (
        <>
          <TitleTracks kind="audio" {...tracks} />
          <TitleTracks kind="subtitles" {...tracks} />
        </>
      ) : (
        item.report && <p className="plan-alert">Polisharr cannot list the tracks in this file. Track editing is unavailable.</p>
      )}
      {!item.existingWork && <SuggestionSettings state={state} house={house} av1={av1} />}
      <PlaybackTitleSummary playback={detail.playback ?? null} />
      <OutputShortcut state={state} />
    </div>
  );
}

function FileDetail(data: LoadedTitle) {
  const { detail, nodes, repair } = data;
  const state = useFilePlan(data);
  const { item, custom, switchMode, locked, preview, busy, error, draft, edit } = state;
  const series = item.type === "episode";
  const mode = custom ? "custom" : "suggested";
  const searchOnly =
    !item.existingWork &&
    !item.suggestedPlan &&
    item.suggestion?.actions.some((a) => a === "search_language" || a === "search_release");
  return (
    <section className="collection title-page">
      <Link className="file-back" to={series ? `/series?focus=${encodeURIComponent(item.id)}` : "/movies"}>
        {Icons.chevron()}
        {series ? "Series" : "Movies"}
      </Link>
      <TitleFacts item={item} />
      {locked && <p className="plan-alert">{item.error || "Polisharr needs to inspect this file before you can queue changes."}</p>}
      {searchOnly && (
        <p className="plan-alert">
          {item.suggestion?.reasons.join(" ")} <a href="#manage-file">See replacement options</a>
        </p>
      )}
      {repair && !item.existingWork && (
        <p className="plan-alert">
          {repair.explanation} <Link to=".">Open without repair</Link>
        </p>
      )}
      <fieldset disabled={busy} className="file-workspace" aria-busy={busy}>
        <Tabs value={mode} onValueChange={switchMode}>
          {(!locked || item.existingWork) && <PlanSelector state={state} repair={repair} />}
          <TabsContent value={mode} className="file-layout" tabIndex={-1} aria-label={custom ? "Custom plan" : "File plan"}>
            <FileContents state={state} detail={detail} />
            {(!locked || item.existingWork) && (
              <TitleOutput
                item={item}
                preview={preview}
                custom={custom}
                nodes={nodes}
                nodeError={data.nodeError}
                nodeId={state.nodeId}
                selectNode={state.setNodeId}
                busy={busy}
                queue={state.queue}
                error={error}
                defaultMode={detail.settings.writeMode}
                writeMode={draft.writeMode}
                changeWriteMode={(writeMode) => edit({ ...draft, writeMode })}
              />
            )}
          </TabsContent>
        </Tabs>
        {locked && error && <p role="alert">{error}</p>}
        {!item.existingWork && (
          <TitleManagement item={item} preferredLanguage={detail.settings.preferredLanguage ?? "eng"} additionalLanguages={detail.settings.additionalLanguages} locked={locked} />
        )}
      </fieldset>
    </section>
  );
}

export function PlaybackTitleSummary({ playback }: { playback: PlaybackTitleSummary | null }) {
  if (!playback || (playback.observations.length === 0 && !playback.afterKeep.sentence)) return null;
  return (
    <details className="file-panel file-playback">
      <summary>{Icons.chevron()}Playback</summary>
      {playback.afterKeep.sentence && <p>{playback.afterKeep.sentence}</p>}
      <ul>
        {playback.observations.slice(0, 5).map((row) => (
          <li key={row.id}>
            <strong>{row.deviceLabel}</strong> · {row.summary}
          </li>
        ))}
      </ul>
      <Link to="/playback?view=observations">All playback observations</Link>
    </details>
  );
}
