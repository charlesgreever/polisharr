// Matroska output needs SubRip in place of these timed-text formats.
export function convertsToSubRip(codec: string): boolean {
  return /mov_text|eia_608|eia_708|webvtt/i.test(codec);
}
