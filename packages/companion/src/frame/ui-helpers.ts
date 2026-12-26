import type { HostedVoiceCapabilitiesResult } from "@chengzhiyi/pi-web-protocol";

export interface VoiceReadinessSummary {
  tone: "ready" | "warn" | "info" | "muted";
  text: string;
}

/** Friendly display label for an avatar workspace path (hides internal folder/file boilerplate). */
export function formatAvatarLabel(path: string): string {
  const clean = path.replace(/^avatars\//i, "");
  if (/(?:^|\/)avatar\.json$/i.test(clean)) {
    const parent = clean.replace(/(?:^|\/)avatar\.json$/i, "").split("/").filter(Boolean).pop();
    return parent || "自定义形象";
  }
  const base = clean.split("/").pop() || clean;
  return base.replace(/\.(?:glb|vrm)$/i, "") || clean;
}

/** Plain-language voice readiness cue with zero internal jargon (no ModelRuntime / authState / track names). */
export function describeVoiceReadiness(
  caps: HostedVoiceCapabilitiesResult | null,
  options: { isDesktop: boolean; shortcut?: string },
): VoiceReadinessSummary {
  if (!caps) {
    return {
      tone: "muted",
      text: options.isDesktop ? "正在准备语音…" : "点击形象即可开始语音",
    };
  }
  const providers = caps.providers ?? [];
  const hasCloudReady = providers.some(
    (p) => p.provider !== "local" && p.authState === "ready" && (p.realtime || p.tts || p.stt),
  );
  if (hasCloudReady) {
    const cue = options.isDesktop
      ? `按 ${options.shortcut || "Alt+Space"} 或点击随时说话`
      : "点击形象即可随时对话";
    return { tone: "ready", text: `语音已就绪 · ${cue}` };
  }
  const hasBillingDepleted = providers.some((p) => p.authState === "billing_depleted");
  if (hasBillingDepleted) {
    return { tone: "warn", text: "语音额度不足，请检查账号配额" };
  }
  const hasLocal = providers.some((p) => p.provider === "local" && p.authState === "ready");
  if (hasLocal) {
    return { tone: "info", text: "使用系统语音 · 配置模型后更自然" };
  }
  return { tone: "warn", text: "请先在设置中配置语音模型" };
}
