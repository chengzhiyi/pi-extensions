import type { HostedRuntime, HostedRuntimeContext, HostedStateRecord } from "@chengzhiyi/pi-web-protocol";
import {
  COMPANION_EMOTIONS,
  CompanionError,
  companionTools,
  isRecord,
  normalizeAvatarManifest,
  normalizeCompanionConfig,
  normalizeCompanionState,
  normalizeWorkspaceAvatarPath,
  type AvatarPackManifest,
  type CompanionEmotion,
  type CompanionState,
} from "../contract/types.ts";

const STATE_KEY = "companion-state";

function dirnamePosix(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}

function joinPosix(base: string, rel: string): string {
  return base ? `${base}/${rel}` : rel;
}

export const createRuntime = (ctx: HostedRuntimeContext): HostedRuntime => {
  let disposed = false;
  let queue: Promise<unknown> = Promise.resolve();

  const guard = () => {
    if (disposed) throw new CompanionError("Plugin disposed", 409, "disposed");
  };

  async function readState(): Promise<{ revision: number; state: CompanionState }> {
    const rec = (await ctx.broker.call("state.read", { key: STATE_KEY, scope: "workspace" })) as HostedStateRecord | null;
    if (!rec) return { revision: 0, state: normalizeCompanionState(null) };
    return { revision: rec.revision, state: normalizeCompanionState(rec.value) };
  }

  async function saveState(expectedRevision: number, state: CompanionState): Promise<number> {
    const updated = (await ctx.broker.call("state.compareAndSwap", {
      key: STATE_KEY,
      expectedRevision,
      schema: 1,
      value: state,
      scope: "workspace",
    })) as HostedStateRecord;
    return updated.revision;
  }

  async function listWorkspaceAvatars(): Promise<Array<{ path: string; format: "glb" | "vrm" | "manifest"; size: number }>> {
    try {
      const res = await ctx.broker.call("workspace.list", { prefix: "avatars", maxDepth: 4, maxEntries: 120 });
      return (res?.entries ?? [])
        .filter((e) => /\.(?:glb|vrm)$/i.test(e.path) || /(?:^|\/)avatar\.json$/i.test(e.path))
        .map((e) => ({
          path: e.path,
          format: e.path.toLowerCase().endsWith(".vrm")
            ? "vrm"
            : e.path.toLowerCase().endsWith(".json")
              ? "manifest"
              : "glb",
          size: e.size,
        }));
    } catch {
      return [];
    }
  }

  async function loadWorkspaceAvatar(rawPath: unknown): Promise<{
    path: string;
    format: "glb" | "vrm";
    manifest?: AvatarPackManifest;
    modelBase64: string;
  }> {
    const normalized = normalizeWorkspaceAvatarPath(rawPath);
    if (!normalized) throw new CompanionError("Invalid avatar workspace path");
    if (normalized.toLowerCase().endsWith(".json")) {
      const manifestRes = (await ctx.broker.call("workspace.read", { path: normalized })) as { content: string };
      let parsed: unknown;
      try { parsed = JSON.parse(manifestRes.content); } catch { throw new CompanionError("Invalid avatar.json syntax"); }
      const manifest = normalizeAvatarManifest(parsed);
      const modelPath = normalizeWorkspaceAvatarPath(joinPosix(dirnamePosix(normalized), manifest.modelFile));
      if (!modelPath) throw new CompanionError("Invalid modelFile path in avatar.json");
      const bin = (await ctx.broker.call("workspace.read", { path: modelPath })) as { content: string };
      return { path: normalized, format: manifest.format, manifest, modelBase64: bin.content };
    }
    const bin = (await ctx.broker.call("workspace.read", { path: normalized })) as { content: string };
    return {
      path: normalized,
      format: normalized.toLowerCase().endsWith(".vrm") ? "vrm" : "glb",
      modelBase64: bin.content,
    };
  }

  async function importWorkspaceAvatar(input: Record<string, unknown>): Promise<{ path: string; savedManifest?: string }> {
    const fileName = typeof input.fileName === "string" ? input.fileName.replace(/[^\w.-]/g, "_") : "";
    const modelBase64 = typeof input.modelBase64 === "string" ? input.modelBase64 : "";
    if (!fileName || !/\.(?:glb|vrm)$/i.test(fileName) || !modelBase64) {
      throw new CompanionError("Avatar import requires a valid .glb or .vrm fileName and base64 payload");
    }
    const folder = typeof input.packId === "string" && /^[\w-]{1,48}$/.test(input.packId) ? `avatars/${input.packId}` : "avatars";
    const modelPath = `${folder}/${fileName}`;
    await ctx.broker.call("workspace.commit", { path: modelPath, content: modelBase64, binary: true });

    let savedManifest: string | undefined;
    if (input.manifest !== undefined) {
      const normalized = normalizeAvatarManifest({ ...(isRecord(input.manifest) ? input.manifest : {}), modelFile: fileName });
      savedManifest = `${folder}/avatar.json`;
      await ctx.broker.call("workspace.commit", {
        path: savedManifest,
        content: `${JSON.stringify(normalized, null, 2)}\n`,
        binary: false,
      });
    }
    return { path: savedManifest ?? modelPath, ...(savedManifest ? { savedManifest } : {}) };
  }

  return {
    describe: () => ({ tools: companionTools() }),
    health: () => ({ ok: !disposed, schema: 1 }),
    invoke(request) {
      const run = queue.catch(() => undefined).then(async () => {
        guard();
        if (request.generation !== ctx.generation || !request.scope.sessionId || !request.scope.workspaceId) {
          throw new CompanionError("Stale generation or invalid scope", 409, "stale_generation");
        }
        const input = isRecord(request.input) ? request.input : {};

        if (request.kind === "tool") {
          if (request.action === "tool_state") {
            const [{ state }, voice, activity, avatars] = await Promise.all([
              readState(),
              ctx.broker.call("voice.capabilities", {}).catch(() => null),
              ctx.broker.call("session.activity", { after: 0, limit: 10 }).catch(() => null),
              listWorkspaceAvatars(),
            ]);
            return { state, voice, activity, avatars };
          }
          if (request.action === "tool_react") {
            const emotion = typeof input.emotion === "string" && (COMPANION_EMOTIONS as readonly string[]).includes(input.emotion)
              ? (input.emotion as CompanionEmotion)
              : null;
            if (!emotion) throw new CompanionError("Invalid companion emotion");
            const { revision, state } = await readState();
            const reaction = {
              emotion,
              ...(typeof input.caption === "string" && input.caption.trim() ? { caption: input.caption.trim().slice(0, 160) } : {}),
              ...(typeof input.speakText === "string" && input.speakText.trim() ? { speakText: input.speakText.trim().slice(0, 300) } : {}),
              ts: Date.now(),
            };
            await saveState(revision, { ...state, lastReaction: reaction });
            return { ok: true, reaction };
          }
          throw new CompanionError(`Unknown tool action: ${request.action}`, 404, "unknown_action");
        }

        switch (request.action) {
          case "status": {
            const [{ state }, voice, activity, avatars] = await Promise.all([
              readState(),
              ctx.broker.call("voice.capabilities", {}).catch(() => null),
              ctx.broker.call("session.activity", { after: 0, limit: 20 }).catch(() => null),
              listWorkspaceAvatars(),
            ]);
            return { state, voice, activity, avatars };
          }
          case "configure": {
            const { revision, state } = await readState();
            const nextConfig = normalizeCompanionConfig(input, state.config);
            const nextState: CompanionState = { ...state, config: nextConfig };
            await saveState(revision, nextState);
            return { state: nextState };
          }
          case "voice_capabilities":
            return ctx.broker.call("voice.capabilities", {});
          case "voice_mint_realtime":
            return ctx.broker.call("voice.mintRealtimeSession", input as never);
          case "voice_synthesize":
            return ctx.broker.call("voice.synthesize", input as never);
          case "voice_transcribe":
            return ctx.broker.call("voice.transcribe", input as never);
          case "session_activity":
            return ctx.broker.call("session.activity", input as never);
          case "avatar_list":
            return { avatars: await listWorkspaceAvatars() };
          case "avatar_load":
            return loadWorkspaceAvatar(input.path);
          case "avatar_import":
            return importWorkspaceAvatar(input);
          default:
            throw new CompanionError(`Unknown action: ${request.action}`, 404, "unknown_action");
        }
      });
      queue = run.catch(() => undefined);
      return run;
    },
    dispose() {
      disposed = true;
    },
  };
};
