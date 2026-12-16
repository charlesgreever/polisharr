export const restorationLabels = {
  "03": "03 · BWDIF + Lanczos, 1080p",
  "06": "06 · BWDIF + FSRCNN AI, 1080p (NVIDIA)",
} as const;

export type Restoration = keyof typeof restorationLabels;

export function isRestoration(value: unknown): value is Restoration {
  return value === "03" || value === "06";
}

export function restorationVideo(restoration: Restoration) {
  return { mode: "quality", quality: 18, codec: "hevc", restoration } as const;
}

export function restorationOptions(report: { width: number; height: number; hdr: string; listingState: string }): Restoration[] {
  const { width, height } = report;
  if (report.listingState !== "complete" || report.hdr !== "none" ||
    !(width >= 16 && width <= 1024 && height >= 16 && height <= 576)) return [];
  return width % 2 || height % 2 ? ["03"] : ["03", "06"];
}

export function supportsRestoration(hardware: { backend: string; restoration?: Restoration }, preset: Restoration) {
  if (preset === "06") return hardware.backend === "cuda" && hardware.restoration === "06";
  return hardware.backend !== "none" && isRestoration(hardware.restoration);
}
