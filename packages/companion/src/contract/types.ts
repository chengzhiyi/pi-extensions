import type { HostedToolDescriptor } from "@chengzhiyi/pi-web-protocol";

export type CompanionEmotion =
  | "idle"
  | "wake"
  | "listening"
  | "thinking"
  | "working"
  | "working_typing"
  | "working_crafting"
  | "working_reading"
  | "speaking"
  | "happy"
  | "confused"
  | "dragged"
  | "error"
  | "sleep";

export const COMPANION_EMOTIONS: readonly CompanionEmotion[] = [
  "idle",
  "wake",
  "listening",
  "thinking",
  "working",
  "working_typing",
  "working_crafting",
  "working_reading",
  "speaking",
  "happy",
  "confused",
  "dragged",
  "error",
  "sleep",
];

export function isWorkingEmotion(emotion: CompanionEmotion): boolean {
  return emotion === "working"
    || emotion === "working_typing"
    || emotion === "working_crafting"
    || emotion === "working_reading";
}

export function emotionFallbackKey(emotion: CompanionEmotion): CompanionEmotion | null {
  if (emotion === "working_typing" || emotion === "working_crafting" || emotion === "working_reading") {
    return "working";
  }
  if (emotion === "dragged") {
    return "wake";
  }
  return null;
}

/** Open, character-agnostic Avatar Pack specification (`avatars/<name>/avatar.json`). */
export interface AvatarPackManifest {
  schema: "pi-avatar/v1";
  id: string;
  name: string;
  format: "glb" | "vrm";
  /** Path relative to the manifest directory (e.g. `model.glb` or `character.vrm`). */
  modelFile: string;
  scale?: number;
  yOffset?: number;
  cameraDistance?: number;
  /** Optional named bone/object mappings for stylized `.glb` / `.vrm` characters. */
  bones?: {
    spine?: string;
    head?: string;
    mouth?: string;
    leftEye?: string;
    rightEye?: string;
    leftArm?: string;
    rightArm?: string;
    leftForearm?: string;
    rightForearm?: string;
    leftLeg?: string;
    rightLeg?: string;
    accentLight?: string;
  };
  /** Optional morph target names keyed by emotion or viseme. */
  morphs?: Partial<Record<CompanionEmotion | "mouthOpen", string>>;
  /** Optional glTF AnimationClip names keyed by emotion. */
  clips?: Partial<Record<CompanionEmotion, string>>;
  /** Optional accent emissive hex colors per emotion. */
  accentColors?: Partial<Record<CompanionEmotion, string>>;
  /** Optional voice preference hints (e.g. voice name or speaking style prompt). */
  voiceHint?: {
    voice?: string;
    languageCode?: string;
    instructions?: string;
  };
  /** Optional default wake-word preset when local KWS is enabled by the user. */
  wakeWord?: string;
}

export type CompanionOverlaySize = "mini" | "compact" | "standard";

export const OVERLAY_SIZE_DIMENSIONS: Record<CompanionOverlaySize, { width: number; height: number; label: string }> = {
  mini: { width: 156, height: 176, label: "小" },
  compact: { width: 184, height: 216, label: "中" },
  standard: { width: 236, height: 276, label: "大" },
};

export interface CompanionConfig {
  /** `"builtin:orb"` or workspace-relative path to `.vrm`, `.glb`, or `avatar.json`. */
  activeAvatar: string;
  voiceTrack: "auto" | "realtime" | "streaming" | "local";
  preferredProvider: "auto" | "google" | "google-vertex" | "openai" | "google-cloud-tts" | "groq";
  preferredVoice: string;
  languageCode: string;
  wakeWordEnabled: boolean;
  wakeWord: string;
  shortcut: string;
  muted: boolean;
  desktopOverlay: boolean;
  overlaySize: CompanionOverlaySize;
}

export interface CompanionReaction {
  emotion: CompanionEmotion;
  caption?: string;
  speakText?: string;
  ts: number;
}

export interface CompanionState {
  config: CompanionConfig;
  lastReaction?: CompanionReaction;
}

export const DEFAULT_COMPANION_CONFIG: CompanionConfig = {
  activeAvatar: "builtin:orb",
  voiceTrack: "auto",
  preferredProvider: "auto",
  preferredVoice: "Puck",
  languageCode: "cmn-CN",
  wakeWordEnabled: false,
  wakeWord: "",
  shortcut: "Alt+Space",
  muted: false,
  desktopOverlay: false,
  overlaySize: "compact",
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export class CompanionError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status = 400, code = "companion_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function normalizeWorkspaceAvatarPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.length > 512 || trimmed.startsWith("/") || /[\x00-\x1f]/.test(trimmed)) return null;
  const parts = trimmed.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  if (!/\.(?:glb|vrm|json)$/i.test(trimmed)) return null;
  return parts.join("/");
}

export function normalizeAvatarManifest(raw: unknown, fallbackId = "custom"): AvatarPackManifest {
  if (!isRecord(raw)) throw new CompanionError("Avatar manifest must be a JSON object");
  if (raw.schema !== undefined && raw.schema !== "pi-avatar/v1") {
    throw new CompanionError("Unsupported avatar manifest schema (expected pi-avatar/v1)");
  }
  const modelFile = typeof raw.modelFile === "string" && /^[\w./-]{1,200}\.(?:glb|vrm)$/i.test(raw.modelFile) && !raw.modelFile.includes("..")
    ? raw.modelFile
    : null;
  if (!modelFile) throw new CompanionError("Avatar manifest requires a valid relative modelFile (.glb or .vrm)");
  const format = raw.format === "vrm" || raw.format === "glb"
    ? raw.format
    : modelFile.toLowerCase().endsWith(".vrm") ? "vrm" : "glb";
  const id = typeof raw.id === "string" && /^[\w-]{1,64}$/.test(raw.id) ? raw.id : fallbackId;
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 80) : id;
  const clampNum = (v: unknown, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined;
  const strMap = (v: unknown): Record<string, string> | undefined => {
    if (!isRecord(v)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v)) {
      if (typeof val === "string" && val.trim() && val.length <= 120) out[k] = val.trim();
    }
    return Object.keys(out).length ? out : undefined;
  };
  const bonesRaw = isRecord(raw.bones) ? raw.bones : undefined;
  const boneSlot = (key: string) =>
    bonesRaw && typeof bonesRaw[key] === "string" && bonesRaw[key].trim()
      ? { [key]: bonesRaw[key].trim().slice(0, 80) }
      : {};
  const bones = bonesRaw
    ? {
        ...boneSlot("spine"),
        ...boneSlot("head"),
        ...boneSlot("mouth"),
        ...boneSlot("leftEye"),
        ...boneSlot("rightEye"),
        ...boneSlot("leftArm"),
        ...boneSlot("rightArm"),
        ...boneSlot("leftForearm"),
        ...boneSlot("rightForearm"),
        ...boneSlot("leftLeg"),
        ...boneSlot("rightLeg"),
        ...boneSlot("accentLight"),
      }
    : undefined;
  const voiceRaw = isRecord(raw.voiceHint) ? raw.voiceHint : undefined;
  const voiceHint = voiceRaw
    ? {
        ...(typeof voiceRaw.voice === "string" ? { voice: voiceRaw.voice.slice(0, 80) } : {}),
        ...(typeof voiceRaw.languageCode === "string" ? { languageCode: voiceRaw.languageCode.slice(0, 16) } : {}),
        ...(typeof voiceRaw.instructions === "string" ? { instructions: voiceRaw.instructions.slice(0, 2000) } : {}),
      }
    : undefined;
  return {
    schema: "pi-avatar/v1",
    id,
    name,
    format,
    modelFile,
    ...(clampNum(raw.scale, 0.05, 20) !== undefined ? { scale: clampNum(raw.scale, 0.05, 20) } : {}),
    ...(clampNum(raw.yOffset, -5, 5) !== undefined ? { yOffset: clampNum(raw.yOffset, -5, 5) } : {}),
    ...(clampNum(raw.cameraDistance, 0.8, 12) !== undefined ? { cameraDistance: clampNum(raw.cameraDistance, 0.8, 12) } : {}),
    ...(bones && Object.keys(bones).length ? { bones } : {}),
    ...(strMap(raw.morphs) ? { morphs: strMap(raw.morphs) } : {}),
    ...(strMap(raw.clips) ? { clips: strMap(raw.clips) } : {}),
    ...(strMap(raw.accentColors) ? { accentColors: strMap(raw.accentColors) } : {}),
    ...(voiceHint && Object.keys(voiceHint).length ? { voiceHint } : {}),
    ...(typeof raw.wakeWord === "string" && raw.wakeWord.trim() ? { wakeWord: raw.wakeWord.trim().slice(0, 40) } : {}),
  };
}

export function normalizeCompanionConfig(raw: unknown, base: CompanionConfig = DEFAULT_COMPANION_CONFIG): CompanionConfig {
  if (!isRecord(raw)) return { ...base };
  const activeAvatar = raw.activeAvatar === "builtin:orb"
    ? "builtin:orb"
    : normalizeWorkspaceAvatarPath(raw.activeAvatar) ?? base.activeAvatar;
  const voiceTrack = raw.voiceTrack === "auto" || raw.voiceTrack === "realtime" || raw.voiceTrack === "streaming" || raw.voiceTrack === "local"
    ? raw.voiceTrack : base.voiceTrack;
  const preferredProvider = raw.preferredProvider === "auto" || raw.preferredProvider === "google" || raw.preferredProvider === "google-vertex" || raw.preferredProvider === "openai"
    || raw.preferredProvider === "google-cloud-tts" || raw.preferredProvider === "groq"
    ? raw.preferredProvider : base.preferredProvider;
  const overlaySize: CompanionOverlaySize = raw.overlaySize === "mini" || raw.overlaySize === "compact" || raw.overlaySize === "standard"
    ? raw.overlaySize
    : base.overlaySize;
  return {
    activeAvatar,
    voiceTrack,
    preferredProvider,
    preferredVoice: typeof raw.preferredVoice === "string" && raw.preferredVoice.trim() ? raw.preferredVoice.trim().slice(0, 80) : base.preferredVoice,
    languageCode: typeof raw.languageCode === "string" && /^[a-z]{2,3}-[A-Z]{2}$/.test(raw.languageCode) ? raw.languageCode : base.languageCode,
    wakeWordEnabled: typeof raw.wakeWordEnabled === "boolean" ? raw.wakeWordEnabled : base.wakeWordEnabled,
    wakeWord: typeof raw.wakeWord === "string" ? raw.wakeWord.trim().slice(0, 40) : base.wakeWord,
    shortcut: typeof raw.shortcut === "string" && raw.shortcut.trim() ? raw.shortcut.trim().slice(0, 40) : base.shortcut,
    muted: typeof raw.muted === "boolean" ? raw.muted : base.muted,
    desktopOverlay: typeof raw.desktopOverlay === "boolean" ? raw.desktopOverlay : base.desktopOverlay,
    overlaySize,
  };
}

export function normalizeCompanionState(raw: unknown): CompanionState {
  if (!isRecord(raw)) return { config: { ...DEFAULT_COMPANION_CONFIG } };
  const config = normalizeCompanionConfig(raw.config);
  let lastReaction: CompanionReaction | undefined;
  if (isRecord(raw.lastReaction) && typeof raw.lastReaction.emotion === "string"
    && (COMPANION_EMOTIONS as readonly string[]).includes(raw.lastReaction.emotion)
    && typeof raw.lastReaction.ts === "number") {
    lastReaction = {
      emotion: raw.lastReaction.emotion as CompanionEmotion,
      ...(typeof raw.lastReaction.caption === "string" ? { caption: raw.lastReaction.caption.slice(0, 160) } : {}),
      ...(typeof raw.lastReaction.speakText === "string" ? { speakText: raw.lastReaction.speakText.slice(0, 300) } : {}),
      ts: raw.lastReaction.ts,
    };
  }
  return { config, ...(lastReaction ? { lastReaction } : {}) };
}

export function companionTools(): HostedToolDescriptor[] {
  return [
    {
      name: "companion_state",
      label: "Read 3D Companion State",
      description: "Read the active 3D companion avatar configuration, voice capabilities, and current session activity.",
      action: "tool_state",
      readonly: true,
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "companion_react",
      label: "Trigger 3D Companion Emotion",
      description: "Express a concise emotion, caption, or optional short spoken cue on the user's active 3D companion.",
      action: "tool_react",
      parameters: {
        type: "object",
        properties: {
          emotion: { type: "string", enum: [...COMPANION_EMOTIONS] },
          caption: { type: "string", maxLength: 160 },
          speakText: { type: "string", maxLength: 300 },
        },
        required: ["emotion"],
        additionalProperties: false,
      },
    },
  ];
}
