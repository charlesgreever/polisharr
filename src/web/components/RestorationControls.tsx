import { isRestorationMode, isScanDepth, restorationLabels, type Restoration, type RestorationMode, type ScanDepth } from "../../restoration";

const restorationModes = {
  auto: "Scan for interlacing",
  force: "Force restoration",
  upscale: "Upscale only",
} satisfies Record<RestorationMode, string>;

const scanDepths = { quick: "Quick scan", deep: "Deep scan (17 scenes)" } satisfies Record<ScanDepth, string>;

export const forceRestorationWarning = "Deinterlacing can soften video that is already progressive.";

export function restorationPresetLabel(preset: Restoration, mode: RestorationMode) {
  if (mode !== "upscale") return restorationLabels[preset];
  return preset === "03" ? "03 · Lanczos" : "06 · FSRCNN AI (NVIDIA)";
}

export function RestorationModeSelect({ mode, onChange, upscale = true, disabled }: {
  mode: RestorationMode;
  onChange: (mode: RestorationMode) => void;
  upscale?: boolean;
  disabled?: boolean;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-muted">Restoration mode</span>
      <select value={mode} disabled={disabled} className="max-w-full" onChange={(event) => {
        if (isRestorationMode(event.target.value)) onChange(event.target.value);
      }}>
        {Object.entries(restorationModes).map(([value, label]) =>
          value !== "upscale" || upscale ? <option key={value} value={value}>{label}</option> : null)}
      </select>
    </label>
  );
}

export function ScanDepthSelect({ depth, onChange, disabled }: {
  depth: ScanDepth;
  onChange: (depth: ScanDepth) => void;
  disabled?: boolean;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-muted">Scan depth</span>
      <select value={depth} disabled={disabled} className="max-w-full" onChange={(event) => {
        if (isScanDepth(event.target.value)) onChange(event.target.value);
      }}>
        {Object.entries(scanDepths).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </label>
  );
}
