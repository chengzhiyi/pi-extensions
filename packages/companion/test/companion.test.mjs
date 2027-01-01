import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRuntime } from "../dist/runtime.js";
import {
  COMPANION_EMOTIONS,
  OVERLAY_SIZE_DIMENSIONS,
  emotionFallbackKey,
  isWorkingEmotion,
  normalizeAvatarManifest,
  normalizeCompanionConfig,
  normalizeWorkspaceAvatarPath,
} from "../src/contract/types.ts";
import { resolveAvatarBones } from "../src/frame/bone-resolver.ts";
import { PcmRingBuffer, StreamingClauseSplitter } from "../src/frame/clause-splitter.ts";
import { classifyWorkEmotion, EmotionDirector } from "../src/frame/emotion-director.ts";
import { createOverlayDragController } from "../src/frame/overlay-drag.ts";
import { evaluateProceduralPose } from "../src/frame/pose-library.ts";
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
    bones: {
      spine: "spine",
      head: "Head",
      mouth: "Mouth",
      leftEye: "EyeL",
      rightEye: "EyeR",
      leftArm: "left.arm",
      rightArm: "right.arm",
      leftForearm: "left.arm.hinge",
      rightForearm: "right.arm.hinge",
      leftLeg: "left.leg",
      rightLeg: "right.leg",
      accentLight: "LampBulb",
    },
    accentColors: { happy: "#34d399", working_typing: "#f59e0b" },
    clips: { working_typing: "TypeLoop", dragged: "AirDangle" },
  });
  assert.equal(manifest.format, "glb");
  assert.equal(manifest.bones?.spine, "spine");
  assert.equal(manifest.bones?.leftForearm, "left.arm.hinge");
  assert.equal(manifest.bones?.rightLeg, "right.leg");
  assert.equal(manifest.clips?.working_typing, "TypeLoop");
  assert.equal(emotionFallbackKey("working_typing"), "working");
  assert.equal(emotionFallbackKey("working_crafting"), "working");
  assert.equal(emotionFallbackKey("working_reading"), "working");
  assert.equal(emotionFallbackKey("dragged"), "wake");
  assert.equal(isWorkingEmotion("working_typing"), true);
  assert.equal(isWorkingEmotion("idle"), false);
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
  assert.equal(dir.snapshot().emotion, "working_typing");
  assert.equal(dir.snapshot().actionable, false);
  assert.match(dir.snapshot().caption, /sheets_patch/);

  dir.onSessionActivity({ seq: 21, ts: Date.now(), sessionId: "s1", type: "tool_start", toolName: "scene3d_patch" });
  assert.equal(dir.snapshot().emotion, "working_crafting");

  dir.onSessionActivity({ seq: 22, ts: Date.now(), sessionId: "s1", type: "tool_start", toolName: "grep_search" });
  assert.equal(dir.snapshot().emotion, "working_reading");

  // Dragging overlays airborne state & restores previous work emotion on release
  dir.setDragging(true);
  assert.equal(dir.snapshot().emotion, "dragged");
  assert.equal(dir.snapshot().targetFps, 60);
  dir.setDragging(false);
  assert.equal(dir.snapshot().emotion, "working_reading");

  // Completing any fine-grained working_* state transitions to celebratory happy
  dir.onSessionActivity({ seq: 23, ts: Date.now(), sessionId: "s1", type: "idle" });
  assert.equal(dir.snapshot().emotion, "happy");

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

test("classifyWorkEmotion routes generic tool categories cleanly and falls back to working", () => {
  assert.equal(classifyWorkEmotion("bash"), "working_typing");
  assert.equal(classifyWorkEmotion("edit_file"), "working_typing");
  assert.equal(classifyWorkEmotion("writeDoc"), "working_typing");
  assert.equal(classifyWorkEmotion("sheets_patch"), "working_typing");
  assert.equal(classifyWorkEmotion("scene3d_patch"), "working_crafting");
  assert.equal(classifyWorkEmotion("excalidraw_draw"), "working_crafting");
  assert.equal(classifyWorkEmotion("canvas_create"), "working_crafting");
  assert.equal(classifyWorkEmotion("pencil_edit"), "working_crafting");
  assert.equal(classifyWorkEmotion("video_render"), "working_crafting");
  assert.equal(classifyWorkEmotion("read_file"), "working_reading");
  assert.equal(classifyWorkEmotion("doc_read"), "working_reading");
  assert.equal(classifyWorkEmotion("git_status"), "working_reading");
  assert.equal(classifyWorkEmotion("grep"), "working_reading");
  assert.equal(classifyWorkEmotion("web_fetch"), "working_reading");
  assert.equal(classifyWorkEmotion("list_dir"), "working_reading");
  assert.equal(classifyWorkEmotion("custom_unknown_tool"), "working");
  assert.equal(classifyWorkEmotion(undefined), "working");
});

test("resolveAvatarBones matches dotted stylized rigs, Mixamo, VRM, and Rigify without confusing arm and forearm", () => {
  const dottedRig = {
    name: "Root",
    children: [
      {
        name: "pelvis",
        children: [
          {
            name: "spine",
            children: [
              { name: "Head", children: [{ name: "EyeL" }, { name: "EyeR" }, { name: "Mouth" }, { name: "LampBulb" }] },
              { name: "left.arm", children: [{ name: "left.arm.hinge", children: [{ name: "left.arm.end" }] }] },
              { name: "right.arm", children: [{ name: "right.arm.hinge", children: [{ name: "right.arm.end" }] }] },
            ],
          },
          { name: "left.leg", children: [{ name: "left.leg.hinge" }] },
          { name: "right.leg", children: [{ name: "right.leg.hinge" }] },
        ],
      },
    ],
  };
  const dotted = resolveAvatarBones(dottedRig);
  assert.equal(dotted.spine?.name, "spine");
  assert.equal(dotted.head?.name, "Head");
  assert.equal(dotted.leftArm?.name, "left.arm");
  assert.equal(dotted.rightArm?.name, "right.arm");
  assert.equal(dotted.leftForearm?.name, "left.arm.hinge");
  assert.equal(dotted.rightForearm?.name, "right.arm.hinge");
  assert.equal(dotted.leftLeg?.name, "left.leg");
  assert.equal(dotted.rightLeg?.name, "right.leg");
  assert.equal(dotted.leftEye?.name, "EyeL");
  assert.equal(dotted.rightEye?.name, "EyeR");

  const vrmRig = {
    name: "VrmRoot",
    children: [
      { name: "J_Bip_C_Spine" },
      { name: "J_Bip_C_Head" },
      { name: "J_Bip_L_UpperArm" },
      { name: "J_Bip_R_UpperArm" },
      { name: "J_Bip_L_LowerArm" },
      { name: "J_Bip_R_LowerArm" },
      { name: "J_Bip_L_UpperLeg" },
      { name: "J_Bip_R_UpperLeg" },
    ],
  };
  const vrm = resolveAvatarBones(vrmRig);
  assert.equal(vrm.spine?.name, "J_Bip_C_Spine");
  assert.equal(vrm.leftArm?.name, "J_Bip_L_UpperArm");
  assert.equal(vrm.leftForearm?.name, "J_Bip_L_LowerArm");
  assert.equal(vrm.rightLeg?.name, "J_Bip_R_UpperLeg");

  const mixamoRig = {
    name: "MixamoRoot",
    children: [
      { name: "mixamorig:Spine1" },
      { name: "mixamorig:Head" },
      { name: "mixamorig:LeftArm" },
      { name: "mixamorig:RightArm" },
      { name: "mixamorig:LeftForeArm" },
      { name: "mixamorig:RightForeArm" },
      { name: "mixamorig:LeftUpLeg" },
      { name: "mixamorig:RightUpLeg" },
    ],
  };
  const mixamo = resolveAvatarBones(mixamoRig);
  assert.equal(mixamo.spine?.name, "mixamorig:Spine1");
  assert.equal(mixamo.leftArm?.name, "mixamorig:LeftArm");
  assert.equal(mixamo.rightForearm?.name, "mixamorig:RightForeArm");
  assert.equal(mixamo.leftLeg?.name, "mixamorig:LeftUpLeg");

  const rigifyRig = {
    name: "RigifyRoot",
    children: [
      { name: "spine.001" },
      { name: "head" },
      { name: "upper_arm.L" },
      { name: "upper_arm.R" },
      { name: "forearm.L" },
      { name: "forearm.R" },
      { name: "thigh.L" },
      { name: "thigh.R" },
    ],
  };
  const rigify = resolveAvatarBones(rigifyRig);
  assert.equal(rigify.spine?.name, "spine.001");
  assert.equal(rigify.leftArm?.name, "upper_arm.L");
  assert.equal(rigify.rightForearm?.name, "forearm.R");
  assert.equal(rigify.leftLeg?.name, "thigh.L");
});

test("evaluateProceduralPose produces distinct silhouettes across emotions and reactive audio/drag dynamics", () => {
  for (const emotion of COMPANION_EMOTIONS) {
    const pose = evaluateProceduralPose({ emotion, t: 1.2, stateElapsed: 0.6, lipRms: 0.35, dragTilt: 0.12 });
    assert.ok(Number.isFinite(pose.spine.x) && Number.isFinite(pose.leftArm.x) && Number.isFinite(pose.blendSpeed));
  }

  const idle = evaluateProceduralPose({ emotion: "idle", t: 1.0, stateElapsed: 1.0, lipRms: 0, dragTilt: 0 });
  const listening = evaluateProceduralPose({ emotion: "listening", t: 1.0, stateElapsed: 0.1, lipRms: 0, dragTilt: 0 });
  const thinking = evaluateProceduralPose({ emotion: "thinking", t: 1.0, stateElapsed: 1.0, lipRms: 0, dragTilt: 0 });
  const typing = evaluateProceduralPose({ emotion: "working_typing", t: 1.0, stateElapsed: 1.0, lipRms: 0, dragTilt: 0 });
  const crafting = evaluateProceduralPose({ emotion: "working_crafting", t: 1.0, stateElapsed: 1.0, lipRms: 0, dragTilt: 0 });
  const reading = evaluateProceduralPose({ emotion: "working_reading", t: 1.0, stateElapsed: 1.0, lipRms: 0, dragTilt: 0 });
  const speakingQuiet = evaluateProceduralPose({ emotion: "speaking", t: 1.0, stateElapsed: 1.0, lipRms: 0.02, dragTilt: 0 });
  const speakingLoud = evaluateProceduralPose({ emotion: "speaking", t: 1.0, stateElapsed: 1.0, lipRms: 0.45, dragTilt: 0 });
  const confused = evaluateProceduralPose({ emotion: "confused", t: 1.0, stateElapsed: 1.0, lipRms: 0, dragTilt: 0 });
  const happy = evaluateProceduralPose({ emotion: "happy", t: 1.0, stateElapsed: 1.0, lipRms: 0, dragTilt: 0 });
  const dragged = evaluateProceduralPose({ emotion: "dragged", t: 1.0, stateElapsed: 0.5, lipRms: 0, dragTilt: 0.18 });
  const sleep = evaluateProceduralPose({ emotion: "sleep", t: 1.0, stateElapsed: 2.0, lipRms: 0, dragTilt: 0 });

  assert.ok(listening.blendSpeed > idle.blendSpeed, "listening snaps faster for barge-in");
  assert.ok(thinking.rightArm.x < -0.7 && thinking.rightForearm.x < -0.7, "thinking raises right hand toward chin");
  assert.ok(typing.spine.x > 0.1 && typing.leftArm.x < -0.5 && typing.rightArm.x < -0.5, "typing leans forward with raised arms");
  assert.ok(Math.abs(crafting.leftArm.z - typing.leftArm.z) > 0.2, "crafting silhouette differs clearly from typing");
  assert.ok(reading.head.x > 0.18, "reading pitches head down to scan");
  assert.ok(speakingLoud.leftArm.z > speakingQuiet.leftArm.z, "speaking gesture opens wider with higher voice RMS");
  assert.ok(confused.spine.x < -0.05 && confused.leftArm.z > 0.4 && confused.rightArm.z < -0.4, "confused leans back and shrugs");
  assert.ok(happy.leftArm.z > 1.0 && happy.rightArm.z < -1.0, "happy raises arms high in celebration");
  assert.ok(dragged.leftArm.z > 0.6 && Math.abs(dragged.leftLeg.x - dragged.rightLeg.x) > 0.1, "dragged spreads arms and dangles legs");
  assert.ok(sleep.head.x > 0.25 && sleep.eyeClose > 0.85, "sleep droops head and closes eyes");
});

test("overlay size dimensions and CSS protect speech bubble tail and dock bounds against clipping", async () => {
  // Worst-case 6 icon buttons + separator must fit inside every overlay size with clean margins
  assert.ok(OVERLAY_SIZE_DIMENSIONS.mini.width >= 176);
  assert.ok(OVERLAY_SIZE_DIMENSIONS.mini.height >= 210);
  assert.ok(OVERLAY_SIZE_DIMENSIONS.compact.width >= 208);
  assert.ok(OVERLAY_SIZE_DIMENSIONS.standard.width > OVERLAY_SIZE_DIMENSIONS.compact.width);

  const css = await readFile(resolve(pkgRoot, "src/frame/frame.css"), "utf8");
  const captionBlock = css.match(/\.overlay-caption\s*\{[^}]*\}/)?.[0] ?? "";
  assert.ok(captionBlock.length > 0, "expected .overlay-caption rule");
  assert.doesNotMatch(captionBlock, /overflow\s*:\s*hidden/, "outer .overlay-caption must not clip ::after tail");
  assert.doesNotMatch(css, /word-break\s*:\s*keep-all/, "keep-all causes awkward CJK/number line breaks");
  assert.match(css, /\.overlay-caption-text\s*\{[^}]*-webkit-line-clamp\s*:\s*3/s);
  assert.match(css, /\.overlay-canvas\s*\{[^}]*touch-action\s*:\s*none/s);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
});

test("createOverlayDragController supports touch drags inside web iframes without screenX reliance and preserves desktop mouse screen drags", async () => {
  // 1. Web iframe touch drag: uses iframe-local clientX/clientY serialized per frame (immune to iOS Safari screenX bugs)
  const webMoves = [];
  let pendingFrame = null;
  let started = 0;
  let ended = 0;
  const webDrag = createOverlayDragController({
    isDesktopWindow: () => false,
    moveBy: async (dx, dy) => { webMoves.push([dx, dy]); },
    scheduleAfterMove: (cb) => { pendingFrame = cb; },
    onDragStart: () => { started += 1; },
    onDragEnd: () => { ended += 1; },
  });

  // Ignore non-primary touch pointer
  assert.equal(webDrag.start({ pointerId: 9, pointerType: "touch", button: 0, isPrimary: false, clientX: 50, clientY: 60, screenX: 0, screenY: 0 }), false);
  // Start primary touch (screenX intentionally broken/0 as can occur in mobile Safari iframes)
  assert.equal(webDrag.start({ pointerId: 1, pointerType: "touch", button: 0, isPrimary: true, clientX: 50, clientY: 60, screenX: 0, screenY: 0 }), true);
  // Small finger jitter below 8px threshold stays a tap
  assert.deepEqual(webDrag.move({ pointerId: 1, clientX: 54, clientY: 63, screenX: 0, screenY: 0 }), { handled: true, moved: false });
  assert.equal(webMoves.length, 0);

  // Move finger by (-20, -30) -> triggers drag & moveBy
  assert.deepEqual(webDrag.move({ pointerId: 1, clientX: 30, clientY: 30, screenX: 0, screenY: 0 }), { handled: true, moved: true });
  assert.equal(started, 1);
  assert.deepEqual(webMoves, [[-20, -30]]);

  // Intermediate pointermove while previous host move is still committing must NOT double-count
  webDrag.move({ pointerId: 1, clientX: 25, clientY: 25, screenX: 0, screenY: 0 });
  assert.equal(webMoves.length, 1);

  // Once host commits move and paint frame completes, iframe origin shifted so finger at new offset yields next clean delta
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof pendingFrame, "function");
  pendingFrame?.();
  pendingFrame = null;
  webDrag.move({ pointerId: 1, clientX: 35, clientY: 45, screenX: 0, screenY: 0 });
  assert.deepEqual(webMoves, [[-20, -30], [-15, -15]]);

  const endTouch = webDrag.end(1, false);
  assert.deepEqual(endTouch, { handled: true, moved: true, cancelled: false, pointerType: "touch" });
  assert.equal(ended, 1);

  // 2. Desktop mouse drag: uses synchronous screenX/screenY deltas
  const desktopMoves = [];
  const mouseDrag = createOverlayDragController({
    isDesktopWindow: () => true,
    moveBy: (dx, dy) => { desktopMoves.push([dx, dy]); },
  });
  assert.equal(mouseDrag.start({ pointerId: 2, pointerType: "mouse", button: 2, isPrimary: true, clientX: 10, clientY: 10, screenX: 500, screenY: 500 }), false);
  assert.equal(mouseDrag.start({ pointerId: 2, pointerType: "mouse", button: 0, isPrimary: true, clientX: 10, clientY: 10, screenX: 500, screenY: 500 }), true);
  mouseDrag.move({ pointerId: 2, clientX: 10, clientY: 10, screenX: 512, screenY: 506 });
  mouseDrag.move({ pointerId: 2, clientX: 10, clientY: 10, screenX: 520, screenY: 510 });
  assert.deepEqual(desktopMoves, [[12, 6], [8, 4]]);
  assert.deepEqual(mouseDrag.end(2, false), { handled: true, moved: true, cancelled: false, pointerType: "mouse" });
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
