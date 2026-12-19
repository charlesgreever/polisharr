import { type ExecutablePlan, type LibraryRow } from "../api";
import { copyVideoOnly, videoDescription, videoResult, type TitleDraft } from "../title-changes";
import { Icons } from "./icons";
import { pictureDetail, sourcePicture } from "./TitleFacts";
import { Button, Input, NativeSelect } from "./controls";

type Video = TitleDraft["video"];
type Props = {
  item: LibraryRow;
  plan: ExecutablePlan | null;
  video: Video;
  custom: boolean;
  defaultCodec: "hevc" | "av1";
  av1: boolean;
  onChange: (video: Video) => void;
};

const GB = 1024 ** 3;

function VideoEditor({ item, video, defaultCodec, av1, onChange }: Props) {
  const large =
    /\b(2160p|4k|uhd)\b/i.test(`${item.quality} ${item.resolution}`) ||
    (item.report?.width ?? 0) >= 3840 ||
    (item.report?.height ?? 0) >= 2160;
  function chooseMode(mode: string) {
    const codec = video.mode === "copy" ? defaultCodec : video.codec;
    const downscale1080p = video.mode !== "copy" && video.downscale1080p;
    if (mode === "quality") onChange({ mode, quality: 22, codec, downscale1080p });
    else if (mode === "size") {
      const suggestion = item.suggestedPlan?.video;
      const targetBytes = suggestion?.kind === "size" ? suggestion.targetBytes : Math.round(item.sizeBytes * 0.7);
      onChange({ mode, targetBytes, codec, downscale1080p });
    } else onChange({ mode: "copy" });
  }
  if (copyVideoOnly(item))
    return (
      <div className="plan-alert">
        Dolby Vision Profile 5 needs the original video to preserve its colors. You can still edit audio and subtitles.
        {video.mode !== "copy" && (
          <Button variant="outline" onClick={() => onChange({ mode: "copy" })}>
            Copy video
          </Button>
        )}
      </div>
    );
  return (
    <div className="video-editor">
      <label>
        Video mode
        <NativeSelect value={video.mode} onChange={(e) => chooseMode(e.target.value)}>
          <option value="copy">Copy video</option>
          <option value="size">Target size</option>
          <option value="quality">Target quality</option>
        </NativeSelect>
      </label>
      {video.mode !== "copy" && (
        <>
          <label>
            Codec
            <NativeSelect
              value={video.codec ?? "hevc"}
              onChange={(e) => onChange({ ...video, codec: e.target.value === "av1" ? "av1" : "hevc" })}
            >
              <option value="hevc">HEVC</option>
              {(av1 || video.codec === "av1") && (
                <option value="av1" disabled={!av1}>
                  AV1
                </option>
              )}
            </NativeSelect>
          </label>
          {video.mode === "size" ? (
            <label>
              File size (GB)
              <Input
                type="number"
                min="0.001"
                step="any"
                value={video.targetBytes ? Number((video.targetBytes / GB).toFixed(5)) : ""}
                onChange={(e) => onChange({ ...video, targetBytes: Math.round(Number(e.target.value) * GB) })}
              />
            </label>
          ) : (
            <label>
              Quality (1–51)
              <Input
                type="number"
                min="1"
                max="51"
                value={video.quality || ""}
                onChange={(e) => onChange({ ...video, quality: Number(e.target.value) })}
              />
            </label>
          )}
          {large && (
            <label className="track-check">
              <Input
                type="checkbox"
                checked={Boolean(video.downscale1080p)}
                onChange={(e) => onChange({ ...video, downscale1080p: e.target.checked })}
              />
              Scale 4K to 1080p
            </label>
          )}
          {video.mode === "quality" && <p>Lower numbers preserve more detail and usually produce larger files.</p>}
        </>
      )}
    </div>
  );
}

export function TitleVideo(props: Props) {
  const { item, plan, custom } = props;
  const video = plan?.video;
  return (
    <section className="file-panel file-video">
      <h2>{Icons.film()}Video</h2>
      <div className="video-facts">
        <div>
          <strong>{sourcePicture(item)}</strong>
          <p>{pictureDetail(item)}</p>
        </div>
        {video && (
          <div className="track-outcome" data-change={video.kind === "copy" ? "keep" : "edit"}>
            {Icons.arrow()} {videoResult(video)}
          </div>
        )}
      </div>
      {custom && <VideoEditor {...props} />}
      {video && <p>{videoDescription(video)}</p>}
      {plan?.warning && <p className="plan-alert">{plan.warning}</p>}
    </section>
  );
}
