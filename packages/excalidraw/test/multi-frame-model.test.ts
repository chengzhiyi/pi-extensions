import test from "node:test";
import assert from "node:assert/strict";
import { MessageChannel } from "node:worker_threads";
import { DiagramModel } from "../src/client/model.ts";
import { setCanvasBusy } from "../src/client/interaction.ts";
import { connect, disconnect } from "../src/client/rpc.ts";
import { emptyScene, type DiagramDraft } from "../src/contract/diagrams.ts";

test("clean iframe observers follow sibling edits; dirty writers retain local changes and CAS rejects stale writes", async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage"), storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) } });
  const channel = new MessageChannel(); connect(channel.port1 as unknown as MessagePort, async () => null);
  let draft: DiagramDraft = { id: "drawing", title: "中文", revision: 0, scene: emptyScene(), candidate: null, path: null, savedRevision: null, diskHash: null };
  channel.port2.on("message", (message: any) => {
    const { action, input } = message.input;
    if (action === "sync") {
      if (input.revision !== draft.revision) return channel.port2.postMessage({ type: "response", id: message.id, ok: false, error: { status: 409, code: "revision_conflict", message: "Revision conflict" } });
      draft = { ...draft, revision: draft.revision + 1, scene: input.scene };
    }
    channel.port2.postMessage({ type: "response", id: message.id, ok: true, value: draft });
  });
  const editor = new DiagramModel("session", "drawing"), preview = new DiagramModel("session", "drawing");
  t.after(() => { editor.dispose(); preview.dispose(); disconnect(); channel.port2.close(); if (old) Object.defineProperty(globalThis, "localStorage", old); else Reflect.deleteProperty(globalThis, "localStorage"); });
  await editor.refresh(); await preview.refresh();
  const scene = (x: number) => ({ ...emptyScene(), elements: [{ id: "box", type: "rectangle", x, y: 0, width: 200, height: 100 }] });
  editor.change(scene(10)); await editor.flush(); await preview.refresh();
  assert.equal(preview.getSnapshot().draft!.revision, 1); assert.deepEqual(preview.getSnapshot().scene, scene(10)); assert.equal(preview.getSnapshot().error, "");
  preview.change(scene(20)); editor.change(scene(30)); await editor.flush(); await preview.refresh();
  assert.equal(preview.getSnapshot().draft!.revision, 1); assert.deepEqual(preview.getSnapshot().scene, scene(20));
  await assert.rejects(preview.flush(), /Revision conflict/);
  assert.deepEqual(draft.scene, scene(30)); assert.deepEqual(preview.recoveryScene(), scene(20));
  assert.equal(preview.getSnapshot().unsynced, true); assert.ok(storage.has("pi-diagram:session:drawing"));
});

test("model surfaces external disk change banner, respects dismiss per hash, and reloadFromDisk adopts latest scene", async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage"), storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) } });
  const channel = new MessageChannel(); connect(channel.port1 as unknown as MessagePort, async () => null);
  const v1 = { ...emptyScene(), elements: [{ id: "old", type: "rectangle", x: 10, y: 10, width: 100, height: 60 }] };
  const v2 = { ...emptyScene(), elements: [{ id: "new", type: "ellipse", x: 20, y: 20, width: 140, height: 90 }] };
  let draft: DiagramDraft = { id: "disk-doc", title: "故事板", revision: 1, savedRevision: 0, scene: v1, candidate: null, path: "ep01.excalidraw", diskHash: "a".repeat(64) };
  let externalHash: string | null = "b".repeat(64);
  channel.port2.on("message", (message: any) => {
    const { action, input } = message.input;
    if (action === "get") {
      return channel.port2.postMessage({ type: "response", id: message.id, ok: true, value: { ...draft, ...(input.checkDisk && externalHash ? { externalDiskHash: externalHash } : {}) } });
    }
    if (action === "reloadDisk") {
      draft = { ...draft, scene: v2, revision: draft.revision + 1, savedRevision: draft.revision + 1, diskHash: externalHash };
      externalHash = null;
      return channel.port2.postMessage({ type: "response", id: message.id, ok: true, value: draft });
    }
    channel.port2.postMessage({ type: "response", id: message.id, ok: true, value: draft });
  });
  const model = new DiagramModel("s-disk", "disk-doc");
  t.after(() => { model.dispose(); disconnect(); channel.port2.close(); if (old) Object.defineProperty(globalThis, "localStorage", old); else Reflect.deleteProperty(globalThis, "localStorage"); });

  await model.refresh(undefined, { checkDisk: true });
  assert.equal(model.getSnapshot().diskChanged, true);

  model.dismissDiskChange();
  assert.equal(model.getSnapshot().diskChanged, false);
  await model.refresh(undefined, { checkDisk: true });
  assert.equal(model.getSnapshot().diskChanged, false);

  // Newer disk change re-triggers banner
  externalHash = "c".repeat(64);
  await model.refresh(undefined, { checkDisk: true });
  assert.equal(model.getSnapshot().diskChanged, true);

  // Reload from disk adopts v2 and clears banner & local backup
  storage.set("pi-diagram:s-disk:disk-doc", JSON.stringify(v1));
  await model.reloadFromDisk();
  assert.equal(model.getSnapshot().diskChanged, false);
  assert.equal(model.getSnapshot().scene?.elements[0]?.id, "new");
  assert.equal(storage.has("pi-diagram:s-disk:disk-doc"), false);
});

test("applyCandidate auto-applies fresh AI edits, handles 409 sibling race, skips stale conflicts and canvasBusy, and undo restores prior scene", async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage"), storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) } });
  const channel = new MessageChannel(); connect(channel.port1 as unknown as MessagePort, async () => null);
  const v1 = { ...emptyScene(), elements: [{ id: "box", type: "rectangle", x: 10, y: 10, width: 100, height: 60 }] };
  const v2 = { ...emptyScene(), elements: [{ id: "box", type: "rectangle", x: 300, y: 10, width: 100, height: 60 }] };
  let draft: DiagramDraft = {
    id: "auto-doc", title: "自动应用", revision: 1, savedRevision: null, scene: v1, path: null, diskHash: null,
    candidate: { id: "cand-1", baseRevision: 1, patch: { updateElements: [{ id: "box", x: 300 }] } },
  };
  let acceptCalls = 0;
  channel.port2.on("message", (message: any) => {
    const { action, input } = message.input;
    if (action === "get") return channel.port2.postMessage({ type: "response", id: message.id, ok: true, value: structuredClone(draft) });
    if (action === "accept") {
      acceptCalls++;
      if (!draft.candidate || draft.candidate.id !== input.candidateId || draft.revision !== input.revision || draft.candidate.baseRevision !== draft.revision) {
        return channel.port2.postMessage({ type: "response", id: message.id, ok: false, error: { status: 409, code: "revision_conflict", message: "候选已变化" } });
      }
      draft = {
        ...draft,
        history: [{ id: input.candidateId, candidateId: input.candidateId, beforeRevision: draft.revision, afterRevision: draft.revision + 1, scene: structuredClone(draft.scene) }],
        scene: input.scene,
        revision: draft.revision + 1,
        candidate: null,
      };
      return channel.port2.postMessage({ type: "response", id: message.id, ok: true, value: structuredClone(draft) });
    }
    if (action === "undo") {
      const entry = draft.history?.find(h => h.candidateId === input.candidateId) ?? draft.history?.at(-1);
      if (!entry || draft.revision !== input.revision) {
        return channel.port2.postMessage({ type: "response", id: message.id, ok: false, error: { status: 409, message: "Undo conflict" } });
      }
      draft = { ...draft, scene: structuredClone(entry.scene), revision: draft.revision + 1 };
      delete draft.history;
      return channel.port2.postMessage({ type: "response", id: message.id, ok: true, value: structuredClone(draft) });
    }
    channel.port2.postMessage({ type: "response", id: message.id, ok: true, value: structuredClone(draft) });
  });
  const editor = new DiagramModel("s-auto", "auto-doc");
  const preview = new DiagramModel("s-auto", "auto-doc");
  t.after(() => { setCanvasBusy(false); editor.dispose(); preview.dispose(); disconnect(); channel.port2.close(); if (old) Object.defineProperty(globalThis, "localStorage", old); else Reflect.deleteProperty(globalThis, "localStorage"); });

  await editor.refresh();
  await preview.refresh();

  // While user is actively dragging/typing on canvas, auto-apply must wait
  setCanvasBusy(true);
  await editor.applyCandidate(() => v2);
  assert.equal(acceptCalls, 0);
  assert.equal(editor.getSnapshot().scene?.elements[0]?.x, 10);

  // Once idle, editor auto-applies fresh candidate
  setCanvasBusy(false);
  await editor.applyCandidate(() => v2);
  assert.equal(acceptCalls, 1);
  assert.equal(editor.getSnapshot().scene?.elements[0]?.x, 300);
  assert.equal(editor.getSnapshot().draft?.candidate, null);
  assert.equal(editor.getSnapshot().draft?.history?.[0]?.candidateId, "cand-1");

  // Sibling preview still had stale snapshot with cand-1 -> 409 race reloads cleanly with no error
  await preview.applyCandidate(() => v2);
  assert.equal(preview.getSnapshot().error, "");
  assert.equal(preview.getSnapshot().scene?.elements[0]?.x, 300);

  // Stale conflict (baseRevision < revision) must NOT auto-apply
  draft = { ...draft, candidate: { id: "cand-stale", baseRevision: 1, patch: { updateElements: [{ id: "box", x: 999 }] } } };
  await editor.refresh();
  const beforeStale = acceptCalls;
  await editor.applyCandidate(() => ({ ...v1, elements: [{ id: "box", type: "rectangle", x: 999, y: 10, width: 100, height: 60 }] }));
  assert.equal(acceptCalls, beforeStale);
  assert.equal(editor.getSnapshot().scene?.elements[0]?.x, 300);

  // Clear stale candidate and test undo
  draft = { ...draft, candidate: null };
  await editor.refresh();
  await editor.undo("cand-1");
  assert.equal(editor.getSnapshot().scene?.elements[0]?.x, 10);
  assert.equal(editor.getSnapshot().draft?.history, undefined);
  assert.equal(JSON.parse(storage.get("pi-diagram:s-auto:auto-doc")!).elements[0].x, 10);
});

