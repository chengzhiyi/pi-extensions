import type { AvatarPackManifest, CompanionConfig, CompanionState } from "../contract/types.ts";
import type { AvatarCacheStore } from "./avatar-cache.ts";

export interface LoadedAvatarPayload {
  path: string;
  modelPath: string;
  format: "glb" | "vrm";
  hash?: string;
  manifest?: AvatarPackManifest;
  modelBase64: string;
}

export interface BootstrapPayload {
  state: CompanionState;
  avatar: LoadedAvatarPayload | null;
  avatarCacheHit: boolean;
  avatarHash?: string;
  avatarManifest?: AvatarPackManifest;
  avatarError?: string;
}

export interface AvatarStartupLoaderDeps {
  cache: AvatarCacheStore;
  fetchBootstrap: (cacheHint?: { cachedPath: string; cachedHash: string }) => Promise<BootstrapPayload>;
  fetchSecondary: () => Promise<void>;
  onConfig: (config: CompanionConfig) => void;
  onVoiceHint: (voiceHint: AvatarPackManifest["voiceHint"] | undefined) => void;
  loadModelBuffer: (buffer: ArrayBuffer, manifest?: AvatarPackManifest) => Promise<void>;
  loadBuiltinOrb: () => void;
  notifyError: (message: string) => void;
}

export interface AvatarStartupLoader {
  sync(): Promise<void>;
  markLoaded(avatarKey: string): void;
  currentLoadedKey(): string | null;
}

export function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/**
 * Coordinates zero-flash avatar startup:
 * 1. Reads local cached GLB/VRM bytes + hash (if any)
 * 2. Calls lightweight `bootstrap` RPC (no voice.capabilities / gcloud wait)
 * 3. Renders the configured custom avatar directly (or builtin orb only when configured / on fallback)
 * 4. Fires secondary status (voice capabilities, avatar list) asynchronously without blocking first frame
 */
export function createAvatarStartupLoader(deps: AvatarStartupLoaderDeps): AvatarStartupLoader {
  let seq = 0;
  let loadedKey: string | null = null;

  const ensureFallbackOrb = () => {
    if (loadedKey === null) {
      deps.onVoiceHint(undefined);
      deps.loadBuiltinOrb();
      loadedKey = "builtin:orb";
    }
  };

  return {
    markLoaded(avatarKey: string) {
      loadedKey = avatarKey;
    },
    currentLoadedKey() {
      return loadedKey;
    },
    async sync(): Promise<void> {
      const mySeq = ++seq;
      try {
        const cached = await deps.cache.read().catch(() => null);
        if (mySeq !== seq) return;

        const cacheHint = cached ? { cachedPath: cached.path, cachedHash: cached.hash } : undefined;
        const boot = await deps.fetchBootstrap(cacheHint);
        if (mySeq !== seq) return;

        const config = boot.state.config;
        deps.onConfig(config);

        // Kick off slower secondary queries (voice capabilities, avatar directory scan) without blocking avatar first frame
        void deps.fetchSecondary().catch(() => {});

        if (config.activeAvatar === "builtin:orb") {
          if (loadedKey !== "builtin:orb") {
            deps.onVoiceHint(undefined);
            deps.loadBuiltinOrb();
            loadedKey = "builtin:orb";
          }
          void deps.cache.clear().catch(() => {});
          return;
        }

        if (boot.avatarCacheHit && cached && cached.path === config.activeAvatar) {
          const targetKey = `${cached.path}@${boot.avatarHash ?? cached.hash}`;
          const manifest = boot.avatarManifest ?? cached.manifest;
          deps.onVoiceHint(manifest?.voiceHint);
          if (loadedKey !== targetKey) {
            await deps.loadModelBuffer(cached.buffer.slice(0), manifest);
            if (mySeq !== seq) return;
            loadedKey = targetKey;
          }
          return;
        }

        if (boot.avatar?.modelBase64) {
          const targetKey = `${boot.avatar.path}@${boot.avatar.hash ?? ""}`;
          deps.onVoiceHint(boot.avatar.manifest?.voiceHint);
          if (loadedKey !== targetKey) {
            const buffer = base64ToArrayBuffer(boot.avatar.modelBase64);
            await deps.loadModelBuffer(buffer.slice(0), boot.avatar.manifest);
            if (mySeq !== seq) return;
            loadedKey = targetKey;
            if (boot.avatar.hash) {
              void deps.cache.write({
                path: boot.avatar.path,
                hash: boot.avatar.hash,
                ...(boot.avatar.manifest ? { manifest: boot.avatar.manifest } : {}),
                buffer,
              }).catch(() => {});
            }
          }
          return;
        }

        // Custom avatar configured, but failed to load on runtime side (or cache hit lost buffer)
        const errMsg = boot.avatarError ?? "未找到指定角色模型";
        deps.notifyError(`加载角色失败，已回退默认形象：${errMsg}`);
        deps.onVoiceHint(undefined);
        deps.loadBuiltinOrb();
        loadedKey = "builtin:orb";
      } catch (err) {
        if (mySeq !== seq) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (loadedKey === null) {
          ensureFallbackOrb();
        } else {
          deps.notifyError(`刷新角色失败：${msg}`);
        }
      }
    },
  };
}
