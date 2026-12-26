/// <reference lib="webworker" />
// Dedicated AudioWorklet processors bundled as `./dist/audio-worklet.js` (same-origin, zero inline script).
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
}
declare function registerProcessor(name: string, processorCtor: new () => AudioWorkletProcessor): void;
declare const sampleRate: number;

/** Captures 16kHz mono PCM16 in 20ms frames (320 samples) + RMS for local VAD & zero-delay barge-in. */
class CompanionCaptureProcessor extends AudioWorkletProcessor {
  private readonly outFrame = new Int16Array(320);
  private outPos = 0;
  private ratio = 1;
  private frac = 0;

  constructor() {
    super();
    this.ratio = Math.max(1, sampleRate / 16000);
  }

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (!channel || !channel.length) return true;
    let idx = this.frac;
    while (idx < channel.length) {
      const s = Math.max(-1, Math.min(1, channel[Math.floor(idx)] ?? 0));
      this.outFrame[this.outPos++] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      if (this.outPos >= this.outFrame.length) {
        let sumSq = 0;
        for (let i = 0; i < this.outFrame.length; i++) {
          const f = this.outFrame[i]! / 32768;
          sumSq += f * f;
        }
        const rms = Math.sqrt(sumSq / this.outFrame.length);
        const copy = this.outFrame.slice();
        this.port.postMessage({ type: "frame", pcm16: copy.buffer, rms }, [copy.buffer]);
        this.outPos = 0;
      }
      idx += this.ratio;
    }
    this.frac = idx - channel.length;
    return true;
  }
}

/** Off-main-thread 24kHz PCM16 RingBuffer playback with 40ms jitter prebuffer & <10ms barge-in flush. */
class CompanionPlaybackProcessor extends AudioWorkletProcessor {
  private readonly ring = new Int16Array(24000 * 12);
  private readIdx = 0;
  private writeIdx = 0;
  private available = 0;
  private started = false;
  private readonly prebufferSamples = 960; // 40ms @ 24kHz
  private ratio = 1;
  private frac = 0;
  private reportCounter = 0;

  constructor() {
    super();
    this.ratio = 24000 / Math.max(8000, sampleRate);
    this.port.onmessage = (ev: MessageEvent) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === "flush") {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.available = 0;
        this.started = false;
        this.port.postMessage({ type: "flushed" });
        return;
      }
      if (msg.type === "push" && msg.pcm16 instanceof ArrayBuffer) {
        const chunk = new Int16Array(msg.pcm16);
        const cap = this.ring.length;
        for (let i = 0; i < chunk.length; i++) {
          this.ring[this.writeIdx] = chunk[i]!;
          this.writeIdx = (this.writeIdx + 1) % cap;
          if (this.available < cap) this.available++;
          else this.readIdx = (this.readIdx + 1) % cap;
        }
      }
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0]?.[0];
    if (!out) return true;
    if (!this.started) {
      if (this.available < this.prebufferSamples) {
        out.fill(0);
        return true;
      }
      this.started = true;
    }

    const cap = this.ring.length;
    let sumSq = 0;
    for (let i = 0; i < out.length; i++) {
      if (this.available > 0) {
        const s = this.ring[this.readIdx]! / 32768;
        out[i] = s;
        sumSq += s * s;
        this.frac += this.ratio;
        const step = Math.floor(this.frac);
        this.frac -= step;
        const advance = Math.min(step, this.available);
        this.readIdx = (this.readIdx + advance) % cap;
        this.available -= advance;
      } else {
        out[i] = 0;
        this.started = false;
      }
    }

    this.reportCounter++;
    if (this.reportCounter >= 6) {
      this.reportCounter = 0;
      const rms = Math.sqrt(sumSq / Math.max(1, out.length));
      this.port.postMessage({ type: "rms", rms, playing: this.available > 0 });
    }
    return true;
  }
}

registerProcessor("companion-capture-processor", CompanionCaptureProcessor);
registerProcessor("companion-playback-processor", CompanionPlaybackProcessor);
