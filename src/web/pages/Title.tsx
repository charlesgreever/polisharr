import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { restorationHeight, type InterlaceResult, restorationOptions, restorationNeed, restorationVideo, supportsRestoration, type Restoration, type RestorationMode, type ScanDepth } from "../../restoration";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, formatSize, type ClusterNode, type ExecutablePlan, type InspectionReport, type LibraryRow, type PlaybackTitleSummary } from "../api";
import { PageHead } from "../components/Shell";
import { EncodeNodeSelect } from "../components/EncodeNodeSelect";
import { EncodeTargetSelect } from "../components/EncodeTargetSelect";
import { forceRestorationWarning, RestorationModeSelect, restorationPresetLabel, ScanDepthSelect } from "../components/RestorationControls";
import { TitleFacts } from "../components/TitleFacts";
import { Pill, Tip } from "../components/ui";
import {
  applyPlaybackAudioDraft,
  audioActionSelectClass,
  audioChannelSelectClass,
  canIdentifyLanguage,
  canIdentifySubtitle,
  canQueueCustomPlan,
  isImageSubtitle,
  isUntaggedTrack,
  MISSING_WHISPER_LID,
  playbackVideoMode,
  untaggedAudioNeedsLanguageIdHint,
  formatClipClock,
  parseClipClock,
  titleOptimizeLocked,
} from "../title-plan";
import { channelLabel, fileNameFromPath, usefulTrackTitle } from "../title-display";
import { arrAppName, replaceSearchConfirm, untrackConfirm } from "../library-replace";

type AudioAction = "keep" | "remove" | "replace_aac" | "replace_downmix" | "add_downmix";

export function RestorationSelect({ report, value, onChange, result, onScan, onCancel, mode, onMode, depth, onDepth }: {
  result?: InterlaceResult | "scanning";
  onScan: () => void;
  onCancel: () => void;
  report: Pick<InspectionReport, "width" | "height" | "listingState" | "hdr">;
  value: Restoration | undefined;
  onChange: (value: Restoration | undefined) => void;
  mode: RestorationMode;
  onMode: (mode: RestorationMode) => void;
  depth: ScanDepth;
  onDepth: (depth: ScanDepth) => void;
}) {
  const options = restorationOptions(report);
  if (!options.length) return null;
  const canUpscale = restorationHeight(report) > report.height;
  const scanning = result === "scanning";
  const canChoosePreset = mode === "auto" ? result === "interlaced" : mode === "force" || canUpscale;
  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap items-end gap-2">
        <RestorationModeSelect mode={mode} onChange={onMode} upscale={canUpscale} disabled={scanning} />
        {mode === "auto" && <>
          <ScanDepthSelect depth={depth} onChange={onDepth} disabled={scanning} />
          <button type="button" className="btn" onClick={onScan} disabled={scanning}>
            {scanning ? "Checking video…" : "Check for interlacing"}
          </button>
          {scanning && <button type="button" className="btn-secondary" onClick={onCancel}>Cancel scan</button>}
        </>}
      </div>
      {mode === "auto" && <p className="help" role="status">
        {result === "progressive" ? "The sampled scenes look progressive. Automatic restoration skips this file."
          : result === "inconclusive" ? "The scan found too little evidence of interlacing. Automatic restoration skips this file."
          : result === "failed" ? "Polisharr could not scan this file. Check access and try again."
          : result === "interlaced" ? "The scan detected interlacing."
          : "Polisharr checks sampled scenes for comb-like lines that can appear in motion."}
      </p>}
      {mode === "force" && <p className="help text-warn">{forceRestorationWarning}</p>}
      {canChoosePreset && <>
        <label className="block">
          <span className="mb-1 block font-medium text-muted">Restoration preset</span>
          <select className="max-w-full" value={value ?? ""} onChange={(event) => {
            onChange(options.find((option) => option === event.target.value));
          }}>
            <option value="">Off</option>
            {options.map((option) => <option key={option} value={option}>{restorationPresetLabel(option, mode)}</option>)}
          </select>
        </label>
        <p className="help">
          {mode === "upscale" ? "Both presets scale to 1080p without deinterlacing."
            : `Both presets deinterlace and ${canUpscale ? "scale to 1080p" : "keep the current resolution"} at the original timing.`}
        </p>
      </>}
      {value && <p className="help">Polisharr saves a separate full copy in Review. Compare a moving scene before choosing Keep.</p>}
    </div>
  );
}

export function TitlePage() {
  const { id = "" } = useParams();
  const [params] = useSearchParams();
  const repairId = params.get("repair");
  const navigate = useNavigate();
  const [item, setItem] = useState<LibraryRow | null>(null);
  const [av1, setAv1] = useState(false);
  const [nodes, setNodes] = useState<ClusterNode[]>([]);
  const [defaultNodeId, setDefaultNodeId] = useState("");
  const [encodeNodeId, setEncodeNodeId] = useState("");
  const [writeDefault, setWriteDefault] = useState("sidecar");
  const [houseVideoTarget, setHouseVideoTarget] = useState<"hevc" | "av1">("hevc");
  const [preferredLanguage, setPreferredLanguage] = useState("eng");
  const [msg, setMsg] = useState("");
  const [preview, setPreview] = useState<{ id: string; draft: object; plan: ExecutablePlan | null; errors: string[] }>();
  const [videoMode, setVideoMode] = useState<"copy" | "size" | "quality">("copy");
  const [targetGb, setTargetGb] = useState(4);
  const [quality, setQuality] = useState(22);
  const [codec, setCodec] = useState<"hevc" | "av1">("hevc");
  const [scan, setScan] = useState<{ id: string; depth: ScanDepth; result: InterlaceResult | "scanning" }>();
  const [scanDepth, setScanDepth] = useState<ScanDepth>("quick");
  const [restorationMode, setRestorationMode] = useState<RestorationMode>("auto");
  const scanRequest = useRef<AbortController>(undefined);
  const [selectedRestoration, setRestoration] = useState<Restoration>();
  const [downscale, setDownscale] = useState(false);
  const [writeMode, setWriteMode] = useState<"default" | "sidecar" | "direct">("default");
  const [audio, setAudio] = useState<Record<number, { action: AudioAction; channels?: number }>>({});
  const [subs, setSubs] = useState<Record<number, "keep" | "remove">>({});
  const [languageIdAvailable, setLanguageIdAvailable] = useState(false);
  const [pgsOcrAvailable, setPgsOcrAvailable] = useState(false);
  const [lid, setLid] = useState<{
    trackIndex: number;
    listening: boolean;
    ok: boolean | null;
    language?: string;
    languageName?: string;
    probability?: number;
    startSec?: number;
    suggestedNextSec?: number;
    reason?: string;
    timeInput: string;
  } | null>(null);
  const [playback, setPlayback] = useState<PlaybackTitleSummary | null>(null);
  const [repairNote, setRepairNote] = useState("");
  const [subLid, setSubLid] = useState<{
    trackIndex: number;
    listening: boolean;
    ok: boolean | null;
    language?: string;
    languageName?: string;
    probability?: number;
    startSec?: number;
    suggestedNextSec?: number;
    reason?: string;
    timeInput: string;
  } | null>(null);

  const report = item?.report as InspectionReport | null | undefined;
  const is4k = (item?.resolution === "2160") || (report?.height ?? 0) >= 2160 || (report?.width ?? 0) >= 3840;
  const iso = (item?.path ?? "").toLowerCase().endsWith(".iso");
  const listed = report?.listingState === "complete";
  const restorationCodec = item?.videoTarget ?? houseVideoTarget;
  const scanResult = scan?.id === id && scan.depth === scanDepth ? scan.result : undefined;
  const restorationAllowed = report && (restorationMode === "force"
    || (restorationMode === "upscale" && restorationHeight(report) > report.height)
    || (restorationMode === "auto" && scanResult === "interlaced"));
  const restoration = !iso && restorationAllowed && selectedRestoration
    && restorationOptions(report).includes(selectedRestoration) ? selectedRestoration : undefined;
  const fileName = fileNameFromPath(item?.path ?? "");

  useEffect(() => {
    setRestoration(undefined);
    setScan(undefined);
    setRestorationMode("auto");
    setScanDepth("quick");
    void api.title(id).then((r) => {
      setItem(r.item);
      setWriteDefault(r.settings.writeMode);
      const house = r.item.type === "episode"
        ? (r.settings.tvVideoTarget === "av1" ? "av1" : "hevc")
        : (r.settings.movieVideoTarget === "av1" ? "av1" : "hevc");
      const av1Ready = Boolean(r.av1Available ?? r.hardware.av1);
      setHouseVideoTarget(house);
      setAv1(av1Ready);
      if (!repairId) {
        setCodec((r.item.videoTarget ?? house) === "av1" && av1Ready ? "av1" : "hevc");
      }
      if (r.settings.preferredLanguage) setPreferredLanguage(r.settings.preferredLanguage);
      setLanguageIdAvailable(Boolean(r.languageId?.available));
      setPgsOcrAvailable(Boolean(r.pgsOcr?.available));
      const nextAudio: Record<number, { action: AudioAction; channels?: number }> = {};
      const nextSubs: Record<number, "keep" | "remove"> = {};
      for (const t of r.item.report?.audio ?? []) nextAudio[t.index] = { action: "keep" };
      for (const t of r.item.report?.subtitles ?? []) nextSubs[t.index] = "keep";
      setAudio(nextAudio);
      setSubs(nextSubs);
      setPlayback(r.playback ?? null);
      if (repairId) {
        return api.playbackRepairDraft(repairId).then((result) => {
          setVideoMode(playbackVideoMode(result.draft));
          const audioChoices = Array.isArray(result.draft.audio) ? result.draft.audio as Array<{ index?: number; action?: string; channels?: number }> : undefined;
          setAudio((current) => applyPlaybackAudioDraft(current, audioChoices));
          setRepairNote(result.explanation);
        });
      }
    }).catch((e: Error) => setMsg(e.message));
    void api.nodes().then((payload) => {
      setNodes(payload.nodes);
      setDefaultNodeId(payload.defaultEncodeNodeId);
      setEncodeNodeId((current) => current || payload.defaultEncodeNodeId);
    }).catch(() => undefined);
  }, [id, repairId]);

  useEffect(() => () => scanRequest.current?.abort(), [id, repairId]);

  const draft = useMemo(() => ({
    remuxToMkv: iso,
    video: restoration
      ? { ...restorationVideo(restoration, restorationCodec, restorationMode), scanDepth }
      : videoMode === "copy"
      ? { mode: "copy" }
      : videoMode === "size"
        ? { mode: "size", targetBytes: Math.round(targetGb * 1024 ** 3), codec, downscale1080p: downscale }
        : { mode: "quality", quality, codec, downscale1080p: downscale },
    audio: Object.entries(audio).map(([index, choice]) => ({ index: Number(index), ...choice })),
    subtitles: Object.entries(subs).map(([index, action]) => ({ index: Number(index), action })),
    writeMode: restoration ? "sidecar" : writeMode,
  }), [restoration, restorationCodec, restorationMode, scanDepth, iso, videoMode, targetGb, quality, codec, downscale, audio, subs, writeMode]);

  useEffect(() => {
    if (!item) return;
    let active = true;
    const t = setTimeout(() => {
      void api.previewPlan(id, draft).then((r) => {
        if (active) setPreview({ id, draft, plan: r.plan ?? null,
          errors: (r.errors ?? []).map((error) => error.message).concat(r.error ? [r.error] : []) });
      }).catch((error: Error) => {
        if (active) setPreview({ id, draft, plan: null, errors: [error.message] });
      });
    }, 200);
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [draft, id, item]);

  function checkInterlace() {
    const request = new AbortController();
    scanRequest.current = request;
    setScan({ id, depth: scanDepth, result: "scanning" });
    void api.scanInterlace(id, scanDepth, request.signal).then(({ result }) => {
      if (!request.signal.aborted) setScan({ id, depth: scanDepth, result });
    }).catch(() => {
      if (!request.signal.aborted) setScan({ id, depth: scanDepth, result: "failed" });
    });
  }

  async function listenForLanguage(trackIndex: number, startSec?: number) {
    setLid({
      trackIndex,
      listening: true,
      ok: null,
      timeInput: formatClipClock(startSec ?? 90),
    });
    try {
      const result = await api.detectLanguage(id, trackIndex, startSec);
      if (result.ok && result.language) {
        setLid({
          trackIndex,
          listening: false,
          ok: true,
          language: result.language,
          languageName: result.languageName,
          probability: result.probability,
          startSec: result.startSec,
          suggestedNextSec: result.suggestedNextSec,
          timeInput: formatClipClock(result.suggestedNextSec ?? (result.startSec ?? 0) + 600),
        });
        return;
      }
      setLid({
        trackIndex,
        listening: false,
        ok: false,
        reason: result.reason,
        startSec: result.startSec,
        suggestedNextSec: result.suggestedNextSec,
        timeInput: formatClipClock(result.suggestedNextSec ?? 600),
      });
    } catch (error) {
      setLid({
        trackIndex,
        listening: false,
        ok: false,
        reason: error instanceof Error ? error.message : "Language identification failed.",
        startSec: startSec ?? 90,
        timeInput: formatClipClock(startSec ?? 90),
      });
    }
  }

  async function useDetectedLanguage(trackIndex: number) {
    if (!lid?.language || lid.probability == null) return;
    try {
      const result = await api.applyLanguage(id, trackIndex, lid.language, lid.probability);
      if (result.item) setItem(result.item);
      setLid(null);
      setMsg(`Saved ${result.languageName ?? lid.languageName} on this soundtrack.`);
    } catch (error) {
      setMsg(error instanceof Error ? error.message : "Could not save that language.");
    }
  }

  async function listenForSubtitleLanguage(trackIndex: number, startSec?: number) {
    setSubLid({
      trackIndex,
      listening: true,
      ok: null,
      timeInput: formatClipClock(startSec ?? 90),
    });
    try {
      const result = await api.detectSubtitleLanguage(id, trackIndex, startSec);
      if (result.ok && result.language) {
        setSubLid({
          trackIndex,
          listening: false,
          ok: true,
          language: result.language,
          languageName: result.languageName,
          probability: result.probability,
          startSec: result.startSec,
          suggestedNextSec: result.suggestedNextSec,
          timeInput: formatClipClock(result.suggestedNextSec ?? (result.startSec ?? 0) + 600),
        });
        return;
      }
      setSubLid({
        trackIndex,
        listening: false,
        ok: false,
        reason: result.reason,
        startSec: result.startSec,
        suggestedNextSec: result.suggestedNextSec,
        timeInput: formatClipClock(result.suggestedNextSec ?? 600),
      });
    } catch (error) {
      setSubLid({
        trackIndex,
        listening: false,
        ok: false,
        reason: error instanceof Error ? error.message : "Language identification failed.",
        timeInput: formatClipClock(startSec ?? 90),
      });
    }
  }

  async function useDetectedSubtitleLanguage(trackIndex: number) {
    if (!subLid?.language || subLid.probability == null) return;
    try {
      const result = await api.applySubtitleLanguage(id, trackIndex, subLid.language, subLid.probability);
      if (result.item) setItem(result.item);
      setSubLid(null);
      setMsg(`Saved ${result.languageName ?? subLid.languageName} on this subtitle track.`);
    } catch (error) {
      setMsg(error instanceof Error ? error.message : "Could not save that language.");
    }
  }

  if (!item) return <p className="help">{msg || "Loading title…"}</p>;

  const locked = titleOptimizeLocked(item);
  const { plan = null, errors = [] } = preview?.id === id && preview.draft === draft ? preview : {};
  const need = restoration ? restorationNeed(restoration, restorationCodec, restorationMode) : null;
  const unavailable = need && !nodes.some((node) => node.online && node.enabled && supportsRestoration(node.hardware, need));
  const queueReady = !unavailable && canQueueCustomPlan(plan, errors, locked);
  const usableAudio = (report?.audio ?? []).filter((track) => track.channels > 0);
  const onlyWrongLanguage = usableAudio.length === 1
    && (usableAudio[0]?.language ?? "und") !== "und"
    && (usableAudio[0]?.language ?? "und") !== preferredLanguage
    && !locked;
  const arrName = item.type === "episode" ? "Sonarr" : "Radarr";

  return (
    <section className="space-y-5">
      <PageHead title={item.displayTitle}>
        <Link className="btn-secondary" to={item.type === "movie" ? "/movies" : "/series"}>Back</Link>
      </PageHead>

      {(locked || item.error) && (
        <p className="help">{item.error || "This title is still uninspected or unreadable. Optimize stays off until inspect finishes."}</p>
      )}
      {iso && !listed && !item.error && (
        <p className="help">Streams could not be listed yet. You can still remux this disc image to Matroska, or pick a size or quality encode.</p>
      )}
      <TitleFacts item={item} />
      <PlaybackTitleSummary playback={playback} />
      {repairNote && (
        <p className="rounded-lg border border-brand-200 bg-brand-50 px-3 py-2 text-sm text-ink dark:border-brand-500/30 dark:bg-brand-500/10">{repairNote}</p>
      )}
      {item.type === "movie" && (
        <div className="glass max-w-xs p-4">
          <EncodeTargetSelect
            value={item.videoTarget ?? null}
            houseTarget={houseVideoTarget}
            av1Available={av1}
            tip="Automatic Suggestions for this movie use this codec. House default follows the Movies target in Settings. The custom plan Codec below is only for one queued job."
            onChange={(videoTarget) => {
              void api.setItemVideoTarget(item.id, videoTarget).then((result) => {
                setItem(result.item);
                setMsg("Encode target saved.");
              }).catch((error: Error) => setMsg(error.message));
            }}
          />
        </div>
      )}

      {item.suggestion && (
        <Section title="Automatic suggestion">
          <ul className="space-y-1 text-sm leading-5 text-muted">
            {item.suggestion.reasons.map((reason) => <li key={reason}>{reason}</li>)}
          </ul>
          <div className="mt-3 max-w-xs">
            <EncodeNodeSelect
              nodes={nodes}
              value={encodeNodeId}
              defaultNodeId={defaultNodeId}
              need={!item.suggestion.actions.includes("transcode")
                ? "copy"
                : (item.videoTarget ?? houseVideoTarget) === "av1" && av1 ? "av1" : "hevc"}
              disabled={locked}
              onChange={setEncodeNodeId}
            />
          </div>
          <button
            className="btn mt-1"
            type="button"
            disabled={locked || item.suggestion.actions.every((action) => action === "search_language" || action === "search_release")}
            onClick={() => void api.queue({ itemId: item.id, assignedNodeId: encodeNodeId || undefined }).then(() => setMsg("Bulk plan queued.")).catch((e: Error) => setMsg(e.message))}
          >
            Queue suggested work
          </button>
        </Section>
      )}
      <div className="grid gap-5 lg:grid-cols-2">
        <Section title="Video">
          <fieldset disabled={locked} className="space-y-3 border-0 p-0">
          {!iso && report && (
            <RestorationSelect report={report} value={restoration} result={scanResult}
              onScan={checkInterlace} onCancel={() => {
                scanRequest.current?.abort();
                setScan(undefined);
              }}
              mode={restorationMode} onMode={(mode) => {
                setRestorationMode(mode);
                setRestoration(undefined);
              }}
              depth={scanDepth} onDepth={(depth) => {
                setScanDepth(depth);
                setRestoration(undefined);
              }}
              onChange={(preset) => {
                setRestoration(preset);
                setEncodeNodeId(preset ? "any" : "");
              }} />
          )}
          {restoration ? <p className="help">{restorationCodec.toUpperCase()} · 10-bit · Quality 18</p> : <>
          <div className="grid gap-2 sm:grid-cols-3">
            <ModeChoice name="video-mode" checked={videoMode === "copy"} onChange={() => setVideoMode("copy")} label="Copy / remux" />
            <ModeChoice name="video-mode" checked={videoMode === "size"} onChange={() => setVideoMode("size")} label="Target file size" />
            <ModeChoice name="video-mode" checked={videoMode === "quality"} onChange={() => setVideoMode("quality")} label="Encoder quality" />
          </div>
          {videoMode === "size" && (
            <label className="block text-sm">
              <span className="mb-1 flex items-center gap-1 font-medium text-muted">
                Target GB
                <Tip label="Target GB">Size mode aims at a file size you type.</Tip>
              </span>
              <input className="w-28" type="number" min={0.1} step={0.1} value={targetGb} onChange={(e) => setTargetGb(Number(e.target.value))} />
            </label>
          )}
          {videoMode === "quality" && (
            <label className="block text-sm">
              <span className="mb-1 flex items-center gap-1 font-medium text-muted">
                Quality 1–51
                <Tip label="Quality">Quality mode aims at an encoder quality number. Lower is larger.</Tip>
              </span>
              <input className="w-28" type="number" min={1} max={51} value={quality} onChange={(e) => setQuality(Number(e.target.value))} />
            </label>
          )}
          {videoMode !== "copy" && (
            <div className="space-y-3">
              <label className="block text-sm">
                <span className="mb-1 flex items-center gap-1 font-medium text-muted">
                  Codec
                  <Tip label="Codec">Codec replace turns one soundtrack into AAC at the same layout. Downmix makes a smaller layout such as stereo.</Tip>
                </span>
                <select value={av1 ? codec : "hevc"} onChange={(e) => {
                  const value = e.target.value;
                  if (value === "hevc" || (value === "av1" && av1)) setCodec(value);
                }}>
                  <option value="hevc">HEVC</option>
                  {av1 && <option value="av1">AV1</option>}
                </select>
              </label>
              {is4k && (
                <label className="flex items-center gap-2 text-sm">
                  <input className="accent-accent" type="checkbox" checked={downscale} onChange={(e) => setDownscale(e.target.checked)} />
                  Downscale 4K to 1080p
                </label>
              )}
            </div>
          )}
          </>}
          </fieldset>
        </Section>
        <Section title="Write mode" help={`House default is ${writeDefault}. Direct write replaces the library file after an integrity check.`}>
          <select value={restoration ? "sidecar" : writeMode} disabled={locked || Boolean(restoration)} onChange={(e) => {
            const value = e.target.value;
            if (value === "default" || value === "sidecar" || value === "direct") setWriteMode(value);
          }}>
            <option value="default">Use house default</option>
            <option value="sidecar">Sidecar for Review</option>
            <option value="direct">Direct write</option>
          </select>
        </Section>
      </div>
      <Section title="Audio" help="Identify language listens to a 45-second audio clip. Saving a language does not rewrite the library file.">
        <fieldset disabled={locked} className="space-y-2 border-0 p-0">
        {!listed && <p className="help m-0">Track edits stay hidden until streams can be listed.</p>}
        {listed && (
          <div className="space-y-2">
            {report?.audio.map((track) => {
              const title = usefulTrackTitle(track.title, fileName);
              return (
                <div key={track.index} className="flex flex-col gap-3 rounded-lg border border-gray-200 bg-white px-3 py-2 sm:flex-row sm:items-center sm:justify-between dark:border-gray-800 dark:bg-white/[0.03]">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <Pill>{track.language || "und"}</Pill>
                    <Pill>{track.codec}</Pill>
                    <Pill>{channelLabel(track.channels)}</Pill>
                    {title && <span className="max-w-64 truncate text-xs text-muted">{title}</span>}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <select
                      className={audioActionSelectClass}
                      value={audio[track.index]?.action ?? "keep"}
                      onChange={(e) => setAudio({
                        ...audio,
                        [track.index]: { action: parseAudioAction(e.target.value), channels: audio[track.index]?.channels ?? 2 },
                      })}
                    >
                      <option value="keep">Keep</option>
                      <option value="remove">Remove</option>
                      <option value="replace_aac">Replace with AAC</option>
                      {track.channels > 2 && <option value="replace_downmix">Replace with downmix</option>}
                      {track.channels > 2 && <option value="add_downmix">Add downmix</option>}
                    </select>
                    {(audio[track.index]?.action === "replace_downmix" || audio[track.index]?.action === "add_downmix") && (
                      <select
                        className={audioChannelSelectClass}
                        value={audio[track.index]?.channels ?? 2}
                        onChange={(e) => setAudio({
                          ...audio,
                          [track.index]: { ...audio[track.index], action: audio[track.index]?.action ?? "add_downmix", channels: Number(e.target.value) },
                        })}
                      >
                        {track.channels > 6 && <option value={6}>5.1</option>}
                        <option value={2}>stereo</option>
                      </select>
                    )}
                    {canIdentifyLanguage(track, languageIdAvailable, locked) && (
                      <button
                        className="btn-secondary"
                        type="button"
                        disabled={lid?.listening === true}
                        onClick={() => void listenForLanguage(track.index, lid?.trackIndex === track.index ? parseClipClock(lid.timeInput) ?? lid.suggestedNextSec : undefined)}
                      >
                        {lid?.listening && lid.trackIndex === track.index ? "Listening…" : "Identify language"}
                      </button>
                    )}
                  </div>
                  {untaggedAudioNeedsLanguageIdHint(track, languageIdAvailable, locked) && (
                    <p className="help m-0 w-full basis-full">{MISSING_WHISPER_LID}</p>
                  )}
                  {lid && lid.trackIndex === track.index && !lid.listening && (
                    <div className="w-full basis-full space-y-2 text-sm text-muted">
                      {lid.ok && lid.languageName && (
                        <p className="m-0">This clip sounds like {lid.languageName} ({Math.round((lid.probability ?? 0) * 100)}%).</p>
                      )}
                      {lid.ok === false && (
                        <p className="m-0">{lid.reason ?? "No speech in this sample."} Started at {formatClipClock(lid.startSec ?? 0)}.</p>
                      )}
                      {lid.ok === false && (
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            className="h-10 w-24 rounded-md border border-gray-200 bg-white px-2 dark:border-gray-800 dark:bg-white/[0.03]"
                            value={lid.timeInput}
                            onChange={(e) => setLid({ ...lid, timeInput: e.target.value })}
                            aria-label="Start time"
                          />
                          {([30, 600, Math.floor((report?.durationSec ?? 0) / 2), Math.floor((report?.durationSec ?? 0) * 2 / 3)] as const).map((sec) => (
                            <button
                              key={sec}
                              className="btn-secondary"
                              type="button"
                              onClick={() => setLid({ ...lid, timeInput: formatClipClock(sec) })}
                            >
                              {formatClipClock(sec)}
                            </button>
                          ))}
                          <button className="btn-secondary" type="button" onClick={() => void listenForLanguage(track.index, parseClipClock(lid.timeInput) ?? lid.suggestedNextSec)}>
                            Listen again
                          </button>
                        </div>
                      )}
                      {lid.ok && lid.language && (
                        <div className="flex flex-wrap gap-2">
                          <button className="btn" type="button" onClick={() => void useDetectedLanguage(track.index)}>
                            {`Use ${lid.languageName}`}
                          </button>
                          <button className="btn-secondary" type="button" onClick={() => setLid({ ...lid, ok: false, reason: "Try another time in the file.", timeInput: formatClipClock(lid.suggestedNextSec ?? (lid.startSec ?? 0) + 600) })}>
                            Try another time
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        </fieldset>
      </Section>
      <Section title="Subtitles" help="Identify language reads a few minutes of a text subtitle track. Untagged PGS can be identified from a short OCR sample when that helper is installed.">
        {listed && report?.subtitles.length ? (
          <div className="space-y-2">
            {report.subtitles.map((track) => {
              const title = usefulTrackTitle(track.title, fileName);
              const kept = (subs[track.index] ?? "keep") === "keep";
              return (
                <div key={track.index} className="flex flex-col gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2 dark:border-gray-800 dark:bg-white/[0.03]">
                <label className="flex cursor-pointer flex-wrap items-center gap-3 text-sm">
                  <input
                    className="accent-accent"
                    type="checkbox"
                    checked={kept}
                    onChange={(e) => setSubs({ ...subs, [track.index]: e.target.checked ? "keep" : "remove" })}
                  />
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <Pill>{track.language || "und"}</Pill>
                    <Pill>{track.codec}</Pill>
                    {track.sdh && <Pill tone="accent">SDH</Pill>}
                    {track.forced && <Pill>forced</Pill>}
                    {title && <span className="max-w-64 truncate text-xs text-muted">{title}</span>}
                  </span>
                  {canIdentifySubtitle(track, locked, pgsOcrAvailable) && (
                    <button
                      className="btn-secondary ml-auto"
                      type="button"
                      disabled={subLid?.listening === true}
                      onClick={() => void listenForSubtitleLanguage(track.index, subLid?.trackIndex === track.index ? parseClipClock(subLid.timeInput) ?? subLid.suggestedNextSec : undefined)}
                    >
                      {subLid?.listening && subLid.trackIndex === track.index ? "Reading…" : "Identify language"}
                    </button>
                  )}
                </label>
                {isImageSubtitle(track.codec) && isUntaggedTrack(track) && !canIdentifySubtitle(track, locked, pgsOcrAvailable) && (
                  <p className="help m-0">This subtitle track is images, not text, so Polisharr cannot read a sample.</p>
                )}
                {subLid && subLid.trackIndex === track.index && !subLid.listening && (
                  <div className="space-y-2 text-sm text-muted">
                    {subLid.ok && subLid.languageName && (
                      <p className="m-0">This sample looks like {subLid.languageName} ({Math.round((subLid.probability ?? 0) * 100)}%).</p>
                    )}
                    {subLid.ok === false && (
                      <p className="m-0">{subLid.reason ?? "Not enough subtitle text in this sample."} Started at {formatClipClock(subLid.startSec ?? 0)}.</p>
                    )}
                    {subLid.ok === false && (
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          className="h-10 w-24 rounded-md border border-gray-200 bg-white px-2 dark:border-gray-800 dark:bg-white/[0.03]"
                          value={subLid.timeInput}
                          onChange={(e) => setSubLid({ ...subLid, timeInput: e.target.value })}
                          aria-label="Subtitle sample start time"
                        />
                        <button className="btn-secondary" type="button" onClick={() => void listenForSubtitleLanguage(track.index, parseClipClock(subLid.timeInput) ?? subLid.suggestedNextSec)}>
                          Read again
                        </button>
                      </div>
                    )}
                    {subLid.ok && subLid.language && (
                      <div className="flex flex-wrap gap-2">
                        <button className="btn" type="button" onClick={() => void useDetectedSubtitleLanguage(track.index)}>
                          {`Use ${subLid.languageName}`}
                        </button>
                        <button className="btn-secondary" type="button" onClick={() => setSubLid({ ...subLid, ok: false, reason: "Try another time in the file.", timeInput: formatClipClock(subLid.suggestedNextSec ?? (subLid.startSec ?? 0) + 600) })}>
                          Try another time
                        </button>
                      </div>
                    )}
                  </div>
                )}
                </div>
              );
            })}
          </div>
        ) : listed ? (
          <p className="help m-0">No subtitle tracks.</p>
        ) : (
          <p className="help m-0">Track edits stay hidden until streams can be listed.</p>
        )}
      </Section>
      <Section title="Plan details">
        {plan?.estimatedOutputBytes != null && (
          <p className="text-sm">Estimated output: <span className="font-medium tabular-nums">{formatSize(plan.estimatedOutputBytes)}</span></p>
        )}
        {plan?.warning && <p className="text-sm text-warn">{plan.warning}</p>}
        {(plan?.reasons ?? []).length > 0 && (
          <ul className="space-y-1 text-sm leading-5 text-muted">
            {(plan?.reasons ?? []).map((reason) => <li key={reason}>{reason}</li>)}
          </ul>
        )}
        {errors.map((error) => (
          <p key={error} className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-sm text-bad">{error}</p>
        ))}
        <div className="mb-3 max-w-xs">
          <EncodeNodeSelect
            nodes={nodes}
            value={encodeNodeId}
            defaultNodeId={defaultNodeId}
            need={need ?? (videoMode === "copy" ? "copy" : codec)}
            disabled={locked}
            onChange={setEncodeNodeId}
          />
        </div>
        <button
          className="btn"
          type="button"
          disabled={!queueReady}
          onClick={() => void api.queueCustom(id, draft, false, encodeNodeId || undefined, repairId || undefined).then(() => setMsg("Custom plan queued.")).catch((e: Error) => setMsg(e.message))}
        >
          Queue this plan
        </button>
        {unavailable && <p className="help">No online encode node supports preset {restoration} with {restorationCodec.toUpperCase()}.</p>}
        <Tip label="Queue this plan">Queue stays off until the plan differs from the source. Queue this plan can remux a copy that writes a language tag. Keep then replaces the library file. A sidecar waits in Review until you Keep it.</Tip>
        {onlyWrongLanguage && (
          <button
            className="btn-secondary"
            type="button"
            onClick={() => {
              if (!window.confirm(`This removes the current file from the library and asks ${arrName} to search again.`)) return;
              void api.searchPreferred(id)
                .then(() => setMsg(`${arrName} will search for a preferred-language copy.`))
                .catch((e: Error) => setMsg(e.message));
            }}
          >
            {`Ask ${arrName} to search for a preferred-language copy`}
          </button>
        )}
        {(report?.doviProfile === 5 || (report?.hdr === "dolby_vision" && report?.doviCompatId === 0)) && (
          <button
            className="btn-secondary"
            type="button"
            onClick={() => {
              if (!window.confirm(`This is Dolby Vision Profile 5. ${arrName} will remove the current file and search for an HDR10 or Dolby Vision Profile 8 release.`)) return;
              void api.searchPreferred(id)
                .then(() => setMsg(`${arrName} will search for a different release.`))
                .catch((e: Error) => setMsg(e.message));
            }}
          >
            {`Ask ${arrName} to search for a different release`}
          </button>
        )}
        <button
          className="btn-secondary"
          type="button"
          onClick={() => {
            if (!window.confirm(replaceSearchConfirm(arrName, item.sharedFileLabel))) return;
            void api.replaceSearch(id)
              .then(() => navigate(item.type === "movie" ? "/movies" : "/series"))
              .catch((e: Error) => setMsg(e.message));
          }}
        >
          {`Ask ${arrName} to replace this file`}
        </button>
        <Tip label="Replace this file">{`Asks ${arrName} to delete the current copy and search for another.`}</Tip>
        <button
          className="btn-secondary danger"
          type="button"
          onClick={() => {
            const kind = item.type === "episode" ? "series" : "movie";
            const title = item.type === "episode" ? (item.showTitle || item.displayTitle) : item.displayTitle;
            if (!window.confirm(untrackConfirm(arrName, title, kind))) return;
            void api.untrackItem(id)
              .then(() => navigate(item.type === "movie" ? "/movies" : "/series"))
              .catch((e: Error) => setMsg(e.message));
          }}
        >
          {`Remove this ${item.type === "episode" ? "series" : "movie"} from ${arrName}`}
        </button>
        <Tip label={`Remove from ${arrName}`}>{`Deletes the files and drops the movie or series from ${arrName}.`}</Tip>
      </Section>
      {msg && <p className="ok text-sm">{msg}</p>}
    </section>
  );
}

export function PlaybackTitleSummary({ playback }: { playback: PlaybackTitleSummary | null }) {
  if (!playback || (playback.observations.length === 0 && !playback.afterKeep.sentence)) return null;
  return (
    <section className="glass space-y-3 p-5">
      <h2 className="text-sm font-semibold tracking-wide text-ink">Playback</h2>
      {playback.afterKeep.sentence && <p className="m-0 text-sm text-ink">{playback.afterKeep.sentence}</p>}
      {playback.observations.length > 0 && (
        <ul className="space-y-1 text-sm text-muted">
          {playback.observations.slice(0, 5).map((row) => (
            <li key={row.id}>{row.deviceLabel}: {row.summary}</li>
          ))}
        </ul>
      )}
      <Link className="btn-secondary inline-flex min-h-11 items-center" to="/playback">All playback observations</Link>
    </section>
  );
}

function Section({ title, help, children }: { title: string; help?: string; children: ReactNode }) {
  return (
    <section className="glass space-y-3 p-5">
      <h2 className="flex items-center gap-1 text-sm font-semibold tracking-wide text-ink">
        {title}
        {help ? <Tip label={title}>{help}</Tip> : null}
      </h2>
      {children}
    </section>
  );
}

function parseAudioAction(value: string): AudioAction {
  if (value === "keep" || value === "remove" || value === "replace_aac" || value === "replace_downmix" || value === "add_downmix") {
    return value;
  }
  return "keep";
}

function ModeChoice({ name, checked, onChange, label }: { name: string; checked: boolean; onChange: () => void; label: string }) {
  return (
    <label className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm transition-colors ${
      checked ? "border-brand-200 bg-brand-50 text-brand-500 dark:border-brand-500/30 dark:bg-brand-500/10 dark:text-brand-400" : "border-gray-200 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-800 dark:bg-white/[0.03] dark:text-gray-300"
    }`}>
      <input className="accent-accent" type="radio" name={name} checked={checked} onChange={onChange} />
      {label}
    </label>
  );
}
