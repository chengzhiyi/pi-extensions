import type { HostedSessionActivityEvent } from "@chengzhiyi/pi-web-protocol";
import type { CompanionEmotion } from "../contract/types.ts";

export interface EmotionSnapshot {
  emotion: CompanionEmotion;
  caption: string;
  targetFps: 0 | 15 | 30 | 60;
  updatedAt: number;
}

/**
 * Pure emotion & adaptive-FPS state machine.
 * Translates live host `SessionActivityEvent`, voice state, and power state into
 * smooth companion expressions while keeping idle GPU usage near zero.
 */
export class EmotionDirector {
  private emotion: CompanionEmotion = "idle";
  private caption = "";
  private speaking = false;
  private listening = false;
  private hovered = false;
  private onBattery = false;
  private sleeping = false;
  private updatedAt = Date.now();
  private readonly listeners = new Set<(snap: EmotionSnapshot) => void>();

  subscribe(fn: (snap: EmotionSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  snapshot(): EmotionSnapshot {
    return {
      emotion: this.sleeping ? "sleep" : this.emotion,
      caption: this.caption,
      targetFps: this.computeTargetFps(),
      updatedAt: this.updatedAt,
    };
  }

  private computeTargetFps(): 0 | 15 | 30 | 60 {
    if (this.sleeping) return 0;
    const active = this.speaking || this.listening || this.hovered
      || this.emotion === "wake" || this.emotion === "thinking" || this.emotion === "working" || this.emotion === "happy";
    if (!active) return 15;
    return this.onBattery ? 30 : 60;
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

  setVoiceState(state: "idle" | "wake" | "listening" | "speaking" | "error", caption?: string): void {
    this.listening = state === "listening" || state === "wake";
    this.speaking = state === "speaking";
    if (state !== "idle" || this.emotion === "listening" || this.emotion === "speaking" || this.emotion === "wake") {
      this.emotion = state;
    }
    if (caption !== undefined) this.caption = caption.slice(0, 160);
    this.emit();
  }

  setManualReaction(emotion: CompanionEmotion, caption?: string): void {
    this.emotion = emotion;
    if (caption !== undefined) this.caption = caption.slice(0, 160);
    this.emit();
  }

  onSessionActivity(event: HostedSessionActivityEvent): void {
    switch (event.type) {
      case "thinking":
        this.emotion = "thinking";
        this.caption = "";
        break;
      case "tool_start":
        this.emotion = "working";
        this.caption = event.toolName ? `正在调用 ${event.toolName}…` : "正在处理中…";
        break;
      case "tool_end":
        this.emotion = "thinking";
        break;
      case "interaction_pending":
        this.emotion = "confused";
        this.caption = "需要你确认一下哦";
        break;
      case "assistant_delta":
        if (!this.listening) {
          this.emotion = this.speaking ? "speaking" : "happy";
          if (event.textPreview) this.caption = event.textPreview.slice(-120);
        }
        break;
      case "error":
        this.emotion = "error";
        this.caption = event.errorCode ? `出错了 (${event.errorCode})` : "执行遇到了问题";
        break;
      case "idle":
        if (!this.speaking && !this.listening) {
          this.emotion = this.emotion === "working" || this.emotion === "thinking" ? "happy" : "idle";
        }
        break;
    }
    this.emit();
  }
}
