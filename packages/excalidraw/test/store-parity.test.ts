import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DiagramStore } from "../src/server/store.ts";
import { brokerFiles } from "../src/server/files.ts";
import { emptyScene, type DiagramDraft } from "../src/contract/diagrams.ts";
const disk = new Map<string, {text:string;hash:string}>();
const files = brokerFiles({async call(method, input: any) {
  if (method === "workspace.read") return disk.get(input.path) ?? null;
  assert.equal(method,"workspace.commit");
  assert.equal(disk.get(input.path)?.hash ?? null,input.expectedHash);
  const hash = createHash("sha256").update(input.text).digest("hex");
  disk.set(input.path,{text:input.text,hash}); return {hash};
}});
const scene = () => ({ ...emptyScene(), elements: [{ id: "input", type: "rectangle", x: 20, y: 30, width: 200, height: 100 }, { id: "text", type: "text", text: "手动修改", containerId: "input", x: 40, y: 50, width: 100, height: 30 }] });
const graph = { nodes: [{ id: "input", label: "输入验证码" }, { id: "check", label: "验证通过？", kind: "decision" }, { id: "success", label: "登录成功" }], edges: [{ id: "e1", from: "input", to: "check" }, { id: "e2", from: "check", to: "success", label: "是" }, { id: "e3", from: "check", to: "input", label: "否，重试" }] };

test("diagram store separates sessions, protects hand edits and requires explicit candidate acceptance", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-diagram-store-")); t.after(() => rm(cwd, { recursive: true, force: true }));
  const store = new DiagramStore(files), guard = () => {};
  const result = store.tool(cwd, "a", "create", { title: "登录流程", graph }) as { id: string; status: string };
  assert.equal(result.status, "pending_canvas_acceptance");
  assert.equal(store.list(cwd, "b").length, 0);
  assert.throws(() => store.tool(cwd, "b", "read", { id: result.id }), /当前会话/);
  let draft = await store.action(cwd, "a", "get", { id: result.id }, guard) as DiagramDraft;
  assert.equal(draft.scene.elements.length, 0);
  await assert.rejects(store.action(cwd, "a", "save", { id: draft.id, revision: 0, path: "diagrams/a.excalidraw" }, guard), /候选/);
  draft = await store.action(cwd, "a", "accept", { id: draft.id, revision: 0, candidateId: draft.candidate!.id, scene: scene() }, guard) as DiagramDraft;
  assert.equal(draft.revision, 1);
  store.tool(cwd, "a", "patch", { id: draft.id, baseRevision: 1, patch: { addNodes: [{ id: "new", label: "新增分支" }] } });
  const before = structuredClone(draft.scene);
  draft = await store.action(cwd, "a", "get", { id: draft.id }, guard) as DiagramDraft;
  assert.deepEqual(draft.scene, before);
  draft = await store.action(cwd, "a", "sync", { id: draft.id, revision: 1, scene: { ...scene(), elements: scene().elements.map(e => ({ ...e, x: e.x + 100 })) } }, guard) as DiagramDraft;
  await assert.rejects(store.action(cwd, "a", "accept", { id: draft.id, revision: 2, candidateId: draft.candidate!.id, scene: emptyScene() }, guard), /旧图稿/);
  draft = await store.action(cwd, "a", "reject", { id: draft.id, revision: 2, candidateId: draft.candidate!.id }, guard) as DiagramDraft;
  assert.equal(draft.scene.elements[0]?.x, 120);
  assert.throws(() => store.tool(cwd, "a", "patch", { id: draft.id, baseRevision: 1, patch: { removeIds: ["input"] } }), /修订/);
  draft = await store.action(cwd, "a", "save", { id: draft.id, revision: 2, path: "diagrams/a.excalidraw" }, guard) as DiagramDraft;
  assert.equal(draft.savedRevision, 2);
  assert.deepEqual((await files.read(draft.path)).scene, draft.scene);
  const newStore = new DiagramStore(files);
  const restored = await newStore.action(cwd, "a", "open", { path: draft.path }, guard) as DiagramDraft;
  assert.deepEqual(restored.scene, draft.scene);
  assert.equal(restored.diskHash, draft.diskHash);

  // Reopening an unchanged clean file reuses the same draft id.
  const reopenedClean = await newStore.action(cwd, "a", "open", { path: draft.path }, guard) as DiagramDraft;
  assert.equal(reopenedClean.id, restored.id);

  // Reopening a dirty file preserves unsaved edits instead of throwing 409 or duplicating.
  const dirtyScene = { ...restored.scene, elements: [...restored.scene.elements, { id: "extra", type: "rectangle", x: 300, y: 100, width: 80, height: 40 }] };
  await newStore.action(cwd, "a", "sync", { id: restored.id, revision: restored.revision, scene: dirtyScene }, guard);
  const reopenedDirty = await newStore.action(cwd, "a", "open", { path: draft.path }, guard) as DiagramDraft;
  assert.equal(reopenedDirty.id, restored.id);
  assert.equal(reopenedDirty.scene.elements.length, dirtyScene.elements.length);
  assert.equal(newStore.list(cwd, "a").length, 1);

  // Clean draft reloads in place when disk content changes externally.
  const savedDirty = await newStore.action(cwd, "a", "save", { id: restored.id, revision: reopenedDirty.revision, path: draft.path }, guard) as DiagramDraft;
  const externalScene = emptyScene();
  const externalText = JSON.stringify(externalScene);
  disk.set(draft.path!, { text: externalText, hash: createHash("sha256").update(externalText).digest("hex") });
  const reloadedClean = await newStore.action(cwd, "a", "open", { path: draft.path }, guard) as DiagramDraft;
  assert.equal(reloadedClean.id, savedDirty.id);
  assert.equal(reloadedClean.scene.elements.length, 0);
  assert.equal(reloadedClean.revision, reloadedClean.savedRevision);
});

test("viewport-only or restore-normalized sync keeps saved draft clean; get(checkDisk) auto-syncs clean drafts and warns dirty drafts with explicit reloadDisk", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-diagram-disk-sync-")); t.after(() => rm(cwd, { recursive: true, force: true }));
  const store = new DiagramStore(files), guard = () => {};
  const path = "diagrams/live-sync.excalidraw";
  const v1 = scene();
  const v1Text = JSON.stringify(v1);
  const v1Hash = createHash("sha256").update(v1Text).digest("hex");
  disk.set(path, { text: v1Text, hash: v1Hash });

  // Open v1 clean
  let draft = await store.action(cwd, "s1", "open", { path }, guard) as DiagramDraft;
  assert.equal(draft.revision, 0);
  assert.equal(draft.savedRevision, 0);

  // Viewport pan/zoom + Excalidraw restore metadata normalization must NOT mark clean file dirty!
  const viewportNormalizedScene = {
    ...draft.scene,
    elements: draft.scene.elements.map((e, idx) => ({ ...e, index: `a${idx}`, version: 99, versionNonce: 12345, updated: 999999, boundElements: null, isDeleted: false })),
    appState: { ...draft.scene.appState, zoom: { value: 0.45 }, scrollX: -120, scrollY: 80 },
  };
  draft = await store.action(cwd, "s1", "sync", { id: draft.id, revision: draft.revision, scene: viewportNormalizedScene }, guard) as DiagramDraft;
  assert.equal(draft.revision, 1);
  assert.equal(draft.savedRevision, 1);

  // External disk update -> get({ checkDisk: true }) auto-reloads clean draft in place!
  const v2 = { ...emptyScene(), elements: [{ id: "v2-box", type: "rectangle", x: 10, y: 20, width: 300, height: 150 }] };
  const v2Text = JSON.stringify(v2);
  const v2Hash = createHash("sha256").update(v2Text).digest("hex");
  disk.set(path, { text: v2Text, hash: v2Hash });

  const autoSynced = await store.action(cwd, "s1", "get", { id: draft.id, checkDisk: true }, guard) as DiagramDraft;
  assert.equal(autoSynced.diskHash, v2Hash);
  assert.equal(autoSynced.scene.elements[0]?.id, "v2-box");
  assert.equal(autoSynced.revision, autoSynced.savedRevision);
  assert.equal(autoSynced.externalDiskHash ?? null, null);

  // Real user edit makes draft genuinely dirty
  const handEdited = { ...autoSynced.scene, elements: [{ ...autoSynced.scene.elements[0], x: 500 }] };
  const dirty = await store.action(cwd, "s1", "sync", { id: draft.id, revision: autoSynced.revision, scene: handEdited }, guard) as DiagramDraft;
  assert.notEqual(dirty.revision, dirty.savedRevision);

  // Another external disk update -> must preserve user edits and surface externalDiskHash on get(checkDisk) & open
  const v3 = { ...emptyScene(), elements: [{ id: "v3-box", type: "ellipse", x: 5, y: 5, width: 120, height: 120 }] };
  const v3Text = JSON.stringify(v3);
  const v3Hash = createHash("sha256").update(v3Text).digest("hex");
  disk.set(path, { text: v3Text, hash: v3Hash });

  const conflictGet = await store.action(cwd, "s1", "get", { id: draft.id, checkDisk: true }, guard) as DiagramDraft;
  assert.equal(conflictGet.scene.elements[0]?.x, 500);
  assert.equal(conflictGet.externalDiskHash, v3Hash);

  const conflictOpen = await store.action(cwd, "s1", "open", { path }, guard) as DiagramDraft;
  assert.equal(conflictOpen.scene.elements[0]?.x, 500);
  assert.equal(conflictOpen.externalDiskHash, v3Hash);

  // Explicit reloadDisk loads v3, marks clean, and clears externalDiskHash
  const reloaded = await store.action(cwd, "s1", "reloadDisk", { id: draft.id, revision: dirty.revision }, guard) as DiagramDraft;
  assert.equal(reloaded.scene.elements[0]?.id, "v3-box");
  assert.equal(reloaded.diskHash, v3Hash);
  assert.equal(reloaded.revision, reloaded.savedRevision);
  assert.equal(reloaded.externalDiskHash ?? null, null);
});


