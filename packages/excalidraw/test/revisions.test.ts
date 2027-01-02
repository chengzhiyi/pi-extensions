import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { HOSTED_REVISION_RESTORE_ACTION, type HostedBroker, type HostedInvocation } from "@chengzhiyi/pi-web-protocol";
import { createRuntime } from "../src/server/runtime.ts";

function makeScene(label: string) {
  return {
    type: "excalidraw" as const,
    version: 2 as const,
    source: "test",
    elements: [
      {
        id: `el-${label}`,
        type: "rectangle",
        x: 10,
        y: 20,
        width: 120,
        height: 60,
        text: label,
      },
    ],
    appState: { viewBackgroundColor: "#ffffff" },
    files: {} as Record<string, never>,
  };
}

test("excalidraw unified revisions: records AI edits, restores target diagram only, and isolates sibling canvas", async () => {
  const state = new Map<string, { revision: number; schema: number; value: unknown }>();
  const revisions = new Map<string, Array<Record<string, unknown>>>();

  const broker = {
    async call(method: string, input?: unknown) {
      const arg = (input ?? {}) as Record<string, unknown>;
      if (method === "state.read") {
        const rec = state.get(String(arg.key));
        return rec ? structuredClone(rec) : null;
      }
      if (method === "state.compareAndSwap") {
        const key = String(arg.key);
        const cur = state.get(key);
        const expected = Number(arg.expectedRevision);
        if ((cur?.revision ?? 0) !== expected) throw Object.assign(new Error("CAS conflict"), { status: 409 });
        const next = { revision: expected + 1, schema: Number(arg.schema ?? 1), value: structuredClone(arg.value) };
        state.set(key, next);
        return structuredClone(next);
      }
      if (method === "legacy.read") return null;
      if (method === "revisions.record") {
        const key = `${String(arg.scope ?? "workspace")}:${String(arg.entityId)}`;
        const list = revisions.get(key) ?? [];
        const payloadJson = JSON.stringify(arg.payload);
        const digest = createHash("sha256").update(payloadJson).digest("hex");
        const head = list[list.length - 1];
        if (head && head.sha256 === digest && arg.actor !== "revert") {
          return { meta: structuredClone(head), deduplicated: true };
        }
        const seq = list.length + 1;
        const meta = {
          revId: `rev_${seq}`,
          seq,
          entityId: arg.entityId,
          scope: arg.scope ?? "workspace",
          title: arg.title,
          actor: arg.actor,
          summary: arg.summary,
          format: (arg.payload as { format: string }).format,
          encoding: (arg.payload as { encoding: string }).encoding,
          sha256: digest,
          bytes: payloadJson.length,
          createdAt: Date.now(),
          payload: structuredClone(arg.payload),
        };
        list.push(meta);
        revisions.set(key, list);
        return { meta: structuredClone(meta), deduplicated: false };
      }
      if (method === "revisions.get") {
        const key = `${String(arg.scope ?? "workspace")}:${String(arg.entityId)}`;
        const list = revisions.get(key) ?? [];
        const found = list.find((item) => item.revId === arg.revId);
        return found ? structuredClone(found) : null;
      }
      throw Object.assign(new Error(`Unsupported: ${method}`), { code: "method_denied" });
    },
  } as HostedBroker;

  const rt = await createRuntime({ pluginId: "@chengzhiyi/pi-excalidraw", version: "0.1.17", generation: 1, broker });
  let seq = 0;
  const invoke = (kind: "tool" | "action", action: string, input: Record<string, unknown> = {}) =>
    rt.invoke({
      requestId: `req-${++seq}`,
      generation: 1,
      scope: { cwd: "/tmp/ws", workspaceId: "ws-1", sessionId: "s-1" },
      kind,
      action,
      input,
    } as HostedInvocation) as Promise<Record<string, unknown>>;

  // Create two diagrams in the same session (stored in single "checkpoint" state key)
  const createdA = await invoke("tool", "create", {
    title: "Diagram A",
    graph: { nodes: [{ id: "a1", label: "A1", kind: "process" }], edges: [] },
  });
  const idA = String(createdA.id);
  await invoke("action", "initialize", {
    id: idA,
    revision: 0,
    candidateId: createdA.candidateId,
    scene: makeScene("A-v1"),
  });

  const createdB = await invoke("tool", "create", {
    title: "Diagram B",
    graph: { nodes: [{ id: "b1", label: "B1", kind: "process" }], edges: [] },
  });
  const idB = String(createdB.id);
  await invoke("action", "initialize", {
    id: idB,
    revision: 0,
    candidateId: createdB.candidateId,
    scene: makeScene("B-v1"),
  });

  // Agent patches Diagram A
  const patchA = await invoke("tool", "patch", {
    id: idA,
    baseRevision: 1,
    patch: { addNodes: [{ id: "a2", label: "A2", kind: "process" }] },
  });
  await invoke("action", "accept", {
    id: idA,
    revision: 1,
    candidateId: patchA.candidateId,
    scene: makeScene("A-v2"),
  });

  const revsA = revisions.get(`session:${idA}`) ?? [];
  assert.equal(revsA.length, 2);
  assert.equal(revsA[0]!.seq, 1);
  assert.equal(revsA[1]!.actor, "agent");

  // Restore Diagram A to v1
  const restored = await invoke("action", HOSTED_REVISION_RESTORE_ACTION, {
    entityId: idA,
    targetRevId: String(revsA[0]!.revId),
  });
  assert.equal(restored.restoredToRevId, revsA[0]!.revId);
  assert.equal(restored.newSeq, 3);

  // Diagram A reverted to A-v1 while Diagram B is completely untouched
  const gotA = await invoke("action", "get", { id: idA });
  assert.equal(((gotA.scene as { elements: Array<{ text: string }> }).elements[0]!).text, "A-v1");
  const gotB = await invoke("action", "get", { id: idB });
  assert.equal(((gotB.scene as { elements: Array<{ text: string }> }).elements[0]!).text, "B-v1");
});
