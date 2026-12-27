/** Generic, character-agnostic voice broker and read-only session activity contracts for hosted v2 plugins. */

export type HostedSessionActivityKind =
  | "idle"
  | "thinking"
  | "tool_start"
  | "tool_end"
  | "assistant_delta"
  | "interaction_pending"
  | "error";

export interface HostedSessionActivityEvent {
  seq: number;
  ts: number;
  sessionId: string;
  type: HostedSessionActivityKind;
  toolName?: string;
  toolCallId?: string;
  /** Sanitized short text preview (≤ 240 chars) for companion reactions or clause-level TTS. */
  textPreview?: string;
  errorCode?: string;
}

export interface HostedSessionActivityQuery {
  after?: number;
  limit?: number;
}

export interface HostedSessionActivityResult {
  events: HostedSessionActivityEvent[];
  next: number;
  currentState: "idle" | "thinking" | "working" | "waiting_user" | "error";
}

export type HostedVoiceProviderId = "google" | "google-vertex" | "google-cloud-tts" | "openai" | "groq" | "local";
export type HostedVoiceTransport = "webrtc" | "websocket" | "http";
export type HostedVoiceAuthState = "ready" | "unconfigured" | "oauth_unsupported" | "billing_depleted" | "error";

export interface HostedVoiceProviderStatus {
  provider: HostedVoiceProviderId;
  authState: HostedVoiceAuthState;
  realtime: boolean;
  tts: boolean;
  stt: boolean;
  /** Recommended low-latency models/voices when available; never contains credentials. */
  models?: string[];
  reason?: string;
}

export interface HostedVoiceCapabilitiesResult {
  recommendedTrack: "realtime" | "streaming" | "local";
  providers: HostedVoiceProviderStatus[];
}

export interface HostedVoiceRealtimeInput {
  provider?: "google" | "google-vertex" | "openai";
  model?: string;
  voice?: string;
  /** Optional concise persona / speaking style guidance (≤ 4,000 chars). */
  instructions?: string;
}

/** Short-lived ephemeral session ticket minted by the host. Raw provider API keys never cross the broker. */
export interface HostedVoiceRealtimeResult {
  provider: "google" | "google-vertex" | "openai";
  transport: "webrtc" | "websocket";
  url: string;
  token: string;
  /** Query parameter name used when opening WebSocket (`access_token` for direct ephemeral token, `ticket` for loopback host relay). */
  authQueryParam?: "access_token" | "ticket";
  model: string;
  expiresAt: string;
}

export interface HostedVoiceSynthesizeInput {
  text: string;
  provider?: "google-cloud-tts" | "openai";
  voice?: string;
  languageCode?: string;
  model?: string;
  format?: "pcm24k" | "mp3";
}

export interface HostedVoiceSynthesizeResult {
  provider: "google-cloud-tts" | "openai";
  mimeType: string;
  sampleRateHz?: number;
  /** Base64-encoded audio payload (single clause or short utterance). */
  audioBase64: string;
  elapsedMs: number;
}

export interface HostedVoiceTranscribeInput {
  /** Base64-encoded audio (WAV/PCM/WebM/MP3, decoded ≤ 8 MiB). */
  audioBase64: string;
  mimeType: string;
  provider?: "openai" | "groq" | "google" | "google-vertex";
  language?: string;
  model?: string;
}

export interface HostedVoiceTranscribeResult {
  provider: "openai" | "groq" | "google" | "google-vertex";
  text: string;
  elapsedMs: number;
}

const ACTIVITY_KINDS = new Set<string>([
  "idle",
  "thinking",
  "tool_start",
  "tool_end",
  "assistant_delta",
  "interaction_pending",
  "error",
]);

export function isHostedSessionActivityEvent(value: unknown): value is HostedSessionActivityEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.seq === "number" && Number.isSafeInteger(v.seq) && v.seq >= 0
    && typeof v.ts === "number" && Number.isFinite(v.ts)
    && typeof v.sessionId === "string" && v.sessionId.length > 0 && v.sessionId.length <= 200
    && typeof v.type === "string" && ACTIVITY_KINDS.has(v.type)
    && (v.toolName === undefined || (typeof v.toolName === "string" && v.toolName.length <= 128))
    && (v.toolCallId === undefined || (typeof v.toolCallId === "string" && v.toolCallId.length <= 128))
    && (v.textPreview === undefined || (typeof v.textPreview === "string" && v.textPreview.length <= 240))
    && (v.errorCode === undefined || (typeof v.errorCode === "string" && v.errorCode.length <= 80));
}

export function isHostedVoiceRealtimeInput(value: unknown): value is HostedVoiceRealtimeInput {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (v.provider === undefined || v.provider === "google" || v.provider === "google-vertex" || v.provider === "openai")
    && (v.model === undefined || (typeof v.model === "string" && v.model.length > 0 && v.model.length <= 160))
    && (v.voice === undefined || (typeof v.voice === "string" && v.voice.length > 0 && v.voice.length <= 80))
    && (v.instructions === undefined || (typeof v.instructions === "string" && v.instructions.length <= 4_000));
}

export function isHostedVoiceSynthesizeInput(value: unknown): value is HostedVoiceSynthesizeInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.text === "string" && v.text.trim().length > 0 && v.text.length <= 1_500
    && (v.provider === undefined || v.provider === "google-cloud-tts" || v.provider === "openai")
    && (v.voice === undefined || (typeof v.voice === "string" && v.voice.length > 0 && v.voice.length <= 80))
    && (v.languageCode === undefined || (typeof v.languageCode === "string" && /^[a-z]{2,3}-[A-Z]{2}$/.test(v.languageCode)))
    && (v.model === undefined || (typeof v.model === "string" && v.model.length > 0 && v.model.length <= 120))
    && (v.format === undefined || v.format === "pcm24k" || v.format === "mp3");
}

export function isHostedVoiceTranscribeInput(value: unknown): value is HostedVoiceTranscribeInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.audioBase64 === "string" && v.audioBase64.length > 0 && v.audioBase64.length <= 11_000_000
    && typeof v.mimeType === "string" && /^audio\/[a-z0-9.+-]+(?:;\s*[a-z0-9=.-]+)*$/i.test(v.mimeType)
    && (v.provider === undefined || v.provider === "openai" || v.provider === "groq" || v.provider === "google" || v.provider === "google-vertex")
    && (v.language === undefined || (typeof v.language === "string" && v.language.length > 0 && v.language.length <= 24))
    && (v.model === undefined || (typeof v.model === "string" && v.model.length > 0 && v.model.length <= 120));
}
