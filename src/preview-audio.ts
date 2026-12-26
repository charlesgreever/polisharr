import type { ReviewAudioTrack } from "./server/types.ts";

function programAudio(tracks: ReviewAudioTrack[]) {
  const main = tracks.filter((track) => !track.commentary);
  return main.length ? main : tracks;
}

export function defaultPreviewAudio(
  original: ReviewAudioTrack[],
  sidecar: ReviewAudioTrack[],
): { originalAudioIndex: number | null; sidecarAudioIndex: number | null } {
  original = programAudio(original);
  sidecar = programAudio(sidecar);
  const origDefault = original.find((track) => track.default) ?? original[0];
  const sideDefault = sidecar.find((track) => track.default) ?? sidecar[0];
  const origSurround = original.find((track) => track.channels > 2 && (!origDefault || track.language === origDefault.language))
    ?? original.find((track) => track.channels > 2);
  const sideStereo = origSurround
    ? sidecar.find((track) => track.channels === 2 && track.language === origSurround.language)
    : undefined;
  const origHasStereo = origSurround
    ? original.some((track) => track.channels === 2 && track.language === origSurround.language)
    : false;
  if (origSurround && sideStereo && !origHasStereo) {
    return { originalAudioIndex: origSurround.index, sidecarAudioIndex: sideStereo.index };
  }
  if (origDefault) {
    const match = sidecar.find((track) => track.language === origDefault.language && track.channels === origDefault.channels)
      ?? sidecar.find((track) => track.language === origDefault.language)
      ?? sideDefault;
    return { originalAudioIndex: origDefault.index, sidecarAudioIndex: match?.index ?? null };
  }
  return { originalAudioIndex: null, sidecarAudioIndex: sideDefault?.index ?? null };
}
