import assert from "node:assert/strict";
import test from "node:test";
import {
  HOSTED_CAPABILITIES,
  HOSTED_FRAME_REVISION_CHANGED,
  HOSTED_REVISION_CAPABILITY,
  HOSTED_REVISION_RESTORE_ACTION,
  isHostedFrameRevisionChanged,
  isHostedRevisionRestoreInput,
  isRevisionPayload,
  isRevisionRecordInput,
  normalizeRevisionEntityId,
  recordAiEditRevisions,
  recordRevisionBestEffort,
} from "../dist/index.js";

test("revisions capability and constants are exposed", () => {
  assert.equal(HOSTED_CAPABILITIES.revisions, "revisions");
  assert.equal(HOSTED_REVISION_CAPABILITY, "revisions");
  assert.equal(HOSTED_REVISION_RESTORE_ACTION, "revision_restore");
  assert.equal(HOSTED_FRAME_REVISION_CHANGED, "revisionChanged");
});

test("normalizeRevisionEntityId strips panel alias prefix and validates file paths", () => {
  assert.equal(normalizeRevisionEntityId("diagram:abc-123", "diagram:"), "abc-123");
  assert.equal(normalizeRevisionEntityId("abc-123", "diagram:"), "abc-123");
  assert.equal(normalizeRevisionEntityId("file:diagrams/arch.excalidraw", "diagram:"), "file:diagrams/arch.excalidraw");
  assert.equal(normalizeRevisionEntityId("file:diagrams\\arch.excalidraw"), "file:diagrams/arch.excalidraw");
  assert.equal(normalizeRevisionEntityId("file:../secret.txt"), null);
  assert.equal(normalizeRevisionEntityId("file:/etc/passwd"), null);
  assert.equal(normalizeRevisionEntityId(".."), null);
  assert.equal(normalizeRevisionEntityId("bad\x00id"), null);
  assert.equal(normalizeRevisionEntityId("   "), null);
});

test("revision validators enforce payload, record, restore, and frame sync contracts", () => {
  assert.equal(
    isRevisionPayload({ format: "excalidraw/v1", encoding: "json", data: { elements: [] } }),
    true,
  );
  assert.equal(
    isRevisionPayload({ format: "pencil/fig/v1", encoding: "base64", data: "YWJj" }),
    true,
  );
  assert.equal(
    isRevisionPayload({ format: "pencil/fig/v1", encoding: "base64", data: "not base64!!!" }),
    false,
  );
  assert.equal(
    isRevisionRecordInput({
      entityId: "abc-1",
      actor: "agent",
      summary: "Added 2 nodes",
      payload: { format: "excalidraw/v1", encoding: "json", data: { elements: [] } },
    }),
    true,
  );
  assert.equal(
    isRevisionRecordInput({
      entityId: "abc-1",
      actor: "unknown",
      summary: "Bad actor",
      payload: { format: "excalidraw/v1", encoding: "json", data: {} },
    }),
    false,
  );
  assert.equal(
    isHostedRevisionRestoreInput({ entityId: "abc-1", targetRevId: "rev_0001_ab12", targetSeq: 1, reason: "Too cluttered" }),
    true,
  );
  assert.equal(
    isHostedRevisionRestoreInput({ entityId: "../bad", targetRevId: "rev_0001_ab12" }),
    false,
  );
  assert.equal(
    isHostedFrameRevisionChanged({
      entityId: "abc-1",
      revId: "rev_0003_cd34",
      seq: 3,
      actor: "revert",
      summary: "Reverted to v1",
      forceReload: true,
    }),
    true,
  );
});

test("recordRevisionBestEffort degrades cleanly on unsupported hosts", async () => {
  const unsupportedBroker = {
    async call() {
      throw Object.assign(new Error("Unsupported broker method: revisions.record"), { code: "method_denied" });
    },
  };
  const result = await recordRevisionBestEffort(unsupportedBroker, {
    entityId: "doc-1",
    actor: "human",
    summary: "Manual save",
    payload: { format: "docs/markdown/v1", encoding: "utf8", data: "# Hello" },
  });
  assert.equal(result, null);
});

test("recordAiEditRevisions records pre-AI baseline then agent revision", async () => {
  const calls = [];
  const broker = {
    async call(method, input) {
      calls.push({ method, input });
      return {
        meta: {
          revId: `rev_${calls.length}`,
          seq: calls.length,
          entityId: input.entityId,
          scope: input.scope ?? "workspace",
          actor: input.actor,
          summary: input.summary,
          format: input.payload.format,
          encoding: input.payload.encoding,
          sha256: "a".repeat(64),
          bytes: 10,
          createdAt: Date.now(),
        },
        deduplicated: false,
      };
    },
  };
  const out = await recordAiEditRevisions(broker, {
    entityId: "d1",
    scope: "session",
    title: "Architecture",
    sourceAction: "patch",
    summary: "Added cache node",
    beforePayload: { format: "excalidraw/v1", encoding: "json", data: { elements: [] } },
    afterPayload: { format: "excalidraw/v1", encoding: "json", data: { elements: [{ id: "n1" }] } },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "revisions.record");
  assert.equal(calls[0].input.actor, "human");
  assert.equal(calls[1].input.actor, "agent");
  assert.equal(out.baseline?.meta.seq, 1);
  assert.equal(out.applied?.meta.seq, 2);
});
