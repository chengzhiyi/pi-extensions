import type {
  HostedSessionActivityEvent,
  HostedVoiceCapabilitiesResult,
  HostedVoiceRealtimeResult,
  HostedVoiceSynthesizeResult,
  HostedVoiceTranscribeResult,
} from "@chengzhiyi/pi-web-protocol";
import type { AvatarPackManifest, CompanionConfig } from "../contract/types.ts";
import { extractSlidingDelta, StreamingClauseSplitter } from "./clause-splitter.ts";
import type { EmotionDirector } from "./emotion-director.ts";
import type { CompanionHostBridge } from "./host.ts";

export interface VoiceTelemetry {
  activeTrack: "idle" | "realtime" | "streaming" | "local";
  lastTtfaMs: number | null;
  lastBargeInMs: number | null;
  lastError: string | null;
}

const BILLING_ERROR_PATTERN = /voice_billing_depleted|spend[\s_-]*cap|credits are depleted|insufficient_balance|insufficient_quota|billing|\b402\b/i;

export function classifyVoiceErrorCaption(message: string): string {
  if (BILLING_ERROR_PATTERN.test(message)) {
    return "语音账号额度已达上限，请检查账单或切换 Key，也可改用文字输入";
  }
  return "语音识别不可用，请检查账号或改用文字输入";
}

/** Strips Markdown syntax and decorative symbols so relayed agent summaries read cleanly aloud. */
export function stripMarkdownForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/^\s*[-*+•]\s+/gm, "")
    .replace(/(\*\*|__|~~|\*|_)/g, "")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Lightweight adaptive-floor RMS voice activity detector with hysteresis.
 * Tracks ambient background noise when silent so laptop mics at normal desktop
 * distance (~0.010–0.020 RMS) trigger reliably without false-firing on fan noise.
 */
export class AdaptiveEnergyVad {
  private noiseFloor = 0.003;

  reset(): void {
    this.noiseFloor = 0.003;
  }

  evaluate(rms: number, inSpeech: boolean): { isSpeech: boolean; threshold: number } {
    const onsetThreshold = Math.max(0.010, this.noiseFloor * 2.4);
    const holdThreshold = Math.max(0.007, this.noiseFloor * 1.8);
    const threshold = inSpeech ? holdThreshold : onsetThreshold;
    const isSpeech = rms > threshold;
    if (!isSpeech && !inSpeech) {
      const clampedSample = Math.min(rms, 0.03);
      this.noiseFloor = Math.min(0.012, Math.max(0.001, this.noiseFloor * 0.96 + clampedSample * 0.04));
    }
    return { isSpeech, threshold };
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToInt16(b64: string): Int16Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
}

function encodeWav16k(chunks: readonly Int16Array[]): Uint8Array {
  const totalSamples = chunks.reduce((acc, c) => acc + c.length, 0);
  const dataBytes = totalSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  let offset = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      view.setInt16(offset, c[i]!, true);
      offset += 2;
    }
  }
  return new Uint8Array(buf);
}

const TRACK_B_SILENCE_FRAMES = 40; // 800ms trailing silence (40 * 20ms) avoids mid-breath sentence cutoffs
const TRACK_B_PREROLL_FRAMES = 20; // 400ms pre-roll preserves initial syllables (e.g. "I'm")
const BARGE_IN_MIN_RMS = 0.025;
const BARGE_IN_FRAMES = 4; // 80ms strong user speech triggers <10ms local barge-in without echo false-positives
const UI_SPEECH_CAPTION_RMS = 0.018;
const UI_SPEECH_CAPTION_FRAMES = 3; // 60ms sustained voice prevents keyboard/fan clicks from flickering "听你说…"
const REALTIME_THINKING_HINT_FRAMES = 32; // ~640ms quiet after user speech shows "思考中…" hint
const REALTIME_CONTEXT_TRIGGER_TOKENS = 12_000; // cap Live context window so long calls never snowball O(N^2) input tokens
const REALTIME_CONTEXT_TARGET_TOKENS = 6_000;
const REALTIME_SILENCE_GATE_FRAMES = 100; // 2.0s trailing silence (safely past 650ms server VAD) before pausing audio with audioStreamEnd
const REALTIME_PREROLL_FRAMES = 12; // 240ms local pre-roll preserved when waking from gated silence
const DEFAULT_REALTIME_IDLE_TIMEOUT_MS = 180_000; // 3 min idle auto-hangup prevents forgotten Live sessions from billing
const QUICK_DISPATCH_SUFFIX = "（语音速答：请用最少工具调用直接给出核心结论和关键数字，回复简洁）";

/**
 * Dual-track low-latency voice controller:
 * - Track A (Realtime): Server-side native VAD over loopback/ephemeral WebSocket (Gemini Live) with `dispatch_to_agent` handoff.
 * - Track B (Streaming): Universal fallback for ANY Pi model (VAD -> STT -> Pi Agent -> concurrently prefetched clause TTS).
 * Uses dedicated off-main-thread `AudioWorklet` for zero-stutter capture/playback and <10ms barge-in.
 */
export class CompanionVoiceController {
  private readonly host: CompanionHostBridge;
  private readonly emotions: EmotionDirector;
  private readonly onLipRms: (rms: number) => void;
  private readonly onTelemetry: (t: VoiceTelemetry) => void;
  private readonly onMicRms?: (rms: number) => void;

  private audioCtx: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private captureNode: AudioWorkletNode | null = null;
  private captureSink: GainNode | null = null;
  private playbackNode: AudioWorkletNode | null = null;
  private realtimeWs: WebSocket | null = null;
  private clauseSplitter = new StreamingClauseSplitter();
  private vad = new AdaptiveEnergyVad();
  private ttsQueue: Promise<void> = Promise.resolve();
  private ttsGeneration = 0;
  private recordedFrames: Int16Array[] = [];
  private preRollFrames: Int16Array[] = [];
  private active = false;
  private connecting = false;
  private reconnecting = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private thinkingTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRealtimeActivityMs = 0;
  private realtimeStreamingAudio = false;
  private realtimeSilentFrames = 0;
  private realtimePreRollFrames: Int16Array[] = [];
  private sessionResumptionHandle: string | null = null;
  reconnectBaseDelayMs = 400;
  realtimeResponseTimeoutMs = 5500;
  realtimeIdleTimeoutMs = DEFAULT_REALTIME_IDLE_TIMEOUT_MS;
  private speaking = false;
  private muted = false;
  private vadSpeechFrames = 0;
  private vadSilenceFrames = 0;
  private uiSpeechFrames = 0;
  private bargeInFrames = 0;
  private streamingTurnActive = false;
  private pendingAgentDispatches = 0;
  private dispatchSummaryPrev = "";
  private dispatchSummaryText = "";
  private lastUserSpeechEndMs = 0;
  private realtimeInputText = "";
  private realtimeOutputText = "";
  private callSeq = 0;
  private config: CompanionConfig;
  private voiceHint: AvatarPackManifest["voiceHint"] | undefined;
  private capabilities: HostedVoiceCapabilitiesResult | null = null;
  private telemetry: VoiceTelemetry = { activeTrack: "idle", lastTtfaMs: null, lastBargeInMs: null, lastError: null };

  constructor(
    host: CompanionHostBridge,
    emotions: EmotionDirector,
    config: CompanionConfig,
    onLipRms: (rms: number) => void,
    onTelemetry: (t: VoiceTelemetry) => void,
    onMicRms?: (rms: number) => void,
  ) {
    this.host = host;
    this.emotions = emotions;
    this.config = config;
    this.muted = Boolean(config.muted);
    this.onLipRms = onLipRms;
    this.onTelemetry = onTelemetry;
    this.onMicRms = onMicRms;
  }

  updateConfig(config: CompanionConfig): void {
    this.config = config;
    this.muted = Boolean(config.muted);
  }

  updateVoiceHint(hint?: AvatarPackManifest["voiceHint"]): void {
    this.voiceHint = hint;
  }

  updateCapabilities(caps: HostedVoiceCapabilitiesResult | null): void {
    this.capabilities = caps;
  }

  get isActive(): boolean {
    return this.active;
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  get isDispatching(): boolean {
    return this.pendingAgentDispatches > 0;
  }

  setMuted(muted: boolean): void {
    this.clearThinkingTimer();
    this.muted = muted;
    this.config = { ...this.config, muted };
    this.uiSpeechFrames = 0;
    this.vadSpeechFrames = 0;
    this.vadSilenceFrames = 0;
    this.bargeInFrames = 0;
    if (muted) {
      this.sendRealtimeAudioStreamEnd();
      this.realtimePreRollFrames = [];
      this.onMicRms?.(0);
      if (this.active && !this.speaking) {
        this.emotions.setVoiceState("idle", "已静音");
      }
    } else if (this.active) {
      if (this.realtimeWs) this.touchRealtimeActivity(this.callSeq);
      if (!this.speaking) {
        this.emotions.setVoiceState("listening", "听你说…");
      }
    }
  }

  private emitTelemetry(patch: Partial<VoiceTelemetry>): void {
    this.telemetry = { ...this.telemetry, ...patch };
    this.onTelemetry(this.telemetry);
  }

  private resetTurnState(): void {
    this.clearThinkingTimer();
    this.recordedFrames = [];
    this.preRollFrames = [];
    this.vadSpeechFrames = 0;
    this.vadSilenceFrames = 0;
    this.uiSpeechFrames = 0;
    this.bargeInFrames = 0;
    this.realtimeInputText = "";
    this.realtimeOutputText = "";
    this.realtimeStreamingAudio = false;
    this.realtimeSilentFrames = 0;
    this.realtimePreRollFrames = [];
    this.vad.reset();
  }

  private async ensureAudioGraph(): Promise<void> {
    if (!this.audioCtx) {
      this.audioCtx = new AudioContext({ sampleRate: 24000 });
      await this.audioCtx.audioWorklet.addModule("./audio-worklet.js");
    }
    const tryResumeAudio = async () => {
      if (!this.audioCtx || this.audioCtx.state !== "suspended") return;
      await Promise.race([
        this.audioCtx.resume().catch(() => {}),
        new Promise<void>((r) => {
          const t = setTimeout(r, 1500);
          (t as { unref?: () => void }).unref?.();
        }),
      ]);
    };
    await tryResumeAudio();
    if (!this.playbackNode) {
      this.playbackNode = new AudioWorkletNode(this.audioCtx, "companion-playback-processor");
      this.playbackNode.connect(this.audioCtx.destination);
      this.playbackNode.port.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as { type?: string; rms?: number; playing?: boolean };
        if (msg?.type === "rms") {
          this.onLipRms(msg.rms ?? 0);
          if (this.speaking && !msg.playing) {
            this.speaking = false;
            const nextCaption = this.active
              ? (this.muted ? "已静音" : this.realtimeOutputText.trim() || "请继续说…")
              : "";
            this.emotions.setVoiceState(this.active && !this.muted ? "listening" : "idle", nextCaption);
          }
        }
      };
    }
    if (this.captureNode && this.mediaStream) return;

    this.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
      video: false,
    });
    // Granting getUserMedia unlocks audio playback if AudioContext was still suspended.
    if (this.audioCtx.state === "suspended") void this.audioCtx.resume().catch(() => {});
    const source = this.audioCtx.createMediaStreamSource(this.mediaStream);
    this.captureNode = new AudioWorkletNode(this.audioCtx, "companion-capture-processor");
    // Connect through a zero-gain sink so all Chromium/Electron versions keep pulling capture frames.
    this.captureSink = this.audioCtx.createGain();
    this.captureSink.gain.value = 0;
    source.connect(this.captureNode);
    this.captureNode.connect(this.captureSink);
    this.captureSink.connect(this.audioCtx.destination);
    this.captureNode.port.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; pcm16?: ArrayBuffer; rms?: number };
      if (msg?.type === "frame" && msg.pcm16) {
        this.onCaptureFrame(new Int16Array(msg.pcm16), msg.rms ?? 0);
      }
    };
  }

  /** Instant <10ms barge-in: flushes AudioWorklet RingBuffer & cancels browser speechSynthesis immediately. */
  bargeIn(): void {
    this.clearThinkingTimer();
    const t0 = performance.now();
    this.ttsGeneration++;
    this.playbackNode?.port.postMessage({ type: "flush" });
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    this.speaking = false;
    this.bargeInFrames = 0;
    this.onLipRms(0);
    this.clauseSplitter.reset();
    this.emitTelemetry({ lastBargeInMs: Number((performance.now() - t0).toFixed(2)) });
    if (this.active) this.emotions.setVoiceState("listening", "你说，我在听…");
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearThinkingTimer(): void {
    if (this.thinkingTimer) {
      clearTimeout(this.thinkingTimer);
      this.thinkingTimer = null;
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private touchRealtimeActivity(seq: number): void {
    this.lastRealtimeActivityMs = Date.now();
    this.armRealtimeIdleTimer(seq);
  }

  private armRealtimeIdleTimer(seq: number): void {
    this.clearIdleTimer();
    if (this.realtimeIdleTimeoutMs <= 0 || !this.active || this.callSeq !== seq || !this.realtimeWs) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.active || this.callSeq !== seq || !this.realtimeWs) return;
      if (this.speaking || this.pendingAgentDispatches > 0) {
        this.armRealtimeIdleTimer(seq);
        return;
      }
      this.stopCall("长时间未说话，已自动挂断");
    }, this.realtimeIdleTimeoutMs);
    (this.idleTimer as { unref?: () => void }).unref?.();
  }

  private sendRealtimeAudioStreamEnd(): void {
    if (!this.realtimeStreamingAudio) return;
    this.realtimeStreamingAudio = false;
    this.realtimeSilentFrames = 0;
    if (this.realtimeWs && this.realtimeWs.readyState === WebSocket.OPEN) {
      try {
        this.realtimeWs.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      } catch { /* ignore if WS closed concurrently */ }
    }
  }

  private sendRealtimeAudioFrames(frames: readonly Int16Array[]): boolean {
    if (!this.realtimeWs || this.realtimeWs.readyState !== WebSocket.OPEN) return false;
    let bytes: Uint8Array;
    if (frames.length === 1) {
      const f = frames[0]!;
      bytes = new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
    } else {
      let totalSamples = 0;
      for (const f of frames) totalSamples += f.length;
      const merged = new Int16Array(totalSamples);
      let offset = 0;
      for (const f of frames) {
        merged.set(f, offset);
        offset += f.length;
      }
      bytes = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
    }
    try {
      this.realtimeWs.send(JSON.stringify({
        realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: bytesToBase64(bytes) } },
      }));
      return true;
    } catch {
      const broken = this.realtimeWs;
      this.realtimeWs = null;
      this.realtimeStreamingAudio = false;
      this.realtimeSilentFrames = 0;
      this.realtimePreRollFrames = [];
      try { broken.close(); } catch {}
      this.scheduleRealtimeReconnect(this.callSeq, "send error");
      return false;
    }
  }

  private armRealtimeResponseWatchdog(seq: number): void {
    this.clearThinkingTimer();
    if (this.realtimeResponseTimeoutMs <= 0) return;
    this.thinkingTimer = setTimeout(() => {
      this.thinkingTimer = null;
      if (!this.active || this.callSeq !== seq || this.speaking || this.reconnecting || this.muted || this.pendingAgentDispatches > 0) {
        return;
      }
      if (!this.realtimeWs || this.realtimeWs.readyState !== WebSocket.OPEN) {
        this.scheduleRealtimeReconnect(seq, "response timeout");
        return;
      }
      this.emotions.setVoiceState("listening", "没听清，可以再说一遍吗？");
    }, this.realtimeResponseTimeoutMs);
    (this.thinkingTimer as { unref?: () => void }).unref?.();
  }

  private async tryConnectRealtime(
    seq: number,
    caps: HostedVoiceCapabilitiesResult | null,
  ): Promise<{ connected: boolean; lastError: string | null }> {
    const pinned = this.config.preferredProvider === "google"
      || this.config.preferredProvider === "google-vertex"
      || this.config.preferredProvider === "openai"
      ? this.config.preferredProvider
      : null;
    const readyRealtimeProviders = pinned
      ? [pinned]
      : (caps?.providers ?? [])
          .filter((p) => (p.provider === "google" || p.provider === "google-vertex" || p.provider === "openai") && p.authState === "ready" && p.realtime)
          .map((p) => p.provider as "google" | "google-vertex" | "openai");
    const candidates: Array<"google" | "google-vertex" | "openai" | undefined> = readyRealtimeProviders.length
      ? readyRealtimeProviders
      : [undefined];

    let lastError: string | null = null;
    for (const provider of candidates) {
      if (!this.active || this.callSeq !== seq) {
        return { connected: false, lastError };
      }
      try {
        const ticket = await this.host.invokeAction<HostedVoiceRealtimeResult>("voice_mint_realtime", {
          ...(provider ? { provider } : {}),
          voice: this.voiceHint?.voice || this.config.preferredVoice,
        });
        if (!this.active || this.callSeq !== seq) {
          return { connected: false, lastError };
        }
        if ((ticket.provider === "google" || ticket.provider === "google-vertex") && ticket.transport === "websocket") {
          await this.connectGoogleRealtime(ticket, seq);
          if (!this.active || this.callSeq !== seq) {
            try { this.realtimeWs?.close(); } catch {}
            this.realtimeWs = null;
            return { connected: false, lastError };
          }
          return { connected: true, lastError: null };
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        // Drop potentially expired resumption handle before trying fallback provider / next retry
        this.sessionResumptionHandle = null;
      }
    }
    return { connected: false, lastError };
  }

  private fallbackToStreamingAfterClose(reason: string): void {
    this.clearReconnectTimer();
    this.reconnecting = false;
    this.resetTurnState();
    this.emitTelemetry({ lastError: `实时通道已关闭 (${reason})，切回流式模式`, activeTrack: "streaming" });
    if (this.active) {
      this.emotions.setVoiceState(this.muted ? "idle" : "listening", this.muted ? "已静音" : "实时通道断开，已切回流式模式，请说话…");
    }
  }

  private scheduleRealtimeReconnect(seq: number, reason: string): void {
    if (!this.active || this.callSeq !== seq) return;
    if (
      this.realtimeIdleTimeoutMs > 0
      && this.lastRealtimeActivityMs > 0
      && Date.now() - this.lastRealtimeActivityMs >= this.realtimeIdleTimeoutMs
      && !this.speaking
      && this.pendingAgentDispatches === 0
    ) {
      this.stopCall("长时间未说话，已自动挂断");
      return;
    }
    if (this.reconnectAttempts >= 3) {
      this.fallbackToStreamingAfterClose(reason);
      return;
    }
    this.clearReconnectTimer();
    this.clearIdleTimer();
    this.reconnectAttempts++;
    this.reconnecting = true;
    this.resetTurnState();
    this.emotions.setVoiceState(this.muted ? "idle" : "listening", this.muted ? "已静音" : "语音重连中…");
    const delayMs = Math.max(0, this.reconnectBaseDelayMs * this.reconnectAttempts);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.active || this.callSeq !== seq) return;
      void this.tryConnectRealtime(seq, this.capabilities).then((result) => {
        if (!this.active || this.callSeq !== seq) return;
        if (result.connected) {
          this.reconnecting = false;
          this.reconnectAttempts = 0;
          this.resetTurnState();
          this.touchRealtimeActivity(seq);
          this.emitTelemetry({ activeTrack: "realtime", lastError: null });
          this.emotions.setVoiceState(this.muted ? "idle" : "listening", this.muted ? "已静音" : "已重新接通，请说…");
          return;
        }
        if (this.reconnectAttempts < 3) {
          this.scheduleRealtimeReconnect(seq, result.lastError || reason);
          return;
        }
        this.fallbackToStreamingAfterClose(result.lastError || reason);
      });
    }, delayMs);
    (this.reconnectTimer as { unref?: () => void }).unref?.();
  }

  async startCall(): Promise<void> {
    if (this.active || this.connecting) return;
    this.clearReconnectTimer();
    this.clearThinkingTimer();
    const seq = ++this.callSeq;
    this.reconnectAttempts = 0;
    this.reconnecting = false;
    this.sessionResumptionHandle = null;
    this.emitTelemetry({ lastError: null });
    this.resetTurnState();
    this.connecting = true;
    this.emotions.setVoiceState("listening", "接通中…");
    try {
      await this.ensureAudioGraph();
    } catch (err) {
      this.connecting = false;
      this.emotions.setVoiceState("error", "无法访问麦克风，请检查权限");
      throw err;
    }
    if (this.callSeq !== seq) {
      this.connecting = false;
      return;
    }
    this.active = true;

    const caps = this.capabilities ?? await this.host.invokeAction<HostedVoiceCapabilitiesResult>("voice_capabilities", {}).catch(() => null);
    this.capabilities = caps;
    if (!this.active || this.callSeq !== seq) {
      this.connecting = false;
      return;
    }

    const wantRealtime = this.config.voiceTrack === "realtime"
      || (this.config.voiceTrack === "auto" && caps?.recommendedTrack === "realtime");

    let realtimeFallbackReason: string | null = null;
    if (wantRealtime) {
      const result = await this.tryConnectRealtime(seq, caps);
      if (!this.active || this.callSeq !== seq) {
        this.connecting = false;
        return;
      }
      if (result.connected) {
        this.resetTurnState();
        this.connecting = false;
        this.touchRealtimeActivity(seq);
        this.emitTelemetry({ activeTrack: "realtime", lastError: null });
        this.emotions.setVoiceState(this.muted ? "idle" : "listening", this.muted ? "已静音" : "已接通，请说…");
        return;
      }
      realtimeFallbackReason = result.lastError;
      if (realtimeFallbackReason) {
        this.emitTelemetry({ lastError: `实时通道不可用，已自动切至流式模式：${realtimeFallbackReason}` });
      }
    }

    if (!this.active || this.callSeq !== seq) {
      this.connecting = false;
      return;
    }
    const track = caps?.recommendedTrack === "local" || this.config.voiceTrack === "local" ? "local" : "streaming";
    this.resetTurnState();
    this.connecting = false;
    this.emitTelemetry({ activeTrack: track });
    this.emotions.setVoiceState(
      this.muted ? "idle" : "listening",
      this.muted ? "已静音" : (realtimeFallbackReason ? "已切流式，请说…" : "流式已通，请说…"),
    );
  }

  stopCall(caption = ""): void {
    this.callSeq++;
    this.clearReconnectTimer();
    this.clearThinkingTimer();
    this.clearIdleTimer();
    this.sendRealtimeAudioStreamEnd();
    this.active = false;
    this.connecting = false;
    this.reconnecting = false;
    this.reconnectAttempts = 0;
    this.lastRealtimeActivityMs = 0;
    this.sessionResumptionHandle = null;
    this.streamingTurnActive = false;
    this.pendingAgentDispatches = 0;
    this.dispatchSummaryPrev = "";
    this.dispatchSummaryText = "";
    this.resetTurnState();
    this.bargeIn();
    if (this.realtimeWs) {
      try { this.realtimeWs.close(); } catch {}
      this.realtimeWs = null;
    }
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) track.stop();
      this.mediaStream = null;
    }
    this.captureNode?.disconnect();
    this.captureNode = null;
    this.captureSink?.disconnect();
    this.captureSink = null;
    this.onMicRms?.(0);
    this.emitTelemetry({ activeTrack: "idle" });
    this.emotions.setVoiceState("idle", caption);
  }

  private async connectGoogleRealtime(ticket: HostedVoiceRealtimeResult, seq: number): Promise<void> {
    const queryParam = ticket.authQueryParam ?? (ticket.provider === "google-vertex" ? "ticket" : "access_token");
    const ws = new WebSocket(`${ticket.url}?${queryParam}=${encodeURIComponent(ticket.token)}`);
    this.realtimeWs = ws;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const failSetup = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };
      const timer = setTimeout(() => failSetup(new Error("Realtime handshake timed out")), 12_000);
      ws.onopen = () => {
        ws.send(JSON.stringify({
          setup: {
            model: ticket.model,
            generationConfig: {
              responseModalities: ["AUDIO"],
              thinkingConfig: { thinkingBudget: 0 },
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voiceHint?.voice || this.config.preferredVoice || "Puck" } } },
            },
            contextWindowCompression: {
              triggerTokens: REALTIME_CONTEXT_TRIGGER_TOKENS,
              slidingWindow: {
                targetTokens: REALTIME_CONTEXT_TARGET_TOKENS,
              },
            },
            sessionResumption: this.sessionResumptionHandle ? { handle: this.sessionResumptionHandle } : {},
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            realtimeInputConfig: {
              automaticActivityDetection: {
                disabled: false,
                startOfSpeechSensitivity: "START_SENSITIVITY_LOW",
                endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
                prefixPaddingMs: 120,
                silenceDurationMs: 650,
              },
              activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
            },
            systemInstruction: {
              parts: [{ text: `${this.voiceHint?.instructions || "你是用户的 3D 桌面语音搭档，像正常打电话一样用极其简短自然的中文口语回复（1~2句，不念标点符号或 Markdown）。"}日常闲聊和常识问题直接口语秒答，不要派发后台。只有需要查本机信息、读文件、改代码、改表格/画板或执行系统命令时，才调用 dispatch_to_agent 交给后台 Pi Agent：简单查询（如查磁盘、查状态、看单个文件）设 mode="quick"，复杂多步改动设 mode="task"，并立刻用一句极短口语告诉用户（如“好，帮你查一下”）。` }],
            },
            tools: [{
              functionDeclarations: [{
                name: "dispatch_to_agent",
                description: "异步派发真实本机/工作区查询或任务给后台 Pi Agent 执行",
                parameters: {
                  type: "OBJECT",
                  properties: {
                    instruction: { type: "STRING", description: "清晰具体的任务指令" },
                    mode: { type: "STRING", enum: ["quick", "task"], description: "简单查询用 quick（追求秒级速答），复杂编辑/多步任务用 task" },
                  },
                  required: ["instruction"],
                },
              }],
            }],
          },
        }));
      };
      ws.onmessage = async (ev: MessageEvent) => {
        const text = typeof ev.data === "string" ? ev.data : await (ev.data as Blob).text();
        const msg = JSON.parse(text) as {
          setupComplete?: boolean;
          goAway?: { timeLeft?: string };
          sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean };
          toolCall?: { functionCalls?: Array<{ id: string; name: string; args?: { instruction?: string; mode?: "quick" | "task" } }> };
          serverContent?: {
            interrupted?: boolean;
            turnComplete?: boolean;
            generationComplete?: boolean;
            inputTranscription?: { text?: string };
            outputTranscription?: { text?: string };
            modelTurn?: { parts?: Array<{ inlineData?: { data?: string } }> };
          };
        };
        if (msg.setupComplete) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
          return;
        }
        if (msg.sessionResumptionUpdate?.newHandle && msg.sessionResumptionUpdate.resumable !== false) {
          this.sessionResumptionHandle = msg.sessionResumptionUpdate.newHandle;
        }
        if (msg.goAway) {
          if (this.realtimeWs === ws) this.realtimeWs = null;
          try { ws.close(); } catch {}
          if (this.active && this.callSeq === seq && !this.reconnecting) {
            this.scheduleRealtimeReconnect(seq, "goAway");
          }
          return;
        }
        if (msg.serverContent?.interrupted) {
          this.clearThinkingTimer();
          this.realtimeOutputText = "";
          this.bargeIn();
          return;
        }
        if (msg.toolCall?.functionCalls?.length) {
          this.clearThinkingTimer();
          this.touchRealtimeActivity(seq);
          for (const fc of msg.toolCall.functionCalls) {
            if (fc.name === "dispatch_to_agent" && fc.args?.instruction) {
              this.pendingAgentDispatches++;
              this.dispatchSummaryPrev = "";
              this.dispatchSummaryText = "";
              const rawInstruction = fc.args.instruction.trim();
              const isTask = fc.args.mode === "task";
              const dispatchText = !isTask && !rawInstruction.includes("语音速答")
                ? `${rawInstruction}${QUICK_DISPATCH_SUFFIX}`
                : rawInstruction;
              void this.host.sendMessage(dispatchText).catch(() => {
                this.pendingAgentDispatches = Math.max(0, this.pendingAgentDispatches - 1);
              });
              ws.send(JSON.stringify({
                toolResponse: { functionResponses: [{ id: fc.id, name: fc.name, response: { status: "dispatched" } }] },
              }));
            }
          }
        }
        if (msg.serverContent?.inputTranscription?.text) {
          this.clearThinkingTimer();
          this.touchRealtimeActivity(seq);
          if (this.realtimeOutputText) this.realtimeOutputText = "";
          this.realtimeInputText += msg.serverContent.inputTranscription.text;
          const heard = this.realtimeInputText.trim();
          if (heard && !this.speaking) {
            this.emotions.setVoiceState(this.vadSpeechFrames > 0 ? "listening" : "idle", `「${heard}」`);
          }
        }
        if (msg.serverContent?.outputTranscription?.text) {
          this.clearThinkingTimer();
          this.touchRealtimeActivity(seq);
          this.realtimeInputText = "";
          this.realtimeOutputText += msg.serverContent.outputTranscription.text;
          const spoken = this.realtimeOutputText.trim();
          if (spoken) {
            this.emotions.setVoiceState("speaking", spoken);
          }
        }
        const parts = msg.serverContent?.modelTurn?.parts ?? [];
        for (const p of parts) {
          if (p.inlineData?.data) {
            this.clearThinkingTimer();
            this.touchRealtimeActivity(seq);
            if (!this.speaking && this.lastUserSpeechEndMs) {
              this.emitTelemetry({ lastTtfaMs: Math.round(performance.now() - this.lastUserSpeechEndMs) });
              this.lastUserSpeechEndMs = 0;
            }
            const wasSpeaking = this.speaking;
            this.speaking = true;
            if (!wasSpeaking) {
              this.emotions.setVoiceState("speaking", this.realtimeOutputText.trim() || "回复中…");
            }
            const pcm16 = base64ToInt16(p.inlineData.data);
            const buf = pcm16.slice().buffer;
            this.playbackNode?.port.postMessage({ type: "push", pcm16: buf }, [buf]);
          }
        }
        if (msg.serverContent?.turnComplete || msg.serverContent?.generationComplete) {
          this.clearThinkingTimer();
          this.realtimeInputText = "";
        }
      };
      ws.onerror = () => { failSetup(new Error("Realtime WebSocket error")); };
      ws.onclose = (ev) => {
        const wasCurrent = this.realtimeWs === ws;
        if (wasCurrent) this.realtimeWs = null;
        if (!settled) {
          failSetup(new Error(`Realtime closed (${ev.code}${ev.reason ? `: ${ev.reason}` : ""})`));
          return;
        }
        if (!wasCurrent || !this.active || this.callSeq !== seq || this.reconnecting) return;
        const reason = ev.reason || String(ev.code);
        if (ev.code === 1008) {
          this.fallbackToStreamingAfterClose(reason);
          return;
        }
        this.scheduleRealtimeReconnect(seq, reason);
      };
    });
  }

  private onCaptureFrame(pcm16: Int16Array, rms: number): void {
    if (!this.active || this.connecting || this.reconnecting || this.muted) {
      this.onMicRms?.(0);
      return;
    }
    this.onMicRms?.(rms);
    const { isSpeech } = this.vad.evaluate(rms, this.vadSpeechFrames > 0);

    // Track A: silence-gated continuous PCM streaming with local pre-roll + official audioStreamEnd.
    // Streams smoothly across speech & natural pauses so server-side semantic VAD handles turn-taking
    // and barge-in, while pausing outbound PCM during extended silence so idle calls burn zero tokens.
    if (this.realtimeWs && this.realtimeWs.readyState === WebSocket.OPEN) {
      if (isSpeech) {
        this.touchRealtimeActivity(this.callSeq);
        this.realtimeSilentFrames = 0;
        if (!this.realtimeStreamingAudio) {
          const burst = this.realtimePreRollFrames.length
            ? [...this.realtimePreRollFrames, pcm16]
            : [pcm16];
          this.realtimePreRollFrames = [];
          this.realtimeStreamingAudio = true;
          if (!this.sendRealtimeAudioFrames(burst)) return;
        } else if (!this.sendRealtimeAudioFrames([pcm16])) {
          return;
        }
      } else if (this.realtimeStreamingAudio) {
        this.realtimeSilentFrames++;
        if (this.realtimeSilentFrames <= REALTIME_SILENCE_GATE_FRAMES) {
          if (!this.sendRealtimeAudioFrames([pcm16])) return;
        } else {
          this.sendRealtimeAudioStreamEnd();
          this.realtimePreRollFrames = [pcm16];
        }
      } else {
        this.realtimePreRollFrames.push(pcm16);
        if (this.realtimePreRollFrames.length > REALTIME_PREROLL_FRAMES) {
          this.realtimePreRollFrames.shift();
        }
      }

      if (this.speaking) {
        // Conservative local barge-in flushes RingBuffer in <10ms while audio continues streaming to server
        if (isSpeech && rms > BARGE_IN_MIN_RMS) {
          this.bargeInFrames++;
          if (this.bargeInFrames >= BARGE_IN_FRAMES) {
            this.realtimeOutputText = "";
            this.bargeIn();
          }
        } else {
          this.bargeInFrames = 0;
        }
        return;
      }

      // Debounce UI caption transitions so brief keyboard clicks or fan bumps never stomp
      // background tool progress or flicker "听你说…", while raw PCM still streams uninterrupted.
      const uiRmsFloor = this.pendingAgentDispatches > 0 ? BARGE_IN_MIN_RMS : UI_SPEECH_CAPTION_RMS;
      const strongSpeech = isSpeech && rms >= uiRmsFloor;
      if (strongSpeech) {
        this.clearThinkingTimer();
        this.uiSpeechFrames++;
        this.vadSilenceFrames = 0;
        if (this.vadSpeechFrames === 0 && this.uiSpeechFrames >= UI_SPEECH_CAPTION_FRAMES) {
          this.realtimeOutputText = "";
          this.vadSpeechFrames = this.uiSpeechFrames;
          this.emotions.setVoiceState("listening", this.realtimeInputText.trim() ? `「${this.realtimeInputText.trim()}」` : "听你说…");
        } else if (this.vadSpeechFrames > 0) {
          this.vadSpeechFrames++;
        }
      } else {
        this.uiSpeechFrames = 0;
        if (this.vadSpeechFrames > 0) {
          this.vadSilenceFrames++;
          if (this.vadSilenceFrames >= REALTIME_THINKING_HINT_FRAMES) {
            this.lastUserSpeechEndMs = performance.now();
            this.vadSpeechFrames = 0;
            this.vadSilenceFrames = 0;
            const heard = this.realtimeInputText.trim();
            if (this.pendingAgentDispatches === 0) {
              this.emotions.setVoiceState("idle", heard ? `「${heard}」` : "思考中…");
              this.armRealtimeResponseWatchdog(this.callSeq);
            }
          }
        }
      }
      return;
    }

    // Track B barge-in if user speaks clearly while companion is speaking
    if (this.speaking) {
      if (isSpeech && rms > BARGE_IN_MIN_RMS) {
        this.bargeInFrames++;
        if (this.bargeInFrames >= BARGE_IN_FRAMES) {
          this.bargeIn();
        }
      } else {
        this.bargeInFrames = 0;
      }
      return;
    }

    // Track B: local energy VAD -> accumulate utterance with pre-roll + 800ms pause tolerance -> STT -> Pi sendMessage
    if (isSpeech) {
      if (this.vadSpeechFrames === 0) {
        if (this.preRollFrames.length) {
          this.recordedFrames.push(...this.preRollFrames);
          this.preRollFrames = [];
        }
        this.emotions.setVoiceState("listening", "听你说…");
      }
      this.vadSpeechFrames++;
      this.vadSilenceFrames = 0;
      this.recordedFrames.push(pcm16);
    } else if (this.vadSpeechFrames >= 6) {
      this.recordedFrames.push(pcm16);
      this.vadSilenceFrames++;
      if (this.vadSilenceFrames >= TRACK_B_SILENCE_FRAMES) {
        const utterance = this.recordedFrames;
        this.recordedFrames = [];
        this.vadSpeechFrames = 0;
        this.vadSilenceFrames = 0;
        void this.handleStreamingUtterance(utterance);
      }
    } else {
      if (this.vadSpeechFrames > 0) {
        this.vadSilenceFrames++;
        if (this.vadSilenceFrames >= 8) {
          this.recordedFrames = [];
          this.vadSpeechFrames = 0;
          this.vadSilenceFrames = 0;
        }
      }
      this.preRollFrames.push(pcm16);
      if (this.preRollFrames.length > TRACK_B_PREROLL_FRAMES) {
        this.preRollFrames.shift();
      }
    }
  }

  private async handleStreamingUtterance(frames: Int16Array[]): Promise<void> {
    this.lastUserSpeechEndMs = performance.now();
    this.emotions.setVoiceState("idle", "正在识别语音…");
    try {
      const wav = encodeWav16k(frames);
      const res = await this.host.invokeAction<HostedVoiceTranscribeResult>("voice_transcribe", {
        audioBase64: bytesToBase64(wav),
        mimeType: "audio/wav",
        language: this.config.languageCode.slice(0, 2),
      });
      if (!res.text.trim()) {
        this.emotions.setVoiceState("listening", "没听清，再说一遍？");
        return;
      }
      this.clauseSplitter.reset();
      this.streamingTurnActive = true;
      this.emotions.setVoiceState("idle", `「${res.text.trim()}」`);
      await this.host.sendMessage(res.text.trim());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emitTelemetry({ lastError: msg });
      this.emotions.setVoiceState("error", classifyVoiceErrorCaption(msg));
    }
  }

  /** Receives live host `SessionActivityEvent` for Track A agent-handoff feedback and Track B clause TTS. */
  onSessionActivity(event: HostedSessionActivityEvent): void {
    // Track A dual-brain loop: relay completed background Pi Agent results back into the live call
    if (this.realtimeWs && this.realtimeWs.readyState === WebSocket.OPEN && this.pendingAgentDispatches > 0) {
      if (event.type === "assistant_delta" && event.textPreview) {
        const delta = extractSlidingDelta(this.dispatchSummaryPrev, event.textPreview);
        this.dispatchSummaryPrev = event.textPreview;
        if (delta && this.dispatchSummaryText.length < 600) {
          this.dispatchSummaryText += delta;
        }
      } else if (event.type === "idle" || event.type === "error") {
        this.pendingAgentDispatches = Math.max(0, this.pendingAgentDispatches - 1);
        const summary = event.type === "error"
          ? `后台任务执行遇到错误（${event.errorCode || "unknown"}）。`
          : stripMarkdownForSpeech(this.dispatchSummaryText).slice(0, 360);
        this.dispatchSummaryPrev = "";
        this.dispatchSummaryText = "";
        if (summary) {
          try {
            // Use realtimeInput.text so it interleaves cleanly with active realtimeInput.audio streams on Gemini Live.
            this.realtimeWs.send(JSON.stringify({
              realtimeInput: {
                text: `[后台任务已完成，请用1~2句自然中文口语直接告诉用户结果]：${summary}`,
              },
            }));
            this.touchRealtimeActivity(this.callSeq);
          } catch { /* ignore if WS closed concurrently */ }
        }
      }
      return;
    }

    if (!this.streamingTurnActive) return;
    if (event.type === "assistant_delta" && event.textPreview) {
      const clauses = this.clauseSplitter.pushCumulative(event.textPreview);
      for (const clause of clauses) this.enqueueSpeak(clause);
    } else if (event.type === "idle") {
      const rest = this.clauseSplitter.flush();
      if (rest) this.enqueueSpeak(rest);
      this.streamingTurnActive = false;
    }
  }

  enqueueSpeak(text: string): void {
    const clean = text.trim();
    if (!clean) return;
    const gen = this.ttsGeneration;
    const useLocal = this.telemetry.activeTrack === "local";
    // Start synthesis immediately (concurrent prefetch) while preserving strict clause playback order.
    const synthPromise: Promise<HostedVoiceSynthesizeResult | null> = useLocal
      ? Promise.resolve(null)
      : this.host.invokeAction<HostedVoiceSynthesizeResult>("voice_synthesize", {
          text: clean,
          languageCode: this.voiceHint?.languageCode || this.config.languageCode,
          format: "pcm24k",
        }).catch(() => null);

    this.ttsQueue = this.ttsQueue.then(async () => {
      if (gen !== this.ttsGeneration) return;
      if (useLocal) {
        this.speakLocalBrowser(clean);
        return;
      }
      const res = await synthPromise;
      if (gen !== this.ttsGeneration) return;
      if (!res?.audioBase64) {
        this.speakLocalBrowser(clean);
        return;
      }
      if (!this.speaking && this.lastUserSpeechEndMs) {
        this.emitTelemetry({ lastTtfaMs: Math.round(performance.now() - this.lastUserSpeechEndMs) });
        this.lastUserSpeechEndMs = 0;
      }
      this.speaking = true;
      this.emotions.setVoiceState("speaking", clean);
      const pcm16 = base64ToInt16(res.audioBase64);
      const buf = pcm16.slice().buffer;
      this.playbackNode?.port.postMessage({ type: "push", pcm16: buf }, [buf]);
    }).catch(() => {});
  }

  private speakLocalBrowser(text: string): void {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = this.config.languageCode || "zh-CN";
    utter.onstart = () => {
      if (this.lastUserSpeechEndMs) {
        this.emitTelemetry({ lastTtfaMs: Math.round(performance.now() - this.lastUserSpeechEndMs) });
        this.lastUserSpeechEndMs = 0;
      }
      this.speaking = true;
      this.emotions.setVoiceState("speaking", text);
      this.onLipRms(0.28);
    };
    utter.onend = () => {
      this.speaking = false;
      this.onLipRms(0);
      this.emotions.setVoiceState(this.active ? "listening" : "idle");
    };
    window.speechSynthesis.speak(utter);
  }

  dispose(): void {
    this.stopCall();
    void this.audioCtx?.close().catch(() => {});
    this.audioCtx = null;
  }
}
