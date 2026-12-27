import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRuntime } from "../dist/runtime.js";
import { normalizeAvatarManifest, normalizeCompanionConfig, normalizeWorkspaceAvatarPath } from "../src/contract/types.ts";
import { PcmRingBuffer, StreamingClauseSplitter } from "../src/frame/clause-splitter.ts";
import { EmotionDirector } from "../src/frame/emotion-director.ts";
import { describeVoiceReadiness, formatAvatarLabel } from "../src/frame/ui-helpers.ts";
import { classifyVoiceErrorCaption } from "../src/frame/voice-controller.ts";

const pkgRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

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
      if (method === "workspace.list") {
        const entries = [...files.entries()].map(([path, v]) => ({
          path,
          size: v.content.length,
          mtimeMs: Date.now(),
          extension: path.slice(path.lastIndexOf(".")),
        }));
        return { entries, truncated: false };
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
        return { recommendedTrack: "streaming", providers: [{ provider: "local", authState: "ready", realtime: false, tts: true, stt: false }] };
      }
      if (method === "session.activity") {
        return { events: [], next: 0, currentState: "idle" };
      }
      throw new Error(`Unexpected broker call: ${method}`);
    },
  };
}

test("avatar manifest and workspace path validators reject path traversal and normalize valid packs", () => {
  assert.equal(normalizeWorkspaceAvatarPath("avatars/sample/avatar.json"), "avatars/sample/avatar.json");
  assert.equal(normalizeWorkspaceAvatarPath("avatars/hero.vrm"), "avatars/hero.vrm");
  assert.equal(normalizeWorkspaceAvatarPath("../secret.glb"), null);
  assert.equal(normalizeWorkspaceAvatarPath("/etc/passwd.glb"), null);
  assert.equal(normalizeWorkspaceAvatarPath("avatars/script.js"), null);

  const manifest = normalizeAvatarManifest({
    schema: "pi-avatar/v1",
    id: "mascot-1",
    name: "Sample Mascot",
    modelFile: "model.glb",
    scale: 1.2,
    bones: { head: "Head", mouth: "Mouth", accentLight: "LampBulb" },
    accentColors: { happy: "#34d399" },
  });
  assert.equal(manifest.format, "glb");
  assert.equal(manifest.bones?.head, "Head");
  assert.throws(() => normalizeAvatarManifest({ schema: "pi-avatar/v1", modelFile: "../bad.glb" }));

  const cfg = normalizeCompanionConfig({ activeAvatar: "avatars/hero.vrm", voiceTrack: "realtime", shortcut: "Alt+Space", overlaySize: "mini" });
  assert.equal(cfg.activeAvatar, "avatars/hero.vrm");
  assert.equal(cfg.voiceTrack, "realtime");
  assert.equal(cfg.overlaySize, "mini");
  assert.equal(normalizeCompanionConfig({ overlaySize: "huge" }).overlaySize, "compact");
});

test("runtime handles tools, avatar pack import/load, configure, and voice broker relay cleanly", async () => {
  const broker = createMockBroker();
  const runtime = createRuntime({ pluginId: "@chengzhiyi/pi-companion", version: "0.1.0", generation: 1, broker });
  const desc = await runtime.describe();
  assert.deepEqual(desc.tools.map((t) => t.name), ["companion_state", "companion_react"]);

  const scope = { cwd: "/tmp/ws", workspaceId: "ws-1", sessionId: "sess-1" };
  const imported = await runtime.invoke({
    requestId: "r1", generation: 1, scope, kind: "action", action: "avatar_import",
    input: {
      packId: "demo-pack",
      fileName: "character.glb",
      modelBase64: Buffer.from("glTF_BINARY").toString("base64"),
      manifest: { id: "demo-pack", name: "Demo Avatar", bones: { head: "Head" } },
    },
  });
  assert.equal(imported.path, "avatars/demo-pack/avatar.json");

  const loaded = await runtime.invoke({
    requestId: "r2", generation: 1, scope, kind: "action", action: "avatar_load",
    input: { path: "avatars/demo-pack/avatar.json" },
  });
  assert.equal(loaded.format, "glb");
  assert.equal(loaded.manifest.name, "Demo Avatar");
  assert.equal(Buffer.from(loaded.modelBase64, "base64").toString(), "glTF_BINARY");

  const configured = await runtime.invoke({
    requestId: "r3", generation: 1, scope, kind: "action", action: "configure",
    input: { activeAvatar: "avatars/demo-pack/avatar.json", wakeWordEnabled: true, wakeWord: "你好小派" },
  });
  assert.equal(configured.state.config.activeAvatar, "avatars/demo-pack/avatar.json");
  assert.equal(configured.state.config.wakeWordEnabled, true);

  const reacted = await runtime.invoke({
    requestId: "r4", generation: 1, scope, kind: "tool", action: "tool_react",
    input: { emotion: "happy", caption: "搞定啦！" },
  });
  assert.equal(reacted.ok, true);
  assert.equal(reacted.reaction.emotion, "happy");

  const state = await runtime.invoke({ requestId: "r5", generation: 1, scope, kind: "tool", action: "tool_state", input: {} });
  assert.equal(state.state.config.activeAvatar, "avatars/demo-pack/avatar.json");
  assert.equal(state.avatars.length, 2);
});

test("EmotionDirector maps session activity & power state to adaptive 0/15/30/60fps", () => {
  const dir = new EmotionDirector();
  assert.equal(dir.snapshot().targetFps, 15);

  dir.onSessionActivity({ seq: 1, ts: Date.now(), sessionId: "s1", type: "thinking" });
  assert.equal(dir.snapshot().emotion, "thinking");
  assert.equal(dir.snapshot().targetFps, 60);

  dir.onSessionActivity({ seq: 2, ts: Date.now(), sessionId: "s1", type: "tool_start", toolName: "sheets_patch" });
  assert.equal(dir.snapshot().emotion, "working");
  assert.equal(dir.snapshot().actionable, false);
  assert.match(dir.snapshot().caption, /sheets_patch/);

  dir.onSessionActivity({ seq: 3, ts: Date.now(), sessionId: "s1", type: "interaction_pending" });
  assert.equal(dir.snapshot().emotion, "confused");
  assert.equal(dir.snapshot().actionable, true);
  dir.clearCaption();
  assert.equal(dir.snapshot().caption, "");
  assert.equal(dir.snapshot().actionable, false);

  dir.setPowerState({ onBattery: true });
  assert.equal(dir.snapshot().targetFps, 30);

  dir.setPowerState({ sleeping: true });
  assert.equal(dir.snapshot().emotion, "sleep");
  assert.equal(dir.snapshot().targetFps, 0);
  dir.dispose();
});

test("StreamingClauseSplitter splits Chinese/English clauses early, handles >200-char sliding windows, and PcmRingBuffer flushes cleanly", () => {
  const splitter = new StreamingClauseSplitter();
  assert.deepEqual(splitter.pushCumulative("好嘞，我马上"), ["好嘞，"]);
  assert.deepEqual(splitter.pushCumulative("好嘞，我马上帮你改好表格！接下来"), ["我马上帮你改好表格！"]);
  assert.equal(splitter.flush(), "接下来");

  // Long streaming reply truncated to trailing 200-char sliding windows must never stall or drop text
  splitter.reset();
  const longReply = `${Array.from({ length: 12 }, (_, i) => `第${i + 1}条内容先说明背景信息，确保总长度超过两百字。`).join("")}最后一句：搞定啦！`;
  assert.ok(longReply.length > 260);
  const emitted = [];
  for (let end = 40; end <= longReply.length; end += 45) {
    emitted.push(...splitter.pushCumulative(longReply.slice(Math.max(0, end - 200), end)));
  }
  emitted.push(...splitter.pushCumulative(longReply.slice(-200)));
  const tail = splitter.flush();
  if (tail) emitted.push(tail);
  assert.equal(emitted.join(""), longReply);

  const ring = new PcmRingBuffer(4800);
  const frame = new Int16Array(480).fill(12000);
  ring.push(frame);
  assert.equal(ring.length, 480);
  const out = new Float32Array(128);
  const pulled = ring.pull(out);
  assert.equal(pulled.filled, 128);
  assert.ok(pulled.rms > 0.3);
  ring.flush();
  assert.equal(ring.length, 0);
});

test("classifyVoiceErrorCaption distinguishes billing/spend-cap exhaustion from generic STT failure", () => {
  assert.match(
    classifyVoiceErrorCaption("google-vertex billing credits are depleted"),
    /额度已达上限/,
  );
  assert.match(
    classifyVoiceErrorCaption("google-vertex STT failed (403): Spend cap breached for project"),
    /额度已达上限/,
  );
  assert.equal(
    classifyVoiceErrorCaption("network timeout"),
    "语音识别不可用，请检查账号或改用文字输入",
  );
});

test("ui helpers produce concise user-friendly avatar labels and plain-language voice readiness", async () => {
  assert.equal(formatAvatarLabel("avatars/mascot/avatar.json"), "mascot");
  assert.equal(formatAvatarLabel("avatars/hero.vrm"), "hero");
  assert.equal(formatAvatarLabel("avatars/packs/bot.glb"), "bot");

  const desktopReady = describeVoiceReadiness(
    { recommendedTrack: "realtime", providers: [{ provider: "google-vertex", authState: "ready", realtime: true, tts: true, stt: true }] },
    { isDesktop: true, shortcut: "Alt+Space" },
  );
  assert.equal(desktopReady.tone, "ready");
  assert.match(desktopReady.text, /Alt\+Space/);
  assert.doesNotMatch(desktopReady.text, /ModelRuntime|authState|recommendedTrack/i);

  const webReady = describeVoiceReadiness(
    { recommendedTrack: "streaming", providers: [{ provider: "openai", authState: "ready", realtime: false, tts: true, stt: true }] },
    { isDesktop: false },
  );
  assert.equal(webReady.tone, "ready");
  assert.match(webReady.text, /点击形象/);

  const depleted = describeVoiceReadiness(
    { recommendedTrack: "local", providers: [{ provider: "google-vertex", authState: "billing_depleted", realtime: false, tts: false, stt: false }] },
    { isDesktop: true },
  );
  assert.equal(depleted.tone, "warn");
  assert.match(depleted.text, /额度不足/);

  const pkg = JSON.parse(await readFile(resolve(pkgRoot, "package.json"), "utf8"));
  assert.equal(pkg.piWebapp.contribution.entry.hidden, true);
  assert.ok(pkg.piWebapp.capabilities.includes("ui.overlay"));
});

test("dist/resources.json matches every controlled asset byte size and SHA-256 with zero inline script", async () => {
  const manifest = JSON.parse(await readFile(resolve(pkgRoot, "dist/resources.json"), "utf8"));
  assert.equal(manifest.version, 1);
  assert.ok(manifest.files.some((f) => f.path === "./dist/audio-worklet.js"));
  for (const entry of manifest.files) {
    const bytes = await readFile(resolve(pkgRoot, entry.path));
    assert.equal(bytes.length, entry.bytes, `size mismatch for ${entry.path}`);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), entry.sha256, `sha256 mismatch for ${entry.path}`);
    if (entry.path.endsWith(".html")) {
      const html = bytes.toString("utf8");
      assert.equal(/<script(?![^>]*\bsrc=)/i.test(html), false, `inline script disallowed in ${entry.path}`);
      assert.equal(/<style\b/i.test(html), false, `inline style disallowed in ${entry.path}`);
    }
  }
});
