/**
 * Extracts only the newly appended suffix from two consecutive cumulative or
 * fixed-length sliding-window previews (e.g. 200-char trailing slices).
 */
export function extractSlidingDelta(prev: string, next: string): string {
  if (!next || next === prev) return "";
  if (!prev) return next;
  if (next.startsWith(prev)) return next.slice(prev.length);
  const maxOverlap = Math.min(prev.length, next.length);
  for (let len = maxOverlap; len >= 1; len--) {
    if (prev.endsWith(next.slice(0, len))) {
      return next.slice(len);
    }
  }
  return next;
}

/**
 * Incremental clause splitter for Track B streaming TTS.
 * Emits speakable clauses immediately upon Chinese/English sentence boundaries so TTS
 * starts on the first short clause instead of waiting for full LLM completion.
 */
export class StreamingClauseSplitter {
  private lastPreview = "";
  private buffer = "";

  reset(): void {
    this.lastPreview = "";
    this.buffer = "";
  }

  /** Accepts cumulative assistant preview text or sliding 200-char windows and returns newly ready clauses. */
  pushCumulative(fullText: string): string[] {
    if (!fullText) return [];
    const delta = extractSlidingDelta(this.lastPreview, fullText);
    this.lastPreview = fullText;
    return delta ? this.pushDelta(delta) : [];
  }

  pushDelta(delta: string): string[] {
    if (!delta) return [];
    this.buffer += delta;
    const ready: string[] = [];
    const boundary = /[，。！？；!?;:\n]/;
    while (this.buffer.length >= 3) {
      const match = boundary.exec(this.buffer);
      if (!match) {
        if (this.buffer.length >= 42) {
          const chunk = this.buffer.slice(0, 36).trim();
          this.buffer = this.buffer.slice(36);
          if (chunk) ready.push(chunk);
        }
        break;
      }
      const end = match.index + 1;
      if (end < 2 && this.buffer.length < 18) break;
      const clause = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end);
      if (clause) ready.push(clause);
    }
    return ready;
  }

  flush(): string | null {
    const rest = this.buffer.trim();
    this.buffer = "";
    return rest || null;
  }
}

/** Lock-free style PCM16 RingBuffer used for zero-stutter audio playback & <10ms barge-in flush. */
export class PcmRingBuffer {
  private readonly samples: Int16Array;
  private readIdx = 0;
  private writeIdx = 0;
  private available = 0;
  underruns = 0;

  constructor(capacitySamples = 24000 * 12) {
    this.samples = new Int16Array(capacitySamples);
  }

  get length(): number {
    return this.available;
  }

  push(chunk: Int16Array): void {
    const cap = this.samples.length;
    for (let i = 0; i < chunk.length; i++) {
      this.samples[this.writeIdx] = chunk[i]!;
      this.writeIdx = (this.writeIdx + 1) % cap;
      if (this.available < cap) this.available++;
      else this.readIdx = (this.readIdx + 1) % cap;
    }
  }

  pull(out: Float32Array): { rms: number; filled: number } {
    const cap = this.samples.length;
    let sumSq = 0;
    let filled = 0;
    for (let i = 0; i < out.length; i++) {
      if (this.available > 0) {
        const s = this.samples[this.readIdx]! / 32768;
        this.readIdx = (this.readIdx + 1) % cap;
        this.available--;
        out[i] = s;
        sumSq += s * s;
        filled++;
      } else {
        out[i] = 0;
      }
    }
    if (filled === 0) this.underruns++;
    return { rms: Math.sqrt(sumSq / Math.max(1, out.length)), filled };
  }

  flush(): void {
    this.readIdx = 0;
    this.writeIdx = 0;
    this.available = 0;
  }
}
