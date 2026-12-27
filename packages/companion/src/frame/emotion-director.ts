import type { HostedSessionActivityEvent } from "@chengzhiyi/pi-web-protocol";
import { isWorkingEmotion, type CompanionEmotion } from "../contract/types.ts";

const CRAFTING_TOOL_PATTERN = /(?:^|[_\-.\s/])(?:scene3d|3d|canvas|excalidraw|whiteboard|pencil|draw|design|video|render|image|svg|chart|diagram|slide|slides|mesh|blender|model3d|storyboard)(?:$|[_\-.\s/0-9])/i;
const WRITE_VERB_PATTERN = /(?:^|[_\-.\s/])(?:bash|shell|exec|terminal|cmd|run|edit|write|patch|replace|create|insert|delete|remove|update|commit|build|lint|format|refactor|test|npm|pnpm|script)(?:$|[_\-.\s/0-9])/i;
const READING_TOOL_PATTERN = /(?:^|[_\-.\s/])(?:read|grep|search|find|fetch|web|list|ls|glob|inspect|view|query|status|diff|log|cat|browse|lookup|discover|outline|get)(?:$|[_\-.\s/0-9])/i;
const TYPING_NOUN_PATTERN = /(?:^|[_\-.\s/])(?:doc|docs|sheet|sheets|code|git|file|files)(?:$|[_\-.\s/0-9])/i;

/**
 * Classifies a generic host tool name into a fine-grained companion work posture
 * without hardcoding character logic or host-specific tool enums.
 */
export function classifyWorkEmotion(toolName?: string): "working" | "working_typing" | "working_crafting" | "working_reading" {
  const raw = typeof toolName === "string" ? toolName.trim() : "";
  if (!raw) return "working";
  // Split camelCase so e.g. `readFile` / `writeDoc` / `scene3dPatch` match cleanly
  const normalized = raw.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  if (CRAFTING_TOOL_PATTERN.test(normalized)) return "working_crafting";
  const hasWriteVerb = WRITE_VERB_PATTERN.test(normalized);
  if (READING_TOOL_PATTERN.test(normalized) && !hasWriteVerb) return "working_reading";
  if (hasWriteVerb || TYPING_NOUN_PATTERN.test(normalized)) return "working_typing";
  return "working";
}

export interface EmotionSnapshot {
  emotion: CompanionEmotion;
  caption: string;
  actionable: boolean;
  targetFps: 0 | 15 | 30 | 60;
  updatedAt: number;
}

const TRANSIENT_CAPTION_TTL_MS = 4500;
const ATTENTION_CAPTION_TTL_MS = 9000;
const HAPPY_DECAY_MS = 3200;

/**
 * Pure emotion & adaptive-FPS state machine.
 * Translates live host `SessionActivityEvent`, voice state, and power state into
 * smooth companion expressions with automatic caption fade-out while keeping idle GPU usage minimal.
 */
export class EmotionDirector {
  private emotion: CompanionEmotion = "idle";
  private caption = "";
  private speaking = false;
  private listening = false;
  private hovered = false;
  private dragging = false;
  private onBattery = false;
  private sleeping = false;
  private updatedAt = Date.now();
  private captionTimer: ReturnType<typeof setTimeout> | null = null;
  private relaxTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<(snap: EmotionSnapshot) => void>();

  subscribe(fn: (snap: EmotionSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  snapshot(): EmotionSnapshot {
    const emotion: CompanionEmotion = this.sleeping
      ? "sleep"
      : this.dragging
        ? "dragged"
        : this.emotion;
    return {
      emotion,
      caption: this.caption,
      actionable: Boolean(this.caption) && (emotion === "confused" || emotion === "error"),
      targetFps: this.computeTargetFps(),
      updatedAt: this.updatedAt,
    };
  }

  private computeTargetFps(): 0 | 15 | 30 | 60 {
    if (this.sleeping) return 0;
    const active = this.dragging || this.speaking || this.listening || this.hovered
      || this.emotion === "wake"
      || this.emotion === "thinking"
      || isWorkingEmotion(this.emotion)
      || this.emotion === "happy"
      || this.emotion === "confused"
      || this.emotion === "dragged";
    if (!active) return 15;
    return this.onBattery ? 30 : 60;
  }

  private scheduleCaptionClear(ttlMs: number): void {
    if (this.captionTimer) {
      clearTimeout(this.captionTimer);
      this.captionTimer = null;
    }
    if (!this.caption || ttlMs <= 0) return;
    this.captionTimer = setTimeout(() => {
      this.captionTimer = null;
      if (this.caption) {
        this.caption = "";
        this.emit();
      }
    }, ttlMs);
    (this.captionTimer as { unref?: () => void }).unref?.();
  }

  private scheduleRelaxToIdle(): void {
    if (this.relaxTimer) {
      clearTimeout(this.relaxTimer);
      this.relaxTimer = null;
    }
    if (this.speaking || this.listening || this.sleeping) return;
    if (this.emotion !== "happy" && this.emotion !== "wake") return;
    this.relaxTimer = setTimeout(() => {
      this.relaxTimer = null;
      if (!this.speaking && !this.listening && (this.emotion === "happy" || this.emotion === "wake")) {
        this.emotion = "idle";
        this.emit();
      }
    }, HAPPY_DECAY_MS);
    (this.relaxTimer as { unref?: () => void }).unref?.();
  }

  clearCaption(): void {
    if (this.captionTimer) { clearTimeout(this.captionTimer); this.captionTimer = null; }
    if (!this.caption) return;
    this.caption = "";
    this.emit();
  }

  private emit(): void {
    this.updatedAt = Date.now();
    const snap = this.snapshot();
    for (const fn of this.listeners) fn(snap);
  }

  setPowerState(state: { onBattery?: boolean; sleeping?: boolean }): void {
    let changed = false;
    if (typeof state.onBattery === "boolean" && state.onBattery !== this.onBattery) {
      this.onBattery = state.onBattery;
      changed = true;
    }
    if (typeof state.sleeping === "boolean" && state.sleeping !== this.sleeping) {
      this.sleeping = state.sleeping;
      changed = true;
    }
    if (changed) this.emit();
  }

  setHovered(hovered: boolean): void {
    if (this.hovered === hovered) return;
    this.hovered = hovered;
    this.emit();
  }

  setDragging(dragging: boolean): void {
    if (this.dragging === dragging) return;
    this.dragging = dragging;
    this.emit();
  }

  setVoiceState(state: "idle" | "wake" | "listening" | "speaking" | "error", caption?: string): void {
    this.listening = state === "listening" || state === "wake";
    this.speaking = state === "speaking";
    if (state !== "idle" || this.emotion === "listening" || this.emotion === "speaking" || this.emotion === "wake") {
      this.emotion = state;
    }
    if (caption !== undefined) {
      this.caption = caption.slice(0, 160);
      this.scheduleCaptionClear(state === "error" ? ATTENTION_CAPTION_TTL_MS : TRANSIENT_CAPTION_TTL_MS);
    }
    this.scheduleRelaxToIdle();
    this.emit();
  }

  setManualReaction(emotion: CompanionEmotion, caption?: string): void {
    this.emotion = emotion;
    if (caption !== undefined) {
      this.caption = caption.slice(0, 160);
      this.scheduleCaptionClear(emotion === "confused" || emotion === "error" ? ATTENTION_CAPTION_TTL_MS : TRANSIENT_CAPTION_TTL_MS);
    }
    this.scheduleRelaxToIdle();
    this.emit();
  }

  onSessionActivity(event: HostedSessionActivityEvent): void {
    switch (event.type) {
      case "thinking":
        this.emotion = "thinking";
        this.caption = "";
        this.scheduleCaptionClear(0);
        break;
      case "tool_start":
        this.emotion = classifyWorkEmotion(event.toolName);
        this.caption = event.toolName ? `正在调用 ${event.toolName}…` : "正在处理中…";
        this.scheduleCaptionClear(TRANSIENT_CAPTION_TTL_MS);
        break;
      case "tool_end":
        this.emotion = "thinking";
        break;
      case "interaction_pending":
        this.emotion = "confused";
        this.caption = "需要你确认一下哦";
        this.scheduleCaptionClear(ATTENTION_CAPTION_TTL_MS);
        break;
      case "assistant_delta":
        if (!this.listening) {
          this.emotion = this.speaking ? "speaking" : "happy";
          if (event.textPreview) {
            this.caption = event.textPreview.slice(-120);
            this.scheduleCaptionClear(TRANSIENT_CAPTION_TTL_MS);
          }
        }
        break;
      case "error":
        this.emotion = "error";
        this.caption = event.errorCode ? `出错了 (${event.errorCode})` : "执行遇到了问题";
        this.scheduleCaptionClear(ATTENTION_CAPTION_TTL_MS);
        break;
      case "idle":
        if (!this.speaking && !this.listening) {
          this.emotion = isWorkingEmotion(this.emotion) || this.emotion === "thinking" ? "happy" : "idle";
          this.scheduleRelaxToIdle();
        }
        break;
    }
    this.emit();
  }

  dispose(): void {
    if (this.captionTimer) { clearTimeout(this.captionTimer); this.captionTimer = null; }
    if (this.relaxTimer) { clearTimeout(this.relaxTimer); this.relaxTimer = null; }
    this.listeners.clear();
  }
}
