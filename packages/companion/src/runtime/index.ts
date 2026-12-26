import { createHash } from "node:crypto";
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
    const rec = (await ctx.broker.call("state.read", { key: STATE_KEY, scope: "global" }).catch(() => null)) as HostedStateRecord | null;
    if (!rec) return { revision: 0, state: normalizeCompanionState(null) };
    return { revision: rec.revision, state: normalizeCompanionState(rec.value) };
  }

  async function saveState(expectedRevision: number, state: CompanionState): Promise<number> {
    const updated = (await ctx.broker.call("state.compareAndSwap", {
      key: STATE_KEY,
      expectedRevision,
      schema: 1,
      value: state,
      scope: "global",
    })) as HostedStateRecord;
    return updated.revision;
  }

  async function listAvatarsInScope(scope: "global" | "workspace"): Promise<Array<{ path: string; format: "glb" | "vrm" | "manifest"; size: number }>> {
    try {
      const res = await ctx.broker.call("workspace.list", { prefix: "avatars", maxDepth: 4, maxEntries: 120, ...(scope === "global" ? { scope: "global" } : {}) } as never) as { entries?: Array<{ path: string; size: number }> };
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

  async function listWorkspaceAvatars(): Promise<Array<{ path: string; format: "glb" | "vrm" | "manifest"; size: number }>> {
    const [globalList, wsList] = await Promise.all([listAvatarsInScope("global"), listAvatarsInScope("workspace")]);
    const merged = new Map<string, { path: string; format: "glb" | "vrm" | "manifest"; size: number }>();
    for (const item of wsList) merged.set(item.path, item);
    for (const item of globalList) merged.set(item.path, item);
    return [...merged.values()];
  }

  async function readAvatarFile(path: string): Promise<{ text?: string; base64?: string; content?: string; hash?: string } | null> {
    const globalRes = await ctx.broker.call("workspace.read", { path, scope: "global" } as never).catch(() => null) as { text?: string; base64?: string; content?: string; hash?: string } | null;
    if (globalRes) return globalRes;
    return await ctx.broker.call("workspace.read", { path }).catch(() => null) as { text?: string; base64?: string; content?: string; hash?: string } | null;
  }

  function hashContent(raw: string, existing?: string): string {
    if (typeof existing === "string" && existing.trim()) return existing.trim();
    return createHash("sha256").update(raw).digest("hex");
  }

  async function loadWorkspaceAvatar(rawPath: unknown): Promise<{
    path: string;
    modelPath: string;
    format: "glb" | "vrm";
    hash: string;
    manifest?: AvatarPackManifest;
    modelBase64: string;
  }> {
    const normalized = normalizeWorkspaceAvatarPath(rawPath);
    if (!normalized) throw new CompanionError("Invalid avatar workspace path");
    if (normalized.toLowerCase().endsWith(".json")) {
      const manifestRes = await readAvatarFile(normalized);
      const manifestText = manifestRes?.text ?? manifestRes?.content;
      if (typeof manifestText !== "string") throw new CompanionError(`Avatar manifest not found: ${normalized}`, 404, "not_found");
      let parsed: unknown;
      try { parsed = JSON.parse(manifestText); } catch { throw new CompanionError("Invalid avatar.json syntax"); }
      const manifest = normalizeAvatarManifest(parsed);
      const modelPath = normalizeWorkspaceAvatarPath(joinPosix(dirnamePosix(normalized), manifest.modelFile));
      if (!modelPath) throw new CompanionError("Invalid modelFile path in avatar.json");
      const bin = await readAvatarFile(modelPath);
      const modelBase64 = bin?.base64 ?? bin?.content;
      if (typeof modelBase64 !== "string") throw new CompanionError(`Avatar model not found: ${modelPath}`, 404, "not_found");
      const hash = `${hashContent(manifestText, manifestRes?.hash)}:${hashContent(modelBase64, bin?.hash)}`;
      return { path: normalized, modelPath, format: manifest.format, hash, manifest, modelBase64 };
    }
    const bin = await readAvatarFile(normalized);
    const modelBase64 = bin?.base64 ?? bin?.content;
    if (typeof modelBase64 !== "string") throw new CompanionError(`Avatar model not found: ${normalized}`, 404, "not_found");
    return {
      path: normalized,
      modelPath: normalized,
      format: normalized.toLowerCase().endsWith(".vrm") ? "vrm" : "glb",
      hash: hashContent(modelBase64, bin?.hash),
      modelBase64,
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
    const existingModel = (await ctx.broker.call("workspace.read", { path: modelPath, scope: "global" } as never).catch(() => null)) as { hash?: string } | null;
    await ctx.broker.call("workspace.commit", {
      path: modelPath,
      base64: modelBase64,
      expectedHash: existingModel?.hash ?? null,
      scope: "global",
    } as never);

    let savedManifest: string | undefined;
    if (input.manifest !== undefined) {
      const normalized = normalizeAvatarManifest({ ...(isRecord(input.manifest) ? input.manifest : {}), modelFile: fileName });
      savedManifest = `${folder}/avatar.json`;
      const existingManifest = (await ctx.broker.call("workspace.read", { path: savedManifest, scope: "global" } as never).catch(() => null)) as { hash?: string } | null;
      await ctx.broker.call("workspace.commit", {
        path: savedManifest,
        text: `${JSON.stringify(normalized, null, 2)}\n`,
        expectedHash: existingManifest?.hash ?? null,
        scope: "global",
      } as never);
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
          case "bootstrap": {
            const { state } = await readState();
            const activeAvatar = state.config.activeAvatar;
            if (activeAvatar === "builtin:orb") {
              return { state, avatar: null, avatarCacheHit: false };
            }
            const cachedPath = typeof input.cachedPath === "string" ? input.cachedPath : "";
            const cachedHash = typeof input.cachedHash === "string" ? input.cachedHash : "";
            try {
              const loaded = await loadWorkspaceAvatar(activeAvatar);
              if (cachedPath === loaded.path && cachedHash && cachedHash === loaded.hash) {
                return {
                  state,
                  avatar: null,
                  avatarCacheHit: true,
                  avatarHash: loaded.hash,
                  ...(loaded.manifest ? { avatarManifest: loaded.manifest } : {}),
                };
              }
              return { state, avatar: loaded, avatarCacheHit: false };
            } catch (err) {
              return {
                state,
                avatar: null,
                avatarCacheHit: false,
                avatarError: err instanceof Error ? err.message : String(err),
              };
            }
          }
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
