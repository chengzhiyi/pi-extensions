import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCompanionConfig } from "../src/contract/types.ts";
import { EmotionDirector } from "../src/frame/emotion-director.ts";
import { AdaptiveEnergyVad, CompanionVoiceController, classifyVoiceErrorCaption } from "../src/frame/voice-controller.ts";

test("AdaptiveEnergyVad detects normal desktop speech around 0.012 RMS and adapts to ambient floor", () => {
  const vad = new AdaptiveEnergyVad();
  for (let i = 0; i < 10; i++) {
    assert.equal(vad.evaluate(0.002, false).isSpeech, false);
  }
  assert.equal(vad.evaluate(0.012, false).isSpeech, true, "normal desktop voice at 0.012 RMS should trigger speech");
  assert.equal(vad.evaluate(0.008, true).isSpeech, true, "hysteresis should hold quieter syllable tail");
  assert.equal(vad.evaluate(0.002, true).isSpeech, false);
});

test("CompanionVoiceController sends activityStart after handshake, enables transcriptions, and updates live captions", async () => {
  const sent = [];
  let wsInstance = null;
  const origWs = globalThis.WebSocket;
  class FakeWebSocket {
    static OPEN = 1;
    readyState = 1;
    onopen = null;
    onmessage = null;
    onerror = null;
    onclose = null;
    constructor(url) {
      this.url = url;
      wsInstance = this;
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      const msg = JSON.parse(data);
      sent.push(msg);
      if (msg.setup) {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) }));
      }
    }
    close() {
      this.readyState = 3;
      this.onclose?.({ code: 1000, reason: "" });
    }
  }
  globalThis.WebSocket = FakeWebSocket;

  try {
    const emotions = new EmotionDirector();
    let resolveMint;
    const mintPending = new Promise((r) => { resolveMint = r; });
    const host = {
      async invokeAction(action) {
        if (action === "voice_capabilities") {
          return { recommendedTrack: "realtime", providers: [{ provider: "google", authState: "ready", realtime: true, tts: false, stt: true }] };
        }
        if (action === "voice_mint_realtime") {
          return mintPending;
        }
        throw new Error(`Unexpected action ${action}`);
      },
      async sendMessage() {},
    };
    const voice = new CompanionVoiceController(
      host,
      emotions,
      normalizeCompanionConfig({ voiceTrack: "auto" }),
      () => {},
      () => {},
    );
    // Stub ensureAudioGraph so Node test exercises pure state machine without WebAudio hardware
    voice.ensureAudioGraph = async () => {};

    const startPromise = voice.startCall();
    await new Promise((r) => setTimeout(r, 10));

    // Simulate mic noise arriving WHILE realtime handshake is still pending (must not pollute VAD!)
    const frame = new Int16Array(320).fill(500);
    for (let i = 0; i < 6; i++) voice.onCaptureFrame(frame, 0.03);

    resolveMint({
      provider: "google",
      transport: "websocket",
      url: "wss://generativelanguage.googleapis.com/ws/test",
      token: "auth_tokens/demo",
      authQueryParam: "access_token",
      model: "models/gemini-3.1-flash-live-preview",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await startPromise;

    const setupMsg = sent.find((m) => m.setup)?.setup;
    assert.ok(setupMsg, "setup message must be sent");
    assert.deepEqual(setupMsg.inputAudioTranscription, {});
    assert.deepEqual(setupMsg.outputAudioTranscription, {});
    assert.equal(emotions.snapshot().caption, "已接通，请说话…");

    // Normal desktop speech at 0.014 RMS must trigger activityStart + caption update
    voice.onCaptureFrame(frame, 0.014);
    assert.ok(sent.some((m) => m.realtimeInput?.activityStart), "activityStart must be sent even if audio arrived during handshake");
    assert.equal(emotions.snapshot().caption, "正在听你说…");

    // Trailing silence must trigger activityEnd + thinking caption
    const silent = new Int16Array(320);
    for (let i = 0; i < 16; i++) voice.onCaptureFrame(silent, 0.001);
    assert.ok(sent.some((m) => m.realtimeInput?.activityEnd), "activityEnd must be sent after trailing silence");
    assert.equal(emotions.snapshot().caption, "思考中…");

    // Server outputTranscription + audio chunk must update caption & speaking emotion
    await wsInstance.onmessage({ data: JSON.stringify({ serverContent: { outputTranscription: { text: "你好，我在！" } } }) });
    await wsInstance.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.from(frame.buffer).toString("base64") } }] } } }) });
    assert.equal(emotions.snapshot().emotion, "speaking");
    assert.equal(emotions.snapshot().caption, "你好，我在！");

    voice.stopCall();
    emotions.dispose();
  } finally {
    globalThis.WebSocket = origWs;
  }
});

test("classifyVoiceErrorCaption distinguishes billing/spend-cap exhaustion from generic STT failure", () => {
  assert.match(classifyVoiceErrorCaption("google-vertex billing credits are depleted"), /额度已达上限/);
  assert.equal(classifyVoiceErrorCaption("network timeout"), "语音识别不可用，请检查账号或改用文字输入");
});
