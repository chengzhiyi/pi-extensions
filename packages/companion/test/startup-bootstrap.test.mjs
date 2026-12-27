import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createRuntime } from "../dist/runtime.js";
import { normalizeCompanionConfig } from "../src/contract/types.ts";
import { createAvatarStartupLoader } from "../src/frame/startup-loader.ts";

function createMockBroker() {
  const state = new Map();
  const files = new Map();
  const calls = [];
  return {
    calls,
    files,
    async call(method, input) {
      calls.push([method, input]);
      if (method === "state.read") return state.get(input.key) ?? null;
      if (method === "state.compareAndSwap") {
        const cur = state.get(input.key) ?? { revision: 0, schema: 1, value: null };
        assert.equal(input.expectedRevision, cur.revision);
        const next = { revision: cur.revision + 1, schema: input.schema ?? 1, value: input.value };
        state.set(input.key, next);
        return next;
      }
      if (method === "workspace.read") {
        const rec = files.get(input.path);
        if (!rec) return null;
        return rec.binary
          ? { base64: rec.content, bytes: Buffer.from(rec.content, "base64").length, hash: rec.hash }
          : { text: rec.content, hash: rec.hash };
      }
      if (method === "workspace.commit") {
        const existing = files.get(input.path);
        assert.equal(input.expectedHash, existing?.hash ?? null);
        const isBin = typeof input.base64 === "string";
        const content = isBin ? input.base64 : input.text;
        const hash = createHash("sha256").update(isBin ? Buffer.from(content, "base64") : content).digest("hex");
        files.set(input.path, { content, binary: isBin, hash });
        return { hash };
      }
      if (method === "voice.capabilities") {
        throw new Error("bootstrap must never block on voice.capabilities");
      }
      if (method === "workspace.list" || method === "session.activity") {
        throw new Error(`bootstrap must not invoke slow method: ${method}`);
      }
      throw new Error(`Unexpected broker call: ${method}`);
    },
  };
}

test("runtime bootstrap returns config and custom avatar without calling voice.capabilities, and honors cache hash hits", async () => {
  const broker = createMockBroker();
  const runtime = createRuntime({ pluginId: "@chengzhiyi/pi-companion", version: "0.1.0", generation: 1, broker });
  const scope = { cwd: "/tmp/ws", workspaceId: "ws-1", sessionId: "sess-1" };

  // Default builtin:orb bootstrap does not touch workspace or voice.capabilities
  const initial = await runtime.invoke({
    requestId: "b0", generation: 1, scope, kind: "action", action: "bootstrap", input: {},
  });
  assert.equal(initial.state.config.activeAvatar, "builtin:orb");
  assert.equal(initial.avatar, null);
  assert.equal(initial.avatarCacheHit, false);

  // Import & configure a custom avatar pack
  await runtime.invoke({
    requestId: "b1", generation: 1, scope, kind: "action", action: "avatar_import",
    input: {
      packId: "dengdou",
      fileName: "dengdou.glb",
      modelBase64: Buffer.from("GLB_V1_DATA").toString("base64"),
      manifest: { id: "dengdou", name: "Dengdou", voiceHint: { voice: "Puck" } },
    },
  });
  await runtime.invoke({
    requestId: "b2", generation: 1, scope, kind: "action", action: "configure",
    input: { activeAvatar: "avatars/dengdou/avatar.json" },
  });

  // Cold bootstrap returns modelBase64 + hash + manifest in a single RPC
  const cold = await runtime.invoke({
    requestId: "b3", generation: 1, scope, kind: "action", action: "bootstrap", input: {},
  });
  assert.equal(cold.avatarCacheHit, false);
  assert.equal(cold.avatar.path, "avatars/dengdou/avatar.json");
  assert.equal(Buffer.from(cold.avatar.modelBase64, "base64").toString(), "GLB_V1_DATA");
  assert.ok(typeof cold.avatar.hash === "string" && cold.avatar.hash.length > 0);
  assert.equal(cold.avatar.manifest.name, "Dengdou");

  // Warm bootstrap with matching cachedPath + cachedHash omits modelBase64
  const warm = await runtime.invoke({
    requestId: "b4", generation: 1, scope, kind: "action", action: "bootstrap",
    input: { cachedPath: cold.avatar.path, cachedHash: cold.avatar.hash },
  });
  assert.equal(warm.avatarCacheHit, true);
  assert.equal(warm.avatarHash, cold.avatar.hash);
  assert.equal(warm.avatar, null);
  assert.equal(warm.avatarManifest.name, "Dengdou");

  // Re-importing updated GLB invalidates hash and returns fresh bytes
  await runtime.invoke({
    requestId: "b5", generation: 1, scope, kind: "action", action: "avatar_import",
    input: {
      packId: "dengdou",
      fileName: "dengdou.glb",
      modelBase64: Buffer.from("GLB_V2_UPDATED").toString("base64"),
      manifest: { id: "dengdou", name: "Dengdou V2" },
    },
  });
  const invalidated = await runtime.invoke({
    requestId: "b6", generation: 1, scope, kind: "action", action: "bootstrap",
    input: { cachedPath: cold.avatar.path, cachedHash: cold.avatar.hash },
  });
  assert.equal(invalidated.avatarCacheHit, false);
  assert.notEqual(invalidated.avatar.hash, cold.avatar.hash);
  assert.equal(Buffer.from(invalidated.avatar.modelBase64, "base64").toString(), "GLB_V2_UPDATED");

  // Missing custom avatar returns avatarError cleanly instead of throwing
  await runtime.invoke({
    requestId: "b7", generation: 1, scope, kind: "action", action: "configure",
    input: { activeAvatar: "avatars/missing/avatar.json" },
  });
  const missing = await runtime.invoke({
    requestId: "b8", generation: 1, scope, kind: "action", action: "bootstrap", input: {},
  });
  assert.equal(missing.avatar, null);
  assert.equal(missing.avatarCacheHit, false);
  assert.match(missing.avatarError, /not found/i);
});

test("createAvatarStartupLoader loads custom avatar directly without flashing builtin orb, caches bytes, and decouples slow voice status", async () => {
  const events = [];
  let cachedEntry = null;
  const cache = {
    async read() { return cachedEntry; },
    async write(entry) { cachedEntry = entry; },
    async clear() { cachedEntry = null; },
  };

  let releaseVoiceCaps;
  const voiceCapsPromise = new Promise((resolve) => { releaseVoiceCaps = resolve; });
  const glbBytes = Buffer.from("CUSTOM_GLB_BYTES");
  let bootstrapCalls = 0;

  const loader = createAvatarStartupLoader({
    cache,
    async fetchBootstrap(cacheHint) {
      bootstrapCalls += 1;
      if (cacheHint?.cachedPath === "avatars/dengdou/avatar.json" && cacheHint?.cachedHash === "hash-v1") {
        return {
          state: { config: normalizeCompanionConfig({ activeAvatar: "avatars/dengdou/avatar.json" }) },
          avatar: null,
          avatarCacheHit: true,
          avatarHash: "hash-v1",
          avatarManifest: { schema: "pi-avatar/v1", id: "dengdou", name: "Dengdou", format: "glb", modelFile: "dengdou.glb" },
        };
      }
      return {
        state: { config: normalizeCompanionConfig({ activeAvatar: "avatars/dengdou/avatar.json" }) },
        avatar: {
          path: "avatars/dengdou/avatar.json",
          modelPath: "avatars/dengdou/dengdou.glb",
          format: "glb",
          hash: "hash-v1",
          modelBase64: glbBytes.toString("base64"),
          manifest: { schema: "pi-avatar/v1", id: "dengdou", name: "Dengdou", format: "glb", modelFile: "dengdou.glb" },
        },
        avatarCacheHit: false,
      };
    },
    async fetchSecondary() {
      await voiceCapsPromise;
      events.push("secondary-done");
    },
    onConfig(config) { events.push(`config:${config.activeAvatar}`); },
    onVoiceHint(hint) { events.push(`voiceHint:${hint?.voice ?? "none"}`); },
    async loadModelBuffer(buf, manifest) {
      events.push(`loadModel:${manifest?.name}:${Buffer.from(buf).toString()}`);
    },
    loadBuiltinOrb() { events.push("loadBuiltinOrb"); },
    notifyError(msg) { events.push(`error:${msg}`); },
  });

  // Cold startup: custom model loads directly while slow secondary (voice.capabilities) is still pending
  await loader.sync();
  assert.equal(events.includes("loadBuiltinOrb"), false, "must not flash builtin orb when custom avatar is active");
  assert.equal(events.includes("loadModel:Dengdou:CUSTOM_GLB_BYTES"), true);
  assert.equal(events.includes("secondary-done"), false, "avatar load must not wait for voice.capabilities");
  assert.equal(cachedEntry?.hash, "hash-v1");

  // Second sync (e.g. redundant mount update) hits cache and skips redundant model reload
  events.length = 0;
  await loader.sync();
  assert.equal(bootstrapCalls, 2);
  assert.equal(events.some((e) => e.startsWith("loadModel:")), false, "unchanged avatar should not re-parse model");
  assert.equal(events.includes("loadBuiltinOrb"), false);

  // Fresh loader instance with warm cache loads directly from cached ArrayBuffer without modelBase64
  const warmEvents = [];
  const warmLoader = createAvatarStartupLoader({
    cache,
    async fetchBootstrap(cacheHint) {
      assert.equal(cacheHint?.cachedPath, "avatars/dengdou/avatar.json");
      assert.equal(cacheHint?.cachedHash, "hash-v1");
      return {
        state: { config: normalizeCompanionConfig({ activeAvatar: "avatars/dengdou/avatar.json" }) },
        avatar: null,
        avatarCacheHit: true,
        avatarHash: "hash-v1",
        avatarManifest: { schema: "pi-avatar/v1", id: "dengdou", name: "Dengdou", format: "glb", modelFile: "dengdou.glb" },
      };
    },
    async fetchSecondary() {},
    onConfig() {},
    onVoiceHint() {},
    async loadModelBuffer(buf, manifest) {
      warmEvents.push(`warm:${manifest?.name}:${Buffer.from(buf).toString()}`);
    },
    loadBuiltinOrb() { warmEvents.push("loadBuiltinOrb"); },
    notifyError(msg) { warmEvents.push(`error:${msg}`); },
  });
  await warmLoader.sync();
  assert.deepEqual(warmEvents, ["warm:Dengdou:CUSTOM_GLB_BYTES"]);

  // Failure fallback: if bootstrap fails and nothing is mounted yet, gracefully load builtin orb so canvas is never stuck blank
  const fallbackEvents = [];
  const failingLoader = createAvatarStartupLoader({
    cache: { async read() { return null; }, async write() {}, async clear() {} },
    async fetchBootstrap() { throw new Error("RPC timeout"); },
    async fetchSecondary() {},
    onConfig() {},
    onVoiceHint() {},
    async loadModelBuffer() {},
    loadBuiltinOrb() { fallbackEvents.push("loadBuiltinOrb"); },
    notifyError() {},
  });
  await failingLoader.sync();
  assert.deepEqual(fallbackEvents, ["loadBuiltinOrb"]);

  releaseVoiceCaps();
});
