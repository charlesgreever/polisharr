import type { AudioTrack } from "./types.ts";

// A feature can have millions of packets. Keep only per-stream totals and the last partial line.
export class AudioPacketSizes {
  private readonly bytes = new Map<number, number>();
  private partial = "";
  private malformed = false;

  constructor(tracks: AudioTrack[]) {
    for (const track of tracks) this.bytes.set(track.index, 0);
  }

  append(chunk: string): void {
    const lines = (this.partial + chunk).split("\n");
    this.partial = lines.pop() ?? "";
    if (this.partial.length > 4096) {
      this.malformed = true;
      this.partial = "";
    }
    for (const line of lines) {
      if (!line.trim()) continue;
      const fields = /^packet\|stream_index=(\d+)\|size=(\d+)(?:\||\r?$)/.exec(line);
      if (!fields) {
        this.malformed = true;
        continue;
      }
      const index = Number(fields[1]);
      const prior = this.bytes.get(index);
      if (prior !== undefined) this.bytes.set(index, prior + Number(fields[2]));
    }
  }

  measured(tracks: AudioTrack[]): AudioTrack[] {
    this.append("\n");
    return tracks.map((track) => {
      const sizeBytes = this.bytes.get(track.index);
      if (sizeBytes === undefined) return track;
      if (this.malformed || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
        throw new Error(`Polisharr could not measure audio stream ${track.index}. Check the source file.`);
      }
      return { ...track, sizeBytes };
    });
  }
}
