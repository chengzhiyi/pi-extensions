import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCompanionConfig, OVERLAY_SIZE_DIMENSIONS } from "../src/contract/types.ts";
import { EmotionDirector } from "../src/frame/emotion-director.ts";
import { AdaptiveEnergyVad, CompanionVoiceController, classifyVoiceErrorCaption, stripMarkdownForSpeech } from "../src/frame/voice-controller.ts";

test("AdaptiveEnergyVad detects normal desktop speech around 0.012 RMS and adapts to ambient floor", () => {
  const vad = new AdaptiveEnergyVad();
  for (let i = 0; i < 10; i++) {
    assert.equal(vad.evaluate(0.002, false).isSpeech, false);
  }
  assert.equal(vad.evaluate(0.012, false).isSpeech, true, "normal desktop voice at 0.012 RMS should trigger speech");
  assert.equal(vad.evaluate(0.008, true).isSpeech, true, "hysteresis should hold quieter syllable tail");
  assert.equal(vad.evaluate(0.002, true).isSpeech, false);
});

test("CompanionVoiceController uses native server-side VAD, streams continuous PCM without dropping barge-in frames, and relays agent completion", async () => {
  const sent = [];
  let wsInstance = null;
  const dispatched = [];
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
      async sendMessage(text) {
        dispatched.push(text);
      },
    };
    const voice = new CompanionVoiceController(
      host,
      emotions,
      normalizeCompanionConfig({ voiceTrack: "auto" }),
      () => {},
      () => {},
    );
    voice.ensureAudioGraph = async () => {};

    const startPromise = voice.startCall();
    await new Promise((r) => setTimeout(r, 10));

    // Simulate mic frames arriving while handshake is pending (must not be sent before setupComplete)
    const frame = new Int16Array(320).fill(500);
    for (let i = 0; i < 6; i++) voice.onCaptureFrame(frame, 0.03);
    assert.equal(sent.length, 0);

    resolveMint({
      provider: "google",
      transport: "websocket",
      url: "ws://127.0.0.1:4567/api/hosted-voice/realtime",
      token: "rt_demo_ticket",
      authQueryParam: "ticket",
      model: "models/gemini-3.1-flash-live-preview",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await startPromise;

    const setupMsg = sent.find((m) => m.setup)?.setup;
    assert.ok(setupMsg, "setup message must be sent");
    assert.deepEqual(setupMsg.inputAudioTranscription, {});
    assert.deepEqual(setupMsg.outputAudioTranscription, {});
    assert.equal(setupMsg.realtimeInputConfig?.automaticActivityDetection?.disabled, false, "native server-side VAD must be enabled");
    assert.equal(setupMsg.realtimeInputConfig?.activityHandling, "START_OF_ACTIVITY_INTERRUPTS");
    assert.match(emotions.snapshot().caption, /已接通/);

    // Brief single-frame ambient bump still streams PCM to server without flickering UI caption
    voice.onCaptureFrame(frame, 0.013);
    assert.match(emotions.snapshot().caption, /已接通/, "single low-energy bump must not flicker caption");

    // Sustained clear speech updates caption cleanly & streams continuous PCM without client activityStart/activityEnd
    for (let i = 0; i < 3; i++) voice.onCaptureFrame(frame, 0.024);
    assert.equal(emotions.snapshot().caption, "听你说…");
    const silent = new Int16Array(320);
    for (let i = 0; i < 16; i++) voice.onCaptureFrame(silent, 0.001);
    assert.equal(sent.some((m) => m.realtimeInput?.activityStart || m.realtimeInput?.activityEnd), false, "must not send brittle client activityStart/activityEnd");
    assert.ok(sent.filter((m) => m.realtimeInput?.audio?.data).length >= 20, "must stream continuous PCM frames");

    // Server outputTranscription + audio chunk updates caption & speaking state
    await wsInstance.onmessage({ data: JSON.stringify({ serverContent: { outputTranscription: { text: "你好，我在！" } } }) });
    await wsInstance.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.from(frame.buffer).toString("base64") } }] } } }) });
    assert.equal(emotions.snapshot().emotion, "speaking");
    assert.equal(emotions.snapshot().caption, "你好，我在！");

    // User barges in while speaking: audio frames MUST still stream to server (never dropped!) and local playback flushes
    const audioCountBeforeBargeIn = sent.filter((m) => m.realtimeInput?.audio?.data).length;
    for (let i = 0; i < 4; i++) voice.onCaptureFrame(frame, 0.04);
    assert.equal(voice.isSpeaking, false, "strong user speech should trigger instant local barge-in");
    assert.equal(sent.filter((m) => m.realtimeInput?.audio?.data).length, audioCountBeforeBargeIn + 4, "barge-in audio frames must still stream to realtime WS");

    // Dual-brain handoff: quick query appends concise-answer guidance, preserves progress caption over ambient noise,
    // strips markdown, and relays completion via realtimeInput.text (compatible with active realtimeInput.audio stream)
    await wsInstance.onmessage({
      data: JSON.stringify({
        toolCall: { functionCalls: [{ id: "fc-1", name: "dispatch_to_agent", args: { instruction: "查看当前磁盘剩余空间", mode: "quick" } }] },
      }),
    });
    assert.equal(dispatched.length, 1);
    assert.match(dispatched[0], /查看当前磁盘剩余空间/);
    assert.match(dispatched[0], /语音速答/);

    emotions.onSessionActivity({ seq: 1, ts: Date.now(), sessionId: "s1", type: "tool_start", toolName: "bash" });
    voice.onSessionActivity({ seq: 1, ts: Date.now(), sessionId: "s1", type: "tool_start", toolName: "bash" });
    // Ambient noise during background tool execution must NOT stomp progress caption back to "听你说…"
    for (let i = 0; i < 4; i++) voice.onCaptureFrame(frame, 0.015);
    assert.match(emotions.snapshot().caption, /bash/);

    voice.onSessionActivity({ seq: 2, ts: Date.now(), sessionId: "s1", type: "assistant_delta", textPreview: "### 📊 磁盘概览\n* **剩余**：**58.9 GB**" });
    voice.onSessionActivity({ seq: 3, ts: Date.now(), sessionId: "s1", type: "idle" });
    const completionPush = sent.find((m) => typeof m.realtimeInput?.text === "string" && m.realtimeInput.text.includes("58.9 GB"));
    assert.ok(completionPush, "completed background dispatch must be relayed via realtimeInput.text");
    assert.doesNotMatch(completionPush.realtimeInput.text, /###|\*\*/);

    // Task mode dispatches full instruction verbatim without quick-answer suffix
    await wsInstance.onmessage({
      data: JSON.stringify({
        toolCall: { functionCalls: [{ id: "fc-2", name: "dispatch_to_agent", args: { instruction: "重构整个导出模块并补单测", mode: "task" } }] },
      }),
    });
    assert.equal(dispatched[1], "重构整个导出模块并补单测");

    // In-call mute pauses outbound PCM frames and notifies mic level = 0
    const audioBeforeMute = sent.filter((m) => m.realtimeInput?.audio?.data).length;
    voice.setMuted(true);
    assert.equal(voice.isMuted, true);
    assert.equal(emotions.snapshot().caption, "已静音");
    voice.onCaptureFrame(frame, 0.05);
    assert.equal(sent.filter((m) => m.realtimeInput?.audio?.data).length, audioBeforeMute, "muted call must not transmit PCM frames");
    voice.setMuted(false);
    assert.equal(voice.isMuted, false);
    voice.onCaptureFrame(frame, 0.05);
    assert.equal(sent.filter((m) => m.realtimeInput?.audio?.data).length, audioBeforeMute + 1, "unmuted call resumes PCM frames");

    // generationComplete also cleanly resets realtime input transcript
    await wsInstance.onmessage({ data: JSON.stringify({ serverContent: { inputTranscription: { text: "测试" } } }) });
    await wsInstance.onmessage({ data: JSON.stringify({ serverContent: { generationComplete: true } }) });

    voice.stopCall();
    emotions.dispose();
  } finally {
    globalThis.WebSocket = origWs;
  }
});

test("stripMarkdownForSpeech cleans headings/bold/bullets and mini overlay fits single-line cues", () => {
  assert.equal(
    stripMarkdownForSpeech("### 📊 磁盘空间概览\n* **总容量**：`494.4 GB`\n- **剩余**：58.9 GB"),
    "磁盘空间概览 总容量：494.4 GB 剩余：58.9 GB",
  );
  assert.ok(OVERLAY_SIZE_DIMENSIONS.mini.width >= 152, "mini width must prevent orphan Chinese character wrapping and dock overflow");
});

test("CompanionVoiceController fails over to backup realtime provider when first realtime WS fails", async () => {
  const attemptedProviders = [];
  const origWs = globalThis.WebSocket;
  class FlakyWebSocket {
    static OPEN = 1;
    readyState = 1;
    onopen = null;
    onmessage = null;
    onerror = null;
    onclose = null;
    constructor(url) {
      this.url = url;
      if (url.includes("first_fail")) {
        queueMicrotask(() => {
          this.onerror?.();
          this.onclose?.({ code: 1006, reason: "proxy reset" });
        });
      } else {
        queueMicrotask(() => this.onopen?.());
      }
    }
    send(data) {
      const msg = JSON.parse(data);
      if (msg.setup) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) }));
    }
    close() { this.readyState = 3; }
  }
  globalThis.WebSocket = FlakyWebSocket;

  try {
    const emotions = new EmotionDirector();
    let lastTelemetry = null;
    const host = {
      async invokeAction(action, input) {
        if (action === "voice_capabilities") {
          return {
            recommendedTrack: "realtime",
            providers: [
              { provider: "google", authState: "ready", realtime: true, tts: false, stt: true },
              { provider: "google-vertex", authState: "ready", realtime: true, tts: false, stt: true },
            ],
          };
        }
        if (action === "voice_mint_realtime") {
          attemptedProviders.push(input.provider ?? "auto");
          if (attemptedProviders.length === 1) {
            return {
              provider: "google",
              transport: "websocket",
              url: "ws://127.0.0.1:4567/api/hosted-voice/realtime",
              token: "first_fail",
              authQueryParam: "ticket",
              model: "models/gemini-3.1-flash-live-preview",
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            };
          }
          return {
            provider: "google-vertex",
            transport: "websocket",
            url: "ws://127.0.0.1:4567/api/hosted-voice/realtime",
            token: "second_ok",
            authQueryParam: "ticket",
            model: "publishers/google/models/gemini-live-2.5-flash-native-audio",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          };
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
      (t) => { lastTelemetry = t; },
    );
    voice.ensureAudioGraph = async () => {};
    await voice.startCall();
    assert.deepEqual(attemptedProviders, ["google", "google-vertex"]);
    assert.equal(lastTelemetry?.activeTrack, "realtime");
    voice.stopCall();
    emotions.dispose();
  } finally {
    globalThis.WebSocket = origWs;
  }
});

test("CompanionVoiceController Track B waits 800ms before end-of-utterance and prefetches TTS clauses concurrently in order", async () => {
  const emotions = new EmotionDirector();
  let transcribeCalls = 0;
  let inFlightTts = 0;
  let maxConcurrentTts = 0;
  const playedClauses = [];
  const pendingResolvers = [];

  const host = {
    async invokeAction(action, input) {
      if (action === "voice_capabilities") {
        return { recommendedTrack: "streaming", providers: [{ provider: "google-cloud-tts", authState: "ready", realtime: false, tts: true, stt: false }] };
      }
      if (action === "voice_transcribe") {
        transcribeCalls++;
        return { provider: "google", text: "测试不断句", elapsedMs: 120 };
      }
      if (action === "voice_synthesize") {
        inFlightTts++;
        maxConcurrentTts = Math.max(maxConcurrentTts, inFlightTts);
        return await new Promise((resolve) => {
          pendingResolvers.push(() => {
            inFlightTts--;
            resolve({
              provider: "google-cloud-tts",
              mimeType: "audio/pcm;rate=24000",
              sampleRateHz: 24000,
              audioBase64: Buffer.from(new Int16Array([100, 200]).buffer).toString("base64"),
              elapsedMs: 50,
            });
          });
        });
      }
      throw new Error(`Unexpected action ${action}`);
    },
    async sendMessage() {},
  };

  const voice = new CompanionVoiceController(
    host,
    emotions,
    normalizeCompanionConfig({ voiceTrack: "streaming" }),
    () => {},
    () => {},
  );
  voice.ensureAudioGraph = async () => {};
  voice.playbackNode = {
    port: {
      postMessage(msg) {
        if (msg.type === "push") playedClauses.push(emotions.snapshot().caption);
      },
    },
  };

  await voice.startCall();

  // Speak 10 frames (200ms), then pause 20 frames (400ms) -> MUST NOT trigger premature cutoff!
  const speechFrame = new Int16Array(320).fill(600);
  const silentFrame = new Int16Array(320);
  for (let i = 0; i < 10; i++) voice.onCaptureFrame(speechFrame, 0.02);
  for (let i = 0; i < 20; i++) voice.onCaptureFrame(silentFrame, 0.001);
  assert.equal(transcribeCalls, 0, "400ms breath pause must not cut off utterance");

  // Continue trailing silence past 800ms (another 22 frames -> total 42 frames = 840ms) -> triggers transcribe
  for (let i = 0; i < 22; i++) voice.onCaptureFrame(silentFrame, 0.001);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(transcribeCalls, 1, "840ms silence should finalize utterance");

  // Enqueue two clauses: both synthesize requests should start concurrently, while playback stays ordered
  voice.enqueueSpeak("第一句，");
  voice.enqueueSpeak("第二句。");
  assert.equal(pendingResolvers.length, 2, "both TTS synthesis requests should prefetch concurrently");
  assert.equal(maxConcurrentTts, 2);

  // Resolve second clause BEFORE first clause — playback MUST still wait for first clause first!
  pendingResolvers[1]();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(playedClauses, [], "second clause must wait for first clause playback order");
  pendingResolvers[0]();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(playedClauses, ["第一句，", "第二句。"]);

  voice.stopCall();
  emotions.dispose();
});

test("classifyVoiceErrorCaption distinguishes billing/spend-cap exhaustion from generic STT failure", () => {
  assert.match(classifyVoiceErrorCaption("google-vertex billing credits are depleted"), /额度已达上限/);
  assert.equal(classifyVoiceErrorCaption("network timeout"), "语音识别不可用，请检查账号或改用文字输入");
});
