import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ACTION_REQUEST, defineWebPlugin, installHostedFrameErrorReporting, invokeWebAction, isHostedFrameErrorReport, isPiWebManifest, registerWebActions, serializeHostedFrameError } from "../dist/index.js";

function bus() {
  const listeners = new Map();
  return {
    on(channel, handler) {
      const set = listeners.get(channel) ?? new Set();
      set.add(handler); listeners.set(channel, set);
      return () => set.delete(handler);
    },
    emit(channel, data) { for (const handler of listeners.get(channel) ?? []) handler(data); },
  };
}

test("manifest accepts only versioned dist assets", () => {
  assert.equal(isPiWebManifest({ apiVersion: 1, client: "./dist/client.js", style: "./dist/client.css" }), true);
  assert.equal(isPiWebManifest({ apiVersion: 2, client: "./dist/client.js" }), false);
  assert.equal(isPiWebManifest({ apiVersion: 1, client: "../secret.js" }), false);
  assert.equal(isPiWebManifest({ apiVersion: 1, client: "./dist/../secret.js" }), false);
});

test("action request resolves, rejects, and times out", async () => {
  const events = bus();
  registerWebActions({ events }, "example", { echo: (input) => input, fail: () => { throw new Error("bad"); } });
  const request = (action, requestId) => ({ requestId, pluginId: "example", action, sessionId: "s1" });
  assert.deepEqual(await invokeWebAction(events, { ...request("echo", "1"), input: { ok: true } }), { ok: true });
  await assert.rejects(invokeWebAction(events, request("fail", "2")), /bad/);
  await assert.rejects(invokeWebAction(bus(), request("missing", "3"), 5), /timed out/);
  events.emit(ACTION_REQUEST, request("echo", "unobserved"));
});

test("definition retains declarative contributions", () => {
  const definition = { id: "example", apiVersion: 1, activate() {}, commands: [{ id: "x", title: "X", action: "echo" }] };
  assert.equal(defineWebPlugin(definition), definition);
});

test("unregistering actions suppresses late responses without cancelling the handler", async () => {
  const events = bus();
  let finish;
  let completed = false;
  let responses = 0;
  events.on("pi-webapp:action-response:v1", () => responses++);
  const off = registerWebActions({ events }, "example", { delayed: async () => {
    await new Promise(resolve => { finish = resolve; }); completed = true; return "done";
  } });
  const controller = new AbortController();
  const action = invokeWebAction(events, { requestId: "pending", pluginId: "example", action: "delayed", sessionId: "s" }, 100, controller.signal);
  const rejected = assert.rejects(action, /runtime unloaded/);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(); off(); off(); finish();
  await rejected; await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, true); assert.equal(responses, 0);
});

test("interaction waits for a human, rejects a stale session and settles once", async () => {
  const { WebInteractionHost, requestWebInteraction } = await import("../dist/index.js");
  const events = bus();
  let sessionId = "s1";
  let changes = 0;
  const host = new WebInteractionHost(events, (request) => request.sessionId === sessionId && request.pluginId === "example", () => changes++);
  const request = { requestId: "review-1", sessionId, pluginId: "example", kind: "review", data: { title: "Plan" } };
  let settled = false;
  const result = requestWebInteraction(events, request, undefined, 5).then((value) => { settled = true; return value; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false); // The ack deadline must not time out a human.
  assert.deepEqual(host.pending("s1"), [request]);
  assert.throws(() => host.resolve("s2", "example", request.requestId, {}), /expired/);
  assert.throws(() => host.resolve("s1", "other", request.requestId, {}), /expired/);
  host.resolve("s1", "example", request.requestId, { decision: "approve" });
  assert.deepEqual(await result, { decision: "approve" });
  assert.deepEqual(host.pending("s1"), []);
  assert.throws(() => host.resolve("s1", "example", request.requestId, {}), /expired/);
  const second = requestWebInteraction(events, { ...request, requestId: "review-2" });
  sessionId = "s2";
  assert.throws(() => host.resolve("s1", "example", "review-2", {}), /expired/);
  host.cancelAll();
  await assert.rejects(second, /Session changed/);
  host.dispose();
  assert.ok(changes >= 4);
});

test("aborting or unloading an interaction cleans pending requests", async () => {
  const { WebInteractionHost, requestWebInteraction, WebInteractionUnavailable } = await import("../dist/index.js");
  const events = bus();
  const request = { requestId: "review", sessionId: "s1", pluginId: "example", kind: "review", data: {} };
  await assert.rejects(requestWebInteraction(events, request, undefined, 5), WebInteractionUnavailable);
  const host = new WebInteractionHost(events, () => true, () => {});
  const abort = new AbortController();
  const first = requestWebInteraction(events, request, abort.signal);
  abort.abort();
  await assert.rejects(first, /cancelled/);
  assert.deepEqual(host.pending("s1"), []);
  const second = requestWebInteraction(events, request);
  host.dispose();
  await assert.rejects(second, /unloaded/);
  const alreadyAborted = new AbortController(); alreadyAborted.abort();
  await assert.rejects(requestWebInteraction(events, request, alreadyAborted.signal), /cancelled/);
});


test("command presentation validates localized tokens and keeps legacy declarations valid", async () => {
  const { isWebCommandContribution } = await import("../dist/index.js");
  const old = { id: "plan", title: "Plan mode", action: "plan.command" };
  assert.equal(isWebCommandContribution(old), true);
  const input = { token: { zh: "计划", en: "plan" }, hint: { zh: "描述你的任务以生成计划", en: "Describe your task to generate a plan" }, attachments: true };
  const presentation = { label: { zh: "计划", en: "Plan" }, section: "add", icon: () => null };
  assert.equal(isWebCommandContribution({ ...old, input, presentation }), true);
  assert.equal(isWebCommandContribution({ ...old, input: { ...input, token: "plan off" } }), false);
  assert.equal(isWebCommandContribution({ ...old, input: { ...input, token: "/plan" } }), false);
  assert.equal(isWebCommandContribution({ ...old, input: { hint: { zh: "计划" } } }), false);
  assert.equal(isWebCommandContribution({ ...old, presentation: { ...presentation, section: "unknown" } }), false);
});

test("hosted manifest: optional browser permissions and runtime are validated, absent stays valid", async () => {
  const { isHostedPluginManifest, HOSTED_CAPABILITIES, isHostedToolResult } = await import("../dist/index.js");
  const base = { apiVersion: 2, hostRange: ">=0.1.0", runtimeProtocol: 1, backend: { entry: "./dist/runtime.js" },
    frontend: { document: "./dist/frame.html", controller: "./dist/frame.html" }, resourcesManifest: "./dist/resources.json",
    dataSchemaVersion: 1, supportedDataSchemas: [1], capabilities: ["panels", "jobs", "browser.frames"] };
  assert.equal(isHostedPluginManifest(base), true);
  assert.equal(isHostedPluginManifest({ ...base, browser: { frames: ["studio"] }, runtime: { invokeTimeoutMs: 60000 } }), true);
  assert.equal(isHostedPluginManifest({ ...base, browser: { wasm: true } }), true);
  for (const browser of [{ frames: ["http://127.0.0.1:4747"] }, { frames: "studio" }, { frames: ["a", "a"] }, { wasm: "yes" }, []])
    assert.equal(isHostedPluginManifest({ ...base, browser }), false, JSON.stringify(browser));
  assert.equal(isHostedPluginManifest({ ...base, runtime: { invokeTimeoutMs: -1 } }), false);
  assert.equal(
    isHostedPluginManifest({
      ...base,
      prerequisites: {
        binaries: [
          { name: "ffmpeg", reason: "Render video", help: { darwin: "brew install ffmpeg", linux: "sudo apt install ffmpeg", win32: "winget install ffmpeg" } },
          { name: "blender", optional: true, help: "Install Blender 4.2+" },
        ],
      },
    }),
    true,
  );
  for (const prerequisites of [
    { binaries: [{ name: "../ffmpeg" }] },
    { binaries: [{ name: "ffmpeg" }, { name: "ffmpeg" }] },
    { binaries: [{ name: "ffmpeg", help: { freebsd: "pkg install ffmpeg" } }] },
    { binaries: [{ name: "ffmpeg", optional: "yes" }] },
    "ffmpeg",
  ]) {
    assert.equal(isHostedPluginManifest({ ...base, prerequisites }), false, JSON.stringify(prerequisites));
  }
  assert.equal(HOSTED_CAPABILITIES.frames, "browser.frames");
  assert.equal(HOSTED_CAPABILITIES.jobs, "jobs");
  assert.equal(isHostedToolResult({ $hosted: "tool-result", content: [{ type: "text", text: "ok" }, { type: "image", data: "AA==", mimeType: "image/png" }] }), true);
  assert.equal(isHostedToolResult({ $hosted: "tool-result", content: [{ type: "image", data: "AA==", mimeType: "image/gif" }] }), false);
});

test("hosted manifest supports self-declared display, contribution, downloads, recovery and declarative frontend", async () => {
  const { isHostedPluginManifest, isDeclarativeFrontend, isHostedDeclarativeView, HOSTED_CAPABILITIES } = await import("../dist/index.js");
  const declarative = {
    apiVersion: 2,
    hostRange: ">=0.1.0",
    runtimeProtocol: 1,
    backend: { entry: "./dist/runtime.js" },
    frontend: { mode: "declarative" },
    resourcesManifest: "./dist/resources.json",
    dataSchemaVersion: 1,
    supportedDataSchemas: [1],
    capabilities: [HOSTED_CAPABILITIES.panels, HOSTED_CAPABILITIES.declarativeUi],
    display: {
      name: "Sample",
      description: { zh: "示例插件", en: "Sample plugin" },
      icon: "./dist/icon.svg",
      iconMode: "mask",
      artwork: "./dist/artwork.svg",
    },
    contribution: {
      entry: { label: "Sample", description: { zh: "示例", en: "Sample" }, kind: "workspace", category: "workspace", requiresWorkspace: false },
      panels: ["workspace"],
      artifactTools: [],
      toolViews: ["sample_view"],
      panelAlias: { prefix: "sample:", kind: "workspace", title: "Sample" },
    },
    downloads: { extensions: ["json", "png"], maxBytes: 4 * 1024 * 1024 },
    recovery: { draftPrefix: "pi-sample:", draftExtension: ".json" },
  };
  assert.equal(isHostedPluginManifest(declarative), true);
  assert.equal(isDeclarativeFrontend(declarative.frontend), true);
  assert.equal(isHostedPluginManifest({ ...declarative, display: { ...declarative.display, icon: "./dist/icon.js" } }), false);
  assert.equal(isHostedPluginManifest({ ...declarative, frontend: { mode: "declarative", document: "./dist/frame.html" } }), false);
  assert.equal(isHostedPluginManifest({ ...declarative, downloads: { extensions: ["exe", "PNG"] } }), false);

  const view = {
    $hosted: "declarative-view",
    version: 1,
    title: "Status",
    badge: { text: "Ready", tone: "success" },
    headerActions: [{ kind: "invoke", label: "Refresh", action: "ui.render" }],
    body: [
      { type: "card", title: "Overview", children: [
        { type: "kv", items: [{ label: "State", value: "OK", tone: "success" }] },
        { type: "table", columns: [{ key: "name", label: "Name" }], rows: [{ name: "alpha" }] },
        { type: "form", fields: [{ name: "title", label: "Title", type: "text", required: true }], submitLabel: "Create", action: "create" },
      ] },
      { type: "image", src: "./dist/icon.svg", alt: "icon" },
    ],
  };
  assert.equal(isHostedDeclarativeView(view), true);
  assert.equal(isHostedDeclarativeView({ ...view, body: [{ type: "image", src: "https://evil.example/a.png" }] }), false);
  assert.equal(isHostedDeclarativeView({ ...view, body: [{ type: "unknown" }] }), false);
});

test("hosted manifest: browser.media validation and manifest roundtrip", async () => {
  const { isHostedPluginManifest, HOSTED_CAPABILITIES } = await import("../dist/index.js");
  const base = {
    apiVersion: 2,
    hostRange: ">=0.1.0",
    runtimeProtocol: 1,
    backend: { entry: "./dist/runtime.js" },
    frontend: { mode: "iframe", document: "./dist/frame.html", controller: "./dist/frame.html" },
    resourcesManifest: "./dist/resources.json",
    dataSchemaVersion: 1,
    supportedDataSchemas: [1],
    capabilities: [HOSTED_CAPABILITIES.panels, HOSTED_CAPABILITIES.workspace, HOSTED_CAPABILITIES.media],
  };

  assert.equal(HOSTED_CAPABILITIES.media, "browser.media");
  assert.equal(isHostedPluginManifest(base), true);
  assert.equal(isHostedPluginManifest({ ...base, browser: {} }), true);
  assert.equal(isHostedPluginManifest({ ...base, browser: { media: true } }), true);
  assert.equal(isHostedPluginManifest({ ...base, browser: { media: false } }), true);
  assert.equal(
    isHostedPluginManifest({
      ...base,
      browser: { wasm: true, media: true, frames: ["studio"], allow: ["fullscreen", "clipboard-write"] },
    }),
    true,
  );

  for (const media of ["true", "false", "yes", 1, 0, null, {}, []]) {
    assert.equal(
      isHostedPluginManifest({ ...base, browser: { media } }),
      false,
      `expected browser.media=${JSON.stringify(media)} to be rejected`,
    );
  }

  const fullManifest = {
    ...base,
    display: {
      name: "Media Workbench",
      description: { zh: "媒体工作台", en: "Media workbench" },
      icon: "./dist/icon.svg",
      iconMode: "image",
      artwork: "./dist/artwork.svg",
    },
    contribution: {
      entry: {
        label: "Media",
        description: { zh: "打开媒体工作台", en: "Open media workbench" },
        kind: "workspace",
        category: "design",
        requiresWorkspace: true,
        multiple: false,
      },
      panels: ["workspace", "editor"],
      artifactTools: ["media_create"],
      toolViews: ["media_preview"],
      panelAlias: { prefix: "media:", kind: "editor", title: "Media" },
    },
    browser: {
      wasm: false,
      media: true,
      frames: ["preview"],
      allow: ["fullscreen"],
    },
    workspace: {
      files: [{ extension: ".json", binary: false, maxBytes: 1024 * 1024, createDirectory: "media" }],
    },
    downloads: { extensions: ["mp4", "png"], maxBytes: 16 * 1024 * 1024 },
    recovery: { draftPrefix: "pi-media:", draftExtension: ".json" },
    runtime: { invokeTimeoutMs: 30000 },
  };
  const roundtripped = JSON.parse(JSON.stringify(fullManifest));
  assert.deepEqual(roundtripped, fullManifest);
  assert.equal(isHostedPluginManifest(roundtripped), true);
});

test("protocol TypeScript contracts: safeAreaInsets, palette, workspace.list, scoped state, and expanded HostedUiRequest", async () => {
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const tscBin = join(pkgRoot, "node_modules", ".bin", "tsc");
  const distEntry = join(pkgRoot, "dist", "index.js");
  const scratchDir = await mkdtemp(join(tmpdir(), "pi-web-protocol-types-"));
  try {
    const typeTestSource = `
import type {
  HostedBroker,
  HostedBrowserPermissions,
  HostedPalette,
  HostedSafeAreaInsets,
  HostedStateCompareAndSwapInput,
  HostedStateReadInput,
  HostedStateRecord,
  HostedStateScope,
  HostedUiRequest,
  HostedViewMount,
  HostedWorkspaceListEntry,
  HostedWorkspaceListInput,
  HostedWorkspaceListResult,
} from ${JSON.stringify(distEntry)};

// 1. HostedViewMount backward compatibility + safeAreaInsets + palette
const legacyMount: HostedViewMount = {
  kind: "workspace",
  sessionId: "s-1",
  locale: "en",
  theme: "light",
};
const insets: HostedSafeAreaInsets = { top: 44, right: 16, bottom: 84, left: 0 };
const palette: HostedPalette = {
  background: "#ffffff",
  surface: "#f8fafc",
  text: "#0f172a",
  muted: "#64748b",
  border: "#e2e8f0",
  hover: "#f1f5f9",
  accent: "#2563eb",
  accentText: "#ffffff",
  danger: "#dc2626",
};
const fullMount: HostedViewMount = {
  ...legacyMount,
  safeAreaInsets: insets,
  palette,
};
void fullMount;

const badInsets: HostedSafeAreaInsets = {
  top: 10,
  right: 10,
  bottom: 10,
  // @ts-expect-error left must be a number
  left: "0",
};
void badInsets;

// 2. HostedBrowserPermissions.media
const mediaPerm: HostedBrowserPermissions = { media: true, wasm: false };
const badMediaPerm: HostedBrowserPermissions = {
  // @ts-expect-error media must be boolean
  media: "yes",
};
void mediaPerm;
void badMediaPerm;

// 3. HostedBroker["workspace.list"] & scoped state.read / state.compareAndSwap
async function checkBroker(broker: HostedBroker) {
  const defaultList: HostedWorkspaceListResult = await broker.call("workspace.list");
  const emptyList: HostedWorkspaceListResult = await broker.call("workspace.list", {});
  const listInput: HostedWorkspaceListInput = { prefix: "scenes/", maxDepth: 3, maxEntries: 100 };
  const filteredList: HostedWorkspaceListResult = await broker.call("workspace.list", listInput);
  const first: HostedWorkspaceListEntry | undefined = filteredList.entries[0];
  const meta: [string, number, number, string, boolean] | null = first
    ? [first.path, first.size, first.mtimeMs, first.extension, filteredList.truncated]
    : null;
  void defaultList;
  void emptyList;
  void meta;

  // @ts-expect-error maxDepth must be a number
  await broker.call("workspace.list", { maxDepth: "3" });

  const scope: HostedStateScope = "workspace";
  const readInput: HostedStateReadInput = { key: "index", scope };
  const rec: HostedStateRecord | null = await broker.call("state.read", readInput);
  const sessionRec: HostedStateRecord | null = await broker.call("state.read", { key: "index", scope: "session" });
  const casInput: HostedStateCompareAndSwapInput = {
    key: "index",
    expectedRevision: rec?.revision ?? 0,
    schema: 1,
    value: { ok: true },
    scope: "workspace",
  };
  const next: HostedStateRecord = await broker.call("state.compareAndSwap", casInput);
  const nextWithoutSchema: HostedStateRecord = await broker.call("state.compareAndSwap", {
    key: "index",
    expectedRevision: next.revision,
    value: { ok: true },
    scope: "session",
  });
  // Legacy widened-scope spread remains accepted via fallback overload
  const widened = { scope: "workspace" };
  const legacyRead: unknown = await broker.call("state.read", { key: "index", ...widened });
  void sessionRec;
  void nextWithoutSchema;
  void legacyRead;

  const invalidReadInput: HostedStateReadInput = {
    key: "index",
    // @ts-expect-error scope must be "session" | "workspace"
    scope: "global",
  };
  void invalidReadInput;
}
void checkBroker;

// 4. Expanded HostedUiRequest union
const uiRequests: HostedUiRequest[] = [
  { method: "toolPresentation", input: { title: "Preview" } },
  { method: "resize", input: { height: 320 } },
  { method: "notify", input: { message: "Saved", level: "info" } },
  { method: "downloadFile", input: { blob: new Blob(["ok"]), name: "out.txt" } },
  { method: "toggleComposer" },
  { method: "pointerActivity" },
  { method: "pointerActivity", input: { kind: "down" } },
  { method: "pointerActivity", input: { kind: "drag" } },
  { method: "pointerActivity", input: { kind: "up" } },
  { method: "sendMessage", input: { text: "Render final cut" } },
  { method: "fillComposer", input: { text: "Adjust camera angle" } },
  { method: "reportContext", input: { detail: "Scene 1", reference: "scenes/demo.pi3d" } },
  { method: "reportContext", input: { detail: "Selection" } },
  { method: "reportContext", input: null },
  { method: "openPanel", input: { kind: "editor", contentId: "doc-1" } },
  { method: "openPanel", input: { kind: "editor", contentId: "doc-1", title: "Doc 1" } },
];
void uiRequests;

const badPointer: HostedUiRequest = {
  method: "pointerActivity",
  // @ts-expect-error kind must be "down" | "drag" | "up"
  input: { kind: "hover" },
};
const badPanel: HostedUiRequest = {
  method: "openPanel",
  // @ts-expect-error contentId is required
  input: { kind: "editor" },
};
void badPointer;
void badPanel;
`;
    const tsconfig = {
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        lib: ["ES2022", "DOM"],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ["type-check.ts"],
    };
    await writeFile(join(scratchDir, "type-check.ts"), typeTestSource, "utf8");
    await writeFile(join(scratchDir, "tsconfig.json"), JSON.stringify(tsconfig, null, 2), "utf8");
    execFileSync(tscBin, ["-p", join(scratchDir, "tsconfig.json")], {
      cwd: scratchDir,
      encoding: "utf8",
      stdio: "pipe",
    });
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
});

test("production-links: normalize, incremental computeChangeImpact, and lockedByHuman-safe snapshot rollback", async () => {
  const {
    PRODUCTION_MANIFEST_SCHEMA,
    normalizeProductionManifest,
    isProductionManifest,
    computeChangeImpact,
    createManifestSnapshot,
    rollbackManifestSnapshot,
    hashProductionText,
  } = await import("../dist/index.js");

  const raw = {
    projectId: "proj-01",
    title: "Demo Short Film",
    docs: [{ docId: "doc-script", path: "./docs/script.md", role: "script" }],
    characters: [
      { characterId: "char-a", name: "Narrator", docRef: "doc:doc-script", voiceProfileId: "voice-1" },
      { characterId: "char-b", name: "Guest", docRef: "doc:doc-script", voiceProfileId: "voice-2" },
    ],
    scenes: [
      { sceneId: "scene-1", title: "Opening", scene3dPath: "scenes/opening.pi3d", canvasNodeId: "grp-1", cameraIds: ["cam-wide", "cam-close"] },
      { sceneId: "scene-2", title: "Finale", scene3dPath: "scenes/finale.pi3d", canvasNodeId: "grp-2", cameraIds: ["cam-end"] },
    ],
    shots: [
      { shotId: "shot-01", sceneId: "scene-1", canvasNodeId: "node-s1", cameraId: "cam-wide", startSec: 0, endSec: 4, lineIds: ["L01"], lockedByHuman: false, revision: 1 },
      { shotId: "shot-02", sceneId: "scene-1", canvasNodeId: "node-s2", cameraId: "cam-close", startSec: 4, endSec: 8, lineIds: ["L02"], lockedByHuman: true, revision: 2 },
      { shotId: "shot-03", sceneId: "scene-2", canvasNodeId: "node-s3", cameraId: "cam-end", startSec: 8, endSec: 12, lineIds: ["L03"], lockedByHuman: false, revision: 1 },
    ],
    lines: [
      { lineId: "L01", characterId: "char-a", shotId: "shot-01", text: "Hello world.", audioId: "aud-1", lockedByHuman: false },
      { lineId: "L02", characterId: "char-a", shotId: "shot-02", text: "Locked line.", audioId: "aud-2", lockedByHuman: true },
      { lineId: "L03", characterId: "char-b", shotId: "shot-03", text: "Closing thought.", audioId: "aud-3", lockedByHuman: false },
    ],
    audio: [
      { audioId: "aud-1", lineId: "L01", path: "audio/L01.mp3", sha256: "aaa", durationSec: 3.6 },
      { audioId: "aud-2", lineId: "L02", path: "audio/L02.mp3", sha256: "bbb", durationSec: 3.9 },
      { audioId: "aud-3", lineId: "L03", path: "audio/L03.mp3", sha256: "ccc", durationSec: 4.0 },
    ],
  };

  const manifest = normalizeProductionManifest(raw);
  assert.equal(manifest.schema, PRODUCTION_MANIFEST_SCHEMA);
  assert.equal(isProductionManifest(manifest), true);
  assert.equal(manifest.docs[0].path, "docs/script.md");
  assert.equal(manifest.lines[0].textHash, hashProductionText("Hello world."));

  // Editing 1 line (L01) pinpoints ONLY shot-01, aud-1, and scene-1 (never touches shot-03/scene-2/aud-3)
  const lineImpact = computeChangeImpact(manifest, { changedLineIds: ["L01"] });
  assert.deepEqual(lineImpact.affectedLineIds, ["L01"]);
  assert.deepEqual(lineImpact.affectedAudioIds, ["aud-1"]);
  assert.deepEqual(lineImpact.affectedShotIds, ["shot-01"]);
  assert.deepEqual(lineImpact.affectedSceneIds, ["scene-1"]);
  assert.deepEqual(lineImpact.humanLockedSkipped, []);
  assert.ok(lineImpact.recommendedActions.some(a => a.action === "regenerate-tts"));
  assert.ok(lineImpact.recommendedActions.some(a => a.action === "rerender-scene"));

  // Editing char-a skips locked line L02 and affects only unlocked L01
  const charImpact = computeChangeImpact(manifest, { changedCharacterIds: ["char-a"] });
  assert.deepEqual(charImpact.affectedLineIds, ["L01"]);
  assert.deepEqual(charImpact.affectedAudioIds, ["aud-1"]);
  assert.deepEqual(charImpact.affectedShotIds, ["shot-01"]);
  assert.equal(charImpact.humanLockedSkipped.some(s => s.kind === "line" && s.id === "L02"), true);

  // Editing scene-1 skips locked shot-02 and affects only unlocked shot-01
  const sceneImpact = computeChangeImpact(manifest, { changedSceneIds: ["scene-1"] });
  assert.deepEqual(sceneImpact.affectedShotIds, ["shot-01"]);
  assert.deepEqual(sceneImpact.affectedLineIds, []);
  assert.equal(sceneImpact.humanLockedSkipped.some(s => s.kind === "shot" && s.id === "shot-02"), true);

  // Snapshot & rollback respects lockedByHuman protection
  const withSnap = createManifestSnapshot(manifest, "Before Gate 2", { snapshotId: "snap-gate-2", createdAt: 1000 });
  assert.equal(withSnap.snapshots.length, 1);

  const mutated = normalizeProductionManifest({
    ...withSnap,
    shots: withSnap.shots.map(s =>
      s.shotId === "shot-01"
        ? { ...s, cameraId: "cam-alt", revision: 9 }
        : s.shotId === "shot-02"
          ? { ...s, cameraId: "cam-human-locked", lockedByHuman: true, revision: 5 }
          : s,
    ),
    lines: withSnap.lines.map(l =>
      l.lineId === "L01"
        ? { ...l, text: "Changed draft" }
        : l.lineId === "L02"
          ? { ...l, text: "Human refined locked line", lockedByHuman: true }
          : l,
    ),
  });

  const rolledBack = rollbackManifestSnapshot(mutated, "snap-gate-2");
  // Unlocked shot-01 & L01 rolled back to snapshot values
  assert.equal(rolledBack.shots.find(s => s.shotId === "shot-01")?.cameraId, "cam-wide");
  assert.equal(rolledBack.lines.find(l => l.lineId === "L01")?.text, "Hello world.");
  // Human-locked shot-02 & L02 preserved untouched!
  assert.equal(rolledBack.shots.find(s => s.shotId === "shot-02")?.cameraId, "cam-human-locked");
  assert.equal(rolledBack.lines.find(l => l.lineId === "L02")?.text, "Human refined locked line");
});

test("hosted view contribution validates fileHandlers and file contentId helpers", async () => {
  const {
    HOSTED_FILE_CONTENT_PREFIX,
    hostedFileContentId,
    parseHostedFileContentId,
    isHostedFileHandler,
    isHostedViewContribution,
  } = await import("../dist/index.js");

  assert.equal(HOSTED_FILE_CONTENT_PREFIX, "file:");
  assert.equal(hostedFileContentId("episodes/ep01/02-storyboard.excalidraw"), "file:episodes/ep01/02-storyboard.excalidraw");
  assert.equal(parseHostedFileContentId("file:episodes/ep01/02-storyboard.excalidraw"), "episodes/ep01/02-storyboard.excalidraw");
  assert.equal(parseHostedFileContentId("file:../escape.excalidraw"), null);
  assert.equal(parseHostedFileContentId("file:/abs/path.excalidraw"), null);
  assert.equal(parseHostedFileContentId("diagram:abc"), null);
  assert.throws(() => hostedFileContentId("../escape.excalidraw"));

  assert.equal(isHostedFileHandler({ extensions: [".excalidraw"], mode: "default", panelKind: "editor" }, ["workspace", "editor"]), true);
  assert.equal(isHostedFileHandler({ extensions: [".excalidraw"], mode: "default", panelKind: "missing" }, ["workspace", "editor"]), false);
  assert.equal(isHostedFileHandler({ extensions: ["excalidraw"], mode: "default" }, ["editor"]), false);
  assert.equal(isHostedFileHandler({ extensions: [".EXCALIDRAW"], mode: "default" }, ["editor"]), false);

  const base = {
    entry: { label: "Excalidraw", description: { zh: "手绘", en: "Sketch" }, kind: "workspace", category: "design" },
    panels: ["workspace", "editor"],
    artifactTools: [],
    toolViews: [],
    panelAlias: { prefix: "diagram:", kind: "editor", title: "Excalidraw" },
  };
  assert.equal(isHostedViewContribution({
    ...base,
    fileHandlers: [
      { extensions: [".pisheet", ".xlsx"], mode: "default", panelKind: "editor" },
      { extensions: [".csv"], mode: "option", panelKind: "editor" },
    ],
  }), true);
  // Duplicate extension across handlers is rejected.
  assert.equal(isHostedViewContribution({
    ...base,
    fileHandlers: [
      { extensions: [".csv"], mode: "default", panelKind: "editor" },
      { extensions: [".csv"], mode: "option", panelKind: "editor" },
    ],
  }), false);
});

test("workflow-assets: capabilities, openResource, pi-assets/v1 manifest, and workflow.jobs validators", async () => {
  const {
    HOSTED_CAPABILITIES,
    WORKSPACE_ASSETS_SCHEMA,
    isHostedOpenResourceInput,
    isWorkspaceAssetManifest,
    isWorkflowJobDispatchInput,
    reportPosterBestEffort,
  } = await import("../dist/index.js");

  assert.equal(HOSTED_CAPABILITIES.workspaceAssets, "workspace.assets");
  assert.equal(HOSTED_CAPABILITIES.workflowJobs, "workflow.jobs");
  assert.equal(WORKSPACE_ASSETS_SCHEMA, "pi-assets/v1");

  assert.equal(isHostedOpenResourceInput({
    path: "episodes/ep01/02-storyboard.excalidraw",
    pluginHint: "@chengzhiyi/pi-excalidraw",
    openMode: "auto",
    ownerNode: "local",
    returnTo: { kind: "editor", contentId: "file:episodes/ep01/flow.canvas", title: "EP01 Flow", focusNodeId: "node-sb" },
  }), true);
  assert.equal(isHostedOpenResourceInput({ path: "../secret.md" }), false);
  assert.equal(isHostedOpenResourceInput({ path: "/abs/path.md" }), false);
  assert.equal(isHostedOpenResourceInput({ path: "a.md", openMode: "invalid" }), false);
  assert.equal(isHostedOpenResourceInput({ path: "a.md", returnTo: { kind: "editor", contentId: "", title: "x" } }), false);

  const sha = "a".repeat(64);
  const posterSha = "b".repeat(64);
  assert.equal(isWorkspaceAssetManifest({
    schema: "pi-assets/v1",
    workspaceId: "my-studio",
    updatedAt: 1766400000000,
    assets: [{
      assetId: "asset_protagonist_rig",
      path: "assets/characters/protagonist/rig.glb",
      title: "Protagonist Rig",
      category: "character",
      mime: "model/gltf-binary",
      bytes: 18423104,
      sha256: sha,
      proxyPoster: { path: `.pi/cache/posters/${sha}.webp`, sha256: posterSha, width: 640, height: 360, bytes: 42180 },
      origin: { kind: "local", ownerNode: "local", sourceUri: null },
      updatedAt: 1766400000000,
    }],
    snapshots: [{
      snapshotId: "snap_ep01_v1",
      createdAt: 1766400000000,
      note: "EP01 locked",
      entries: { asset_protagonist_rig: { path: "assets/characters/protagonist/rig.glb", sha256: sha } },
    }],
  }), true);
  assert.equal(isWorkspaceAssetManifest({ schema: "pi-assets/v2", workspaceId: "w", updatedAt: 1, assets: [], snapshots: [] }), false);
  assert.equal(isWorkspaceAssetManifest({
    schema: "pi-assets/v1", workspaceId: "w", updatedAt: 1,
    assets: [{ assetId: "a", path: "a.glb", title: "a", category: "other", mime: "application/octet-stream", bytes: 1, sha256: "not-hex", origin: { kind: "local", ownerNode: "local", sourceUri: null }, updatedAt: 1 }],
    snapshots: [],
  }), false);

  assert.equal(isWorkflowJobDispatchInput({
    pluginId: "@chengzhiyi/pi-video",
    action: "video_render_scene3d",
    params: { scenePath: "episodes/ep01/main.pi3d", fps: 30 },
    inputs: [{ path: "episodes/ep01/main.pi3d", sha256: sha }],
    targetNode: "local",
  }), true);
  assert.equal(isWorkflowJobDispatchInput({
    pluginId: "@chengzhiyi/pi-video",
    action: "bad action!",
    params: {},
    inputs: [],
  }), false);
  assert.equal(isWorkflowJobDispatchInput({
    pluginId: "@chengzhiyi/pi-video",
    action: "video_render_scene3d",
    params: {},
    inputs: [{ path: "../bad.pi3d", sha256: sha }],
  }), false);

  // reportPosterBestEffort succeeds on valid broker and degrades silently on unsupported host
  const calls = [];
  const ok = await reportPosterBestEffort(
    { call: async (m, i) => { calls.push([m, i]); return { ok: true }; } },
    { path: "episodes/ep01/02-storyboard.excalidraw", sha256: sha, mime: "image/webp", dataBase64: "UklGRg==", width: 640, height: 360 },
  );
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "assets.reportPoster");

  const failed = await reportPosterBestEffort(
    { call: async () => { throw new Error("method_denied"); } },
    { path: "episodes/ep01/02-storyboard.excalidraw", sha256: sha, mime: "image/webp", dataBase64: "UklGRg==", width: 640, height: 360 },
  );
  assert.equal(failed, false);
});

test("voice broker, session activity, and overlay capability validators enforce bounds and types", async () => {
  const {
    HOSTED_CAPABILITIES,
    isHostedPluginManifest,
    isHostedSessionActivityEvent,
    isHostedVoiceRealtimeInput,
    isHostedVoiceSynthesizeInput,
    isHostedVoiceTranscribeInput,
  } = await import("../dist/index.js");

  assert.equal(HOSTED_CAPABILITIES.overlay, "ui.overlay");
  assert.equal(HOSTED_CAPABILITIES.sessionEvents, "session.events");
  assert.equal(HOSTED_CAPABILITIES.voice, "voice.broker");

  const manifest = {
    apiVersion: 2,
    hostRange: ">=0.1.0",
    runtimeProtocol: 1,
    backend: { entry: "./dist/runtime.js" },
    frontend: { document: "./dist/frame.html", controller: "./dist/controller.html" },
    resourcesManifest: "./dist/resources.json",
    dataSchemaVersion: 1,
    supportedDataSchemas: [1],
    capabilities: [HOSTED_CAPABILITIES.overlay, HOSTED_CAPABILITIES.sessionEvents, HOSTED_CAPABILITIES.voice, HOSTED_CAPABILITIES.media],
    browser: { media: true, allow: ["microphone"] },
  };
  assert.equal(isHostedPluginManifest(manifest), true);

  assert.equal(isHostedSessionActivityEvent({
    seq: 1, ts: Date.now(), sessionId: "s-1", type: "tool_start", toolName: "sheets_patch", textPreview: "Updating inventory",
  }), true);
  assert.equal(isHostedSessionActivityEvent({
    seq: -1, ts: Date.now(), sessionId: "s-1", type: "idle",
  }), false);
  assert.equal(isHostedSessionActivityEvent({
    seq: 2, ts: Date.now(), sessionId: "s-1", type: "unknown_kind",
  }), false);
  assert.equal(isHostedSessionActivityEvent({
    seq: 3, ts: Date.now(), sessionId: "s-1", type: "assistant_delta", textPreview: "x".repeat(241),
  }), false);

  assert.equal(isHostedVoiceRealtimeInput(undefined), true);
  assert.equal(isHostedVoiceRealtimeInput({ provider: "google", voice: "Puck", instructions: "Concise Chinese voice" }), true);
  assert.equal(isHostedVoiceRealtimeInput({ provider: "anthropic" }), false);
  assert.equal(isHostedVoiceRealtimeInput({ instructions: "a".repeat(4001) }), false);

  assert.equal(isHostedVoiceSynthesizeInput({ text: "好嘞，马上帮你改好。", provider: "google-cloud-tts", languageCode: "cmn-CN", format: "pcm24k" }), true);
  assert.equal(isHostedVoiceSynthesizeInput({ text: "   " }), false);
  assert.equal(isHostedVoiceSynthesizeInput({ text: "ok", languageCode: "bad" }), false);
  assert.equal(isHostedVoiceSynthesizeInput({ text: "a".repeat(1501) }), false);

  assert.equal(isHostedVoiceTranscribeInput({ audioBase64: "UklGRg==", mimeType: "audio/wav", provider: "groq" }), true);
  assert.equal(isHostedVoiceTranscribeInput({ audioBase64: "UklGRg==", mimeType: "text/plain" }), false);
  assert.equal(isHostedVoiceTranscribeInput({ audioBase64: "", mimeType: "audio/wav" }), false);
});

test("HostedFrameErrorReport validator, serializer, and frame listener deduplicate and rate-limit errors", () => {
  assert.equal(isHostedFrameErrorReport({ message: "Boom", name: "TypeError", stage: "hosted_frame_error", level: "error" }), true);
  assert.equal(isHostedFrameErrorReport({ message: "" }), false);
  assert.equal(isHostedFrameErrorReport({ message: "ok", level: "fatal" }), false);

  const err = Object.assign(new TypeError("Cannot read properties of undefined"), { code: "E_RENDER" });
  const serialized = serializeHostedFrameError(err, "hosted_frame_error");
  assert.ok(serialized);
  assert.equal(serialized.name, "TypeError");
  assert.equal(serialized.code, "E_RENDER");
  assert.equal(serialized.stage, "hosted_frame_error");
  assert.equal(serializeHostedFrameError(new Error("ResizeObserver loop completed with undelivered notifications.")), null);

  const handlers = new Map();
  const target = {
    addEventListener(type, fn) {
      handlers.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (handlers.get(type) === fn) handlers.delete(type);
    },
  };
  let now = 1_000;
  const sent = [];
  const dispose = installHostedFrameErrorReporting((report) => sent.push(report), {
    target,
    now: () => now,
    maxPerWindow: 2,
    windowMs: 60_000,
  });

  // Duplicate error in same window is suppressed
  handlers.get("error")({ error: new Error("Shader compile failed"), message: "Shader compile failed" });
  handlers.get("error")({ error: new Error("Shader compile failed"), message: "Shader compile failed" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].stage, "hosted_frame_error");

  // Unhandled rejection is captured
  handlers.get("unhandledrejection")({ reason: new RangeError("Buffer overflow") });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].stage, "hosted_frame_rejection");

  // Third distinct error in same window hits maxPerWindow=2
  handlers.get("error")({ target: { tagName: "SCRIPT" } });
  assert.equal(sent.length, 2);

  // Next window resets budget and captures resource load error
  now += 61_000;
  handlers.get("error")({ target: { tagName: "SCRIPT" } });
  assert.equal(sent.length, 3);
  assert.equal(sent[2].stage, "hosted_frame_resource");
  assert.equal(sent[2].code, "resource_load_failed");

  dispose();
  assert.equal(handlers.size, 0);
});

test("pi-frame-sequence/v1 contract: half-open frame planning, manifest validation, and index checks", async () => {
  const mod = await import("../dist/index.js");
  const {
    FRAME_SEQUENCE_SCHEMA,
    planCumulativeFrameRanges,
    computeSourceTimeForFrame,
    validateFrameRange,
    validateFrameSequenceManifest,
    validateFrameSequenceIndex,
  } = mod;

  // T02: cumulative frame boundaries at 24 fps
  assert.deepEqual(planCumulativeFrameRanges([0, 0.5], 24), [{ firstFrame: 0, endExclusive: 12 }]);
  assert.deepEqual(planCumulativeFrameRanges([0, 8], 24), [{ firstFrame: 0, endExclusive: 192 }]);
  assert.deepEqual(planCumulativeFrameRanges([0, 92.5], 24), [{ firstFrame: 0, endExclusive: 2220 }]);
  assert.deepEqual(planCumulativeFrameRanges([0, 2.625, 5.2916667, 8], 24), [
    { firstFrame: 0, endExclusive: 63 },
    { firstFrame: 63, endExclusive: 127 },
    { firstFrame: 127, endExclusive: 192 },
  ]);
  assert.equal(computeSourceTimeForFrame(0, 63, 24), 2.625);
  assert.throws(() => validateFrameRange({ firstFrame: 10, endExclusive: 10 }), /endExclusive/);
  assert.throws(() => planCumulativeFrameRanges([2, 1], 24), /Non-increasing/);
  assert.throws(() => planCumulativeFrameRanges([0, 1], 23.976), /integer/);

  const sha = "a".repeat(64);
  const validManifest = {
    schema: FRAME_SEQUENCE_SCHEMA,
    shotId: "study-01",
    state: "complete",
    fps: 24,
    firstFrame: 0,
    endExclusive: 3,
    width: 1920,
    height: 1080,
    format: "png-rgb8",
    colorSpace: "srgb",
    viewTransform: "AgX",
    renderKey: sha,
    framesIndex: "frames.json",
    indexSha256: sha,
  };
  assert.equal(validateFrameSequenceManifest(validManifest).ok, true);
  assert.equal(validateFrameSequenceManifest({ ...validManifest, state: "running" }).ok, false);
  assert.equal(validateFrameSequenceManifest({ ...validManifest, framesIndex: "../escape.json" }).ok, false);
  assert.equal(validateFrameSequenceManifest({ ...validManifest, renderKey: "short" }).ok, false);

  const validIndex = [
    { frame: 0, path: "frame_0001.png", bytes: 1024, sha256: sha },
    { frame: 1, path: "frame_0002.png", bytes: 1024, sha256: sha },
    { frame: 2, path: "frame_0003.png", bytes: 1024, sha256: sha },
  ];
  assert.equal(validateFrameSequenceIndex(validIndex, { firstFrame: 0, endExclusive: 3 }).ok, true);
  // Missing frame 1
  const missingRes = validateFrameSequenceIndex([validIndex[0], validIndex[2]], { firstFrame: 0, endExclusive: 3 });
  assert.equal(missingRes.ok, false);
  assert.match(missingRes.error, /Missing frame 1/);
  // Duplicate frame
  const dupRes = validateFrameSequenceIndex([validIndex[0], validIndex[0], validIndex[1]], { firstFrame: 0, endExclusive: 3 });
  assert.equal(dupRes.ok, false);
  assert.match(dupRes.error, /Duplicate frame/);
  // Unsafe path / URL
  const urlRes = validateFrameSequenceIndex([{ ...validIndex[0], path: "http://evil/a.png" }], { firstFrame: 0, endExclusive: 1 });
  assert.equal(urlRes.ok, false);
});
