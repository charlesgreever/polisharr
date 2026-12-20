export const stageLabels = {
  prepare: "Prepare",
  disc: "Read disc",
  tracks: "Convert tracks",
  mux: "Combine tracks",
  probe: "Inspect streams",
  audioScan: "Measure audio",
  encode: "Encode video",
  save: "Save copy",
  validate: "Verify copy",
  replace: "Replace file",
  profile: "Update profile",
  sync: "Refresh and rename",
  notify: "Notify players",
};

type Stage = keyof typeof stageLabels;
export type StageTimes = Partial<Record<Stage, number>>;

export function readStageTimes(raw: unknown, worker = false): StageTimes | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const times: StageTimes = {};
  for (const stage of Object.keys(stageLabels) as Stage[]) {
    if (worker && ["replace", "profile", "sync", "notify"].includes(stage)) continue;
    const value = (raw as Record<string, unknown>)[stage];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) times[stage] = value;
  }
  return Object.keys(times).length ? times : undefined;
}

export class StageTimer {
  private started = performance.now();
  private stage: Stage;
  readonly times: StageTimes;

  constructor(stage: Stage, prior?: StageTimes) {
    this.stage = stage;
    this.times = { ...prior };
  }

  next(stage: Stage): void {
    this.finish();
    this.stage = stage;
  }

  finish(): StageTimes {
    const now = performance.now();
    this.times[this.stage] = (this.times[this.stage] ?? 0) + Math.round(now - this.started);
    this.started = now;
    return this.times;
  }
}
