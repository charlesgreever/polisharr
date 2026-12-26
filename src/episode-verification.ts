export const evidenceMethods = ["metadata", "audio", "subtitles", "speech", "ocr"] as const;
export type EvidenceMethod = typeof evidenceMethods[number];
export type EpisodeFinding = {
  id: string;
  label: string;
  status: "match" | "mismatch" | "conflict" | "uncertain" | "shared" | "unreadable";
  confidence: "high" | "medium" | "low";
  likely: string | null;
  duplicates: string[];
  evidence: Partial<Record<EvidenceMethod, string>>;
  unavailable: EvidenceMethod[];
};
export type VerificationPage = {
  status: "idle" | "running" | "complete" | "failed" | "stale" | "cancelled";
  done: number;
  total: number;
  flagged: number;
  nextOffset: number | null;
  items: EpisodeFinding[];
  message?: string;
  completedAt?: number;
};
