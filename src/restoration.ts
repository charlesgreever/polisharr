export const restorationLabels = {
  "03": "03 · BWDIF + Lanczos",
  "06": "06 · BWDIF + FSRCNN AI (NVIDIA)",
} as const;

export type Restoration = keyof typeof restorationLabels;

export function isRestoration(value: unknown): value is Restoration {
  return value === "03" || value === "06";
}

export type RestorationCodec = "av1" | "hevc";
export type RestorationNeed = { preset: Restoration; codec: RestorationCodec };

export function restorationNeed(preset: Restoration, codec: RestorationCodec): RestorationNeed {
  return { preset, codec };
}

export function restorationVideo(restoration: Restoration, codec: RestorationCodec) {
  return { mode: "quality", quality: 18, codec, restoration } as const;
}

export function restorationOptions(report: { width: number; height: number; hdr: string; listingState: string }): Restoration[] {
  const { width, height } = report;
  if (report.listingState !== "complete" || report.hdr !== "none") return [];
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 16 || height < 16) return [];
  return width % 2 || height % 2 ? ["03"] : ["03", "06"];
}

export function restorationHeight({ width, height }: { width: number; height: number }): number {
  return width >= 1920 || height >= 1080 ? height : 1080;
}

export function supportsRestoration(hardware: { backend: string; restoration?: Restoration; av1: boolean }, { preset, codec }: RestorationNeed) {
  if (codec === "av1" && !hardware.av1) return false;
  if (preset === "06") return hardware.backend === "cuda" && hardware.restoration === "06";
  return hardware.backend !== "none" && isRestoration(hardware.restoration);
}

export type InterlaceResult = "interlaced" | "progressive" | "inconclusive" | "failed";
