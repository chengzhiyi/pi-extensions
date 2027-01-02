import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { HostedBroker } from '@chengzhiyi/pi-web-protocol';
import { createRuntime } from '../src/runtime/index.ts';
import { importXlsxBuffer } from '../src/workbook/xlsx.ts';

function makeMockBroker() {
  const state = new Map<string, { revision: number; schema: number; value: unknown }>();
  const files = new Map<string, { text?: string; base64?: string; hash: string }>();

  const broker: HostedBroker = {
    async call(method: string, input: unknown) {
      const arg = (input ?? {}) as Record<string, unknown>;
      if (method === 'state.read') {
        const key = String(arg.key);
        return structuredClone(state.get(key) ?? null);
      }
      if (method === 'state.compareAndSwap') {
        const key = String(arg.key);
        const cur = state.get(key);
        const curRev = cur?.revision ?? 0;
        if (arg.expectedRevision !== curRev) {
          throw Object.assign(new Error(`CAS conflict on ${key}`), { status: 409 });
        }
        const next = {
          revision: curRev + 1,
          schema: Number(arg.schema),
          value: structuredClone(arg.value),
        };
        state.set(key, next);
        return structuredClone(next);
      }
      if (method === 'workspace.read') {
        const path = String(arg.path);
        if (arg.encoding !== undefined && arg.encoding !== 'utf-8' && arg.encoding !== 'base64') {
          throw Object.assign(new Error('Encoding does not match the reviewed file rule'), { status: 400 });
        }
        const entry = files.get(path);
        return entry ? structuredClone(entry) : null;
      }
      if (method === 'workspace.commit') {
        const path = String(arg.path);
        const existing = files.get(path);
        if (arg.expectedHash !== undefined && arg.expectedHash !== null && existing?.hash !== arg.expectedHash) {
          throw Object.assign(new Error('Workspace hash mismatch'), { status: 409 });
        }
        if (typeof arg.base64 !== 'string' && typeof arg.text !== 'string') {
          throw Object.assign(new Error('Invalid file content or expected hash'), { status: 400 });
        }
        const bytes =
          typeof arg.base64 === 'string'
            ? Buffer.from(arg.base64, 'base64')
            : Buffer.from(String(arg.text), 'utf8');
        const hash = createHash('sha256').update(bytes).digest('hex');
        files.set(path, {
          ...(typeof arg.text === 'string' ? { text: arg.text } : {}),
          ...(typeof arg.base64 === 'string' ? { base64: arg.base64 } : {}),
          hash,
        });
        return { path, hash };
      }
      throw new Error(`Unexpected broker method: ${method}`);
    },
  } as HostedBroker;

  return { broker, state, files };
}

const scope = { cwd: '/workspace', workspaceId: 'ws-1', sessionId: 'sess-1' };

test('hosted v2 runtime enforces lifecycle guards, generation checks, and human-only actions', async () => {
  const { broker } = makeMockBroker();
  const runtime = await createRuntime({ pluginId: 'sheets', version: '0.1.0', generation: 3, broker });

  assert.deepEqual(await runtime.health(), { ok: true, schema: 1 });
  const described = await runtime.describe();
  assert.deepEqual(
    described.tools.map((t) => t.name),
    ['sheet_read', 'sheet_create', 'sheet_import_csv', 'sheet_patch', 'sheet_export'],
  );

  await assert.rejects(
    () =>
      runtime.invoke({
        requestId: 'r1',
        generation: 2,
        scope,
        kind: 'tool',
        action: 'read',
        input: {},
      }),
    /Stale generation/,
  );

  await assert.rejects(
    () =>
      runtime.invoke({
        requestId: 'r2',
        generation: 3,
        scope,
        kind: 'tool',
        action: 'sync',
        input: {},
      }),
    /reserved for the human/,
  );

  await runtime.dispose();
  assert.deepEqual(await runtime.health(), { ok: false, schema: 1 });
  await assert.rejects(
    () =>
      runtime.invoke({
        requestId: 'r3',
        generation: 3,
        scope,
        kind: 'tool',
        action: 'read',
        input: {},
      }),
    /disposed/i,
  );
});

test('end-to-end flow: import CSV -> add formulas -> human edit lock -> agent patch blocked -> apply non-conflicting -> export XLSX/CSV/pisheet', async () => {
  const { broker, files } = makeMockBroker();
  const janCsv = 'Item,Qty,Unit Price\nCloud VM,2,100\nObject Storage,5,10\n';
  files.set('inbox/january.csv', {
    text: janCsv,
    hash: createHash('sha256').update(janCsv).digest('hex'),
  });

  const runtime = await createRuntime({ pluginId: 'sheets', version: '0.1.0', generation: 1, broker });

  // 1. Agent imports workspace CSV
  const imported = (await runtime.invoke({
    requestId: 't1',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'import_csv',
    input: { path: 'inbox/january.csv', title: 'Q1 Cloud Spend', sheetName: 'Expenses' },
  })) as { docId: string; rev: number };
  assert.ok(imported.docId);

  // 2. Agent adds Subtotal column & SUM formula cleanly (no human locks yet)
  const formulaPatch = (await runtime.invoke({
    requestId: 't2',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'patch',
    input: {
      docId: imported.docId,
      title: 'Add subtotal and total formulas',
      ops: [
        {
          op: 'set_cells',
          sheet: 'Expenses',
          cells: [
            { cell: 'D1', value: 'Subtotal', style: { bold: true } },
            { cell: 'D2', formula: '=B2*C2' },
            { cell: 'D3', formula: '=B3*C3' },
            { cell: 'A4', value: 'Total', style: { bold: true } },
            { cell: 'D4', formula: '=SUM(D2:D3)', style: { bold: true } },
          ],
        },
      ],
    },
  })) as { status: string; applied: boolean; rev: number };
  assert.equal(formulaPatch.status, 'applied');
  assert.equal(formulaPatch.applied, true);

  // 3. Human opens workbook in frame and edits C2 from 100 -> 135
  const fetched = (await runtime.invoke({
    requestId: 'a1',
    generation: 1,
    scope,
    kind: 'action',
    action: 'get',
    input: { docId: imported.docId },
  })) as { rev: number; workbook: Record<string, unknown> };

  const editedWb = structuredClone(fetched.workbook) as {
    sheetOrder: string[];
    sheets: Record<string, { cellData: Record<string, Record<string, { v?: unknown; t?: number }>> }>;
  };
  const sheetId = editedWb.sheetOrder[0];
  editedWb.sheets[sheetId].cellData['1']['2'] = { v: 135, t: 2 };

  const synced = (await runtime.invoke({
    requestId: 'a2',
    generation: 1,
    scope,
    kind: 'action',
    action: 'sync',
    input: {
      docId: imported.docId,
      baseRev: fetched.rev,
      workbook: editedWb,
      editedCells: [{ sheetId, row: 1, col: 2 }],
    },
  })) as { rev: number; newlyLocked: string[] };
  assert.equal(synced.newlyLocked.length, 1);
  assert.match(synced.newlyLocked[0], /!C2$/);

  // 4. Agent tries to merge February data AND accidentally tries to reset C2 to 100
  const conflictPatch = (await runtime.invoke({
    requestId: 't3',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'patch',
    input: {
      docId: imported.docId,
      title: 'Merge February invoice',
      ops: [
        {
          op: 'set_cells',
          sheet: 'Expenses',
          cells: [
            { cell: 'C2', value: 100 }, // MUST NOT overwrite human edit 135!
            { cell: 'A5', value: 'GPU Burst' },
            { cell: 'B5', value: 1 },
            { cell: 'C5', value: 80 },
            { cell: 'D5', formula: '=B5*C5' },
            { cell: 'D4', formula: '=SUM(D2:D3)+D5' },
          ],
        },
      ],
    },
  })) as {
    status: string;
    applied: boolean;
    proposalId: string;
    conflicts: Array<{ a1: string; current: { value: unknown }; proposed: { value: unknown } }>;
    nonConflictingChanges: number;
  };
  assert.equal(conflictPatch.status, 'proposal_pending');
  assert.equal(conflictPatch.applied, false);
  assert.equal(conflictPatch.conflicts.length, 1);
  assert.equal(conflictPatch.conflicts[0].a1, 'C2');
  assert.equal(conflictPatch.conflicts[0].current.value, 135);
  assert.equal(conflictPatch.conflicts[0].proposed.value, 100);
  assert.equal(conflictPatch.nonConflictingChanges, 5);

  // Verify C2 was NOT touched before human resolution
  const midRead = (await runtime.invoke({
    requestId: 't4',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'read',
    input: { docId: imported.docId, sheet: 'Expenses' },
  })) as { sheets: Array<{ cells: Array<{ a1: string; value: unknown; locked: boolean }> }> };
  const c2Mid = midRead.sheets[0].cells.find((c) => c.a1 === 'C2');
  assert.equal(c2Mid?.value, 135);
  assert.equal(c2Mid?.locked, true);

  // 5. Human resolves proposal by applying ONLY non-conflicting changes
  const resolved = (await runtime.invoke({
    requestId: 'a3',
    generation: 1,
    scope,
    kind: 'action',
    action: 'resolve_proposal',
    input: { docId: imported.docId, proposalId: conflictPatch.proposalId, mode: 'non_conflicting' },
  })) as { status: string; preservedConflicts: number; appliedCells: number };
  assert.equal(resolved.status, 'applied_non_conflicting');
  assert.equal(resolved.preservedConflicts, 1);
  assert.equal(resolved.appliedCells, 5);

  // 6. Export to .xlsx, .csv, and .pisheet and verify contents
  const xlsxOut = (await runtime.invoke({
    requestId: 't5',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'export_tool',
    input: { docId: imported.docId, path: 'sheets/q1-spend.xlsx' },
  })) as { path: string; format: string; bytes: number };
  assert.equal(xlsxOut.format, 'xlsx');
  assert.equal(xlsxOut.path, 'sheets/q1-spend.xlsx');
  assert.ok(xlsxOut.bytes > 500);

  const savedXlsx = files.get('sheets/q1-spend.xlsx');
  assert.ok(savedXlsx?.base64);
  const reloadedXlsx = await importXlsxBuffer(new Uint8Array(Buffer.from(savedXlsx.base64, 'base64')));
  const reloadedSheet = reloadedXlsx.sheets[reloadedXlsx.sheetOrder[0]];
  assert.equal(reloadedSheet.cellData['1']['2'].v, 135, 'Exported XLSX must preserve human edit C2=135');
  assert.equal(reloadedSheet.cellData['4']['0'].v, 'GPU Burst', 'Exported XLSX must include merged row');
  assert.equal(reloadedSheet.cellData['3']['3'].v, 400, 'Exported XLSX total must equal 2*135 + 5*10 + 80 = 400');

  const csvOut = (await runtime.invoke({
    requestId: 't6',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'export_tool',
    input: { docId: imported.docId, path: 'sheets/q1-spend.csv' },
  })) as { path: string; format: string };
  assert.equal(csvOut.format, 'csv');
  assert.match(files.get('sheets/q1-spend.csv')?.text ?? '', /GPU Burst,1,80,80/);

  const piSheetOut = (await runtime.invoke({
    requestId: 't7',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'export_tool',
    input: { docId: imported.docId, path: 'sheets/q1-spend.pisheet' },
  })) as { path: string; format: string };
  assert.equal(piSheetOut.format, 'pisheet');
  const parsedPiSheet = JSON.parse(files.get('sheets/q1-spend.pisheet')?.text ?? '{}');
  assert.equal(Object.keys(parsedPiSheet.humanEditedCells).length, 1);

  const exportXlsxBytes = (await runtime.invoke({
    requestId: 'a4',
    generation: 1,
    scope,
    kind: 'action',
    action: 'export_bytes',
    input: { docId: imported.docId, format: 'xlsx' },
  })) as { mimeType: string; name: string };
  assert.equal(exportXlsxBytes.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.match(exportXlsxBytes.name, /\.xlsx$/);

  const exportCsvBytes = (await runtime.invoke({
    requestId: 'a5',
    generation: 1,
    scope,
    kind: 'action',
    action: 'export_bytes',
    input: { docId: imported.docId, format: 'csv', sheet: 'Expenses' },
  })) as { mimeType: string; name: string };
  assert.equal(exportCsvBytes.mimeType, 'text/csv');
  assert.match(exportCsvBytes.name, /\.csv$/);

  const exportPiSheetBytes = (await runtime.invoke({
    requestId: 'a6',
    generation: 1,
    scope,
    kind: 'action',
    action: 'export_bytes',
    input: { docId: imported.docId, format: 'pisheet' },
  })) as { mimeType: string; name: string };
  assert.equal(exportPiSheetBytes.mimeType, 'application/json');
  assert.match(exportPiSheetBytes.name, /\.pisheet$/);

  await runtime.dispose();
});

test('chunked upload action reassembles payloads cleanly', async () => {
  const { broker } = makeMockBroker();
  const runtime = await createRuntime({ pluginId: 'sheets', version: '0.1.0', generation: 1, broker });

  const payload = JSON.stringify({ title: 'Chunked Workbook' });
  const half = Math.ceil(payload.length / 2);
  await runtime.invoke({
    requestId: 'u1',
    generation: 1,
    scope,
    kind: 'action',
    action: 'upload',
    input: { id: 'upload-test-1', index: 0, total: 2, data: payload.slice(0, half) },
  });
  await runtime.invoke({
    requestId: 'u2',
    generation: 1,
    scope,
    kind: 'action',
    action: 'upload',
    input: { id: 'upload-test-1', index: 1, total: 2, data: payload.slice(half) },
  });
  const created = (await runtime.invoke({
    requestId: 'u3',
    generation: 1,
    scope,
    kind: 'action',
    action: 'create',
    input: { $upload: 'upload-test-1' },
  })) as { docId: string; title: string };
  assert.equal(created.title, 'Chunked Workbook');

  await runtime.dispose();
});

test('unified revisions: AI edit -> human edit -> arbitrary historical restore -> disk sync & sibling isolation', async () => {
  type StoredRev = {
    revId: string;
    seq: number;
    entityId: string;
    scope: string;
    title?: string;
    actor: string;
    summary: string;
    sourceAction?: string;
    pluginRev?: number;
    revertedFromRevId?: string;
    coalesceKey?: string;
    format: string;
    encoding: string;
    sha256: string;
    bytes: number;
    createdAt: number;
    payload: { format: string; encoding: string; data: unknown };
  };

  const state = new Map<string, { revision: number; schema: number; value: unknown }>();
  const files = new Map<string, { text?: string; base64?: string; hash: string }>();
  const revisions = new Map<string, StoredRev[]>();

  const broker: HostedBroker = {
    async call(method: string, input: unknown) {
      const arg = (input ?? {}) as Record<string, unknown>;
      if (method === 'state.read') {
        return structuredClone(state.get(String(arg.key)) ?? null);
      }
      if (method === 'state.compareAndSwap') {
        const key = String(arg.key);
        const cur = state.get(key);
        const curRev = cur?.revision ?? 0;
        if (arg.expectedRevision !== curRev) {
          throw Object.assign(new Error(`CAS conflict on ${key}`), { status: 409 });
        }
        const next = {
          revision: curRev + 1,
          schema: Number(arg.schema),
          value: structuredClone(arg.value),
        };
        state.set(key, next);
        return structuredClone(next);
      }
      if (method === 'workspace.read') {
        const entry = files.get(String(arg.path));
        return entry ? structuredClone(entry) : null;
      }
      if (method === 'workspace.commit') {
        const path = String(arg.path);
        const existing = files.get(path);
        if (arg.expectedHash !== undefined && arg.expectedHash !== null && existing?.hash !== arg.expectedHash) {
          throw Object.assign(new Error('Workspace hash mismatch'), { status: 409 });
        }
        const bytes =
          typeof arg.base64 === 'string'
            ? Buffer.from(arg.base64, 'base64')
            : Buffer.from(String(arg.text), 'utf8');
        const hash = createHash('sha256').update(bytes).digest('hex');
        files.set(path, {
          ...(typeof arg.text === 'string' ? { text: arg.text } : {}),
          ...(typeof arg.base64 === 'string' ? { base64: arg.base64 } : {}),
          hash,
        });
        return { path, hash };
      }
      if (method === 'revisions.record') {
        const key = `${String(arg.scope ?? 'workspace')}:${String(arg.entityId)}`;
        const list = revisions.get(key) ?? [];
        const payload = arg.payload as { format: string; encoding: string; data: unknown };
        const payloadJson = JSON.stringify(payload);
        const digest = createHash('sha256').update(payloadJson).digest('hex');
        const head = list[list.length - 1];
        if (head && head.sha256 === digest && arg.actor !== 'revert') {
          return { meta: structuredClone(head), deduplicated: true };
        }
        const seq = list.length + 1;
        const entry: StoredRev = {
          revId: `rev_${seq}`,
          seq,
          entityId: String(arg.entityId),
          scope: String(arg.scope ?? 'workspace'),
          title: typeof arg.title === 'string' ? arg.title : undefined,
          actor: String(arg.actor),
          summary: String(arg.summary),
          sourceAction: typeof arg.sourceAction === 'string' ? arg.sourceAction : undefined,
          pluginRev: typeof arg.pluginRev === 'number' ? arg.pluginRev : undefined,
          revertedFromRevId: typeof arg.revertedFromRevId === 'string' ? arg.revertedFromRevId : undefined,
          coalesceKey: typeof arg.coalesceKey === 'string' ? arg.coalesceKey : undefined,
          format: payload.format,
          encoding: payload.encoding,
          sha256: digest,
          bytes: payloadJson.length,
          createdAt: Date.now(),
          payload: structuredClone(payload),
        };
        list.push(entry);
        revisions.set(key, list);
        return { meta: structuredClone(entry), deduplicated: false };
      }
      if (method === 'revisions.get') {
        const key = `${String(arg.scope ?? 'workspace')}:${String(arg.entityId)}`;
        const list = revisions.get(key) ?? [];
        const found = list.find((item) => item.revId === arg.revId);
        return found ? structuredClone(found) : null;
      }
      throw new Error(`Unexpected broker method: ${method}`);
    },
  } as HostedBroker;

  const runtime = await createRuntime({ pluginId: '@chengzhiyi/pi-sheets', version: '0.1.6', generation: 1, broker });
  let reqSeq = 0;
  const invoke = (kind: 'tool' | 'action', action: string, input: Record<string, unknown> = {}) =>
    runtime.invoke({
      requestId: `rev-${++reqSeq}`,
      generation: 1,
      scope,
      kind,
      action,
      input,
    }) as Promise<Record<string, unknown>>;

  // 0. Ensure revision_restore cannot be called as an Agent tool (must be 403)
  await assert.rejects(
    () => invoke('tool', 'revision_restore', { entityId: 'abc12345', targetRevId: 'rev_1' }),
    (err: unknown) => {
      const e = err as { status?: number; reason?: string };
      return e.status === 403 && e.reason === 'human_only';
    },
  );

  // 1. Create Workbook A and sibling Workbook B, bind both to workspace files
  const createdA = await invoke('action', 'create', {
    title: 'Budget A',
    sheets: [
      {
        name: 'Sheet1',
        rows: [
          ['Item', 'Cost'],
          ['Servers', 100],
          ['Storage', 50],
        ],
      },
    ],
  });
  const docIdA = String(createdA.docId);
  await invoke('action', 'save', { docId: docIdA, path: 'sheets/budget-a.pisheet' });

  const createdB = await invoke('action', 'create', {
    title: 'Budget B',
    sheets: [
      {
        name: 'Sheet1',
        rows: [
          ['Item', 'Cost'],
          ['Marketing', 999],
        ],
      },
    ],
  });
  const docIdB = String(createdB.docId);
  await invoke('action', 'save', { docId: docIdB, path: 'sheets/budget-b.pisheet' });

  const initialListA = revisions.get(`workspace:${docIdA}`) ?? [];
  assert.equal(initialListA.length, 1);
  assert.equal(initialListA[0]!.format, 'sheets/workbook/v1');
  assert.equal(initialListA[0]!.encoding, 'json');
  assert.equal(initialListA[0]!.coalesceKey, undefined);
  const initialRevA = initialListA[0]!.revId;

  // file:<path> stream must also be populated on save
  const fileStreamA = revisions.get('workspace:file:sheets/budget-a.pisheet') ?? [];
  assert.equal(fileStreamA.length, 1);

  // 2. Agent edits Workbook A (B2: 100 -> 220)
  const aiPatch1 = await invoke('tool', 'patch', {
    docId: docIdA,
    title: 'Increase server budget',
    ops: [{ op: 'set_cells', sheet: 'Sheet1', cells: [{ cell: 'B2', value: 220 }] }],
  });
  assert.equal(aiPatch1.applied, true);

  const listAfterAi1 = revisions.get(`workspace:${docIdA}`) ?? [];
  assert.equal(listAfterAi1[listAfterAi1.length - 1]!.actor, 'agent');
  assert.equal(listAfterAi1[listAfterAi1.length - 1]!.summary, 'Increase server budget');
  const ai1RevId = listAfterAi1[listAfterAi1.length - 1]!.revId;

  // 3. Human edits Workbook A via sync (B3: 50 -> 75, locks B3)
  const fetchedA = await invoke('action', 'get', { docId: docIdA });
  const editedWbA = structuredClone(fetchedA.workbook) as {
    sheetOrder: string[];
    sheets: Record<string, { cellData: Record<string, Record<string, { v?: unknown; t?: number }>> }>;
  };
  const sidA = editedWbA.sheetOrder[0]!;
  editedWbA.sheets[sidA]!.cellData['2']!['1'] = { v: 75, t: 2 };
  await invoke('action', 'sync', {
    docId: docIdA,
    baseRev: fetchedA.rev,
    workbook: editedWbA,
    editedCells: [{ sheetId: sidA, row: 2, col: 1 }],
  });

  const listAfterHuman = revisions.get(`workspace:${docIdA}`) ?? [];
  const humanRev = listAfterHuman[listAfterHuman.length - 1]!;
  assert.equal(humanRev.actor, 'human');
  assert.equal(humanRev.coalesceKey, `human:sync:${docIdA}`);

  // Confirm old single-step `revert` is blocked after human edit
  await assert.rejects(() => invoke('action', 'revert', { docId: docIdA }), /newest un-edited agent batch/);

  // 4. Restore Workbook A to the initial pre-AI revision (skipping past BOTH human edit AND AI edit!)
  const restored = await invoke('action', 'revision_restore', {
    entityId: `sheet:${docIdA}`,
    targetRevId: initialRevA,
  });
  assert.equal(restored.entityId, docIdA);
  assert.equal(restored.restoredToRevId, initialRevA);
  assert.equal(restored.restoredToSeq, 1);
  assert.equal(restored.diskSync, 'synced');
  assert.equal(restored.pluginRev, 4);

  // Verify Workbook A state & locks restored cleanly
  const afterRestoreA = (await invoke('action', 'get', { docId: docIdA })) as {
    rev: number;
    workbook: { sheetOrder: string[]; sheets: Record<string, { cellData: Record<string, Record<string, { v?: unknown }>> }> };
    humanEditedCells: Record<string, unknown>;
  };
  const sheetA = afterRestoreA.workbook.sheets[afterRestoreA.workbook.sheetOrder[0]!]!;
  assert.equal(sheetA.cellData['1']!['1']!.v, 100);
  assert.equal(sheetA.cellData['2']!['1']!.v, 50);
  assert.equal(Object.keys(afterRestoreA.humanEditedCells).length, 0);

  // Verify disk file for Workbook A was cleanly synced back to restored state
  const diskA = JSON.parse(files.get('sheets/budget-a.pisheet')?.text ?? '{}');
  const diskSheetA = diskA.workbook.sheets[diskA.workbook.sheetOrder[0]];
  assert.equal(diskSheetA.cellData['1']['1'].v, 100);
  assert.equal(diskSheetA.cellData['2']['1'].v, 50);

  // Verify forward 'revert' revision was recorded on both docId and file:<path>
  const finalListA = revisions.get(`workspace:${docIdA}`) ?? [];
  assert.equal(finalListA[finalListA.length - 1]!.actor, 'revert');
  assert.equal(finalListA[finalListA.length - 1]!.revertedFromRevId, initialRevA);
  const finalFileListA = revisions.get('workspace:file:sheets/budget-a.pisheet') ?? [];
  assert.equal(finalFileListA[finalFileListA.length - 1]!.actor, 'revert');

  // Verify sibling Workbook B remained completely untouched
  const afterRestoreB = (await invoke('action', 'get', { docId: docIdB })) as {
    rev: number;
    workbook: { sheetOrder: string[]; sheets: Record<string, { cellData: Record<string, Record<string, { v?: unknown }>> }> };
  };
  assert.equal(afterRestoreB.rev, 1);
  const sheetB = afterRestoreB.workbook.sheets[afterRestoreB.workbook.sheetOrder[0]!]!;
  assert.equal(sheetB.cellData['1']!['1']!.v, 999);
  assert.equal((revisions.get(`workspace:${docIdB}`) ?? []).length, 1);

  // 5. Restore to ai1RevId via file:<path> after external disk edit -> diskSync must report 'dirty' and NOT overwrite disk!
  files.set('sheets/budget-a.pisheet', {
    text: '{"external":"modified"}\n',
    hash: createHash('sha256').update('{"external":"modified"}\n').digest('hex'),
  });
  const fileAi1Rev = (revisions.get('workspace:file:sheets/budget-a.pisheet') ?? []).find((r) => r.actor === 'agent');
  assert.ok(fileAi1Rev);
  const dirtyRestore = await invoke('action', 'revision_restore', {
    entityId: 'file:sheets/budget-a.pisheet',
    targetRevId: fileAi1Rev.revId,
  });
  assert.equal(dirtyRestore.diskSync, 'dirty');
  assert.equal(files.get('sheets/budget-a.pisheet')?.text, '{"external":"modified"}\n');
  const readAfterFileRestore = (await invoke('action', 'get', { docId: docIdA })) as {
    workbook: { sheetOrder: string[]; sheets: Record<string, { cellData: Record<string, Record<string, { v?: unknown }>> }> };
  };
  assert.equal(readAfterFileRestore.workbook.sheets[readAfterFileRestore.workbook.sheetOrder[0]!]!.cellData['1']!['1']!.v, 220);

  // 6. Binary .xlsx diskSync + unbound workbook (diskSync: 'none')
  const createdC = await invoke('action', 'create', {
    title: 'Binary Export Test',
    sheets: [{ name: 'Main', rows: [['K', 'V'], ['Alpha', 10]] }],
  });
  const docIdC = String(createdC.docId);
  await invoke('tool', 'patch', {
    docId: docIdC,
    title: 'Set Alpha to 99',
    ops: [{ op: 'set_cells', sheet: 'Main', cells: [{ cell: 'B2', value: 99 }] }],
  });
  const revC1 = (revisions.get(`workspace:${docIdC}`) ?? [])[0]!.revId;
  const unboundRestore = await invoke('action', 'revision_restore', {
    entityId: docIdC,
    targetRevId: revC1,
  });
  assert.equal(unboundRestore.diskSync, 'none');

  // Now save as .xlsx, mutate via AI, restore via revision_restore, and verify binary .xlsx synced cleanly
  await invoke('action', 'save', { docId: docIdC, path: 'sheets/binary-test.xlsx' });
  const preXlsxAiRev = (revisions.get(`workspace:${docIdC}`) ?? []).at(-1)!.revId;
  await invoke('tool', 'patch', {
    docId: docIdC,
    title: 'Change Alpha to 777',
    ops: [{ op: 'set_cells', sheet: 'Main', cells: [{ cell: 'B2', value: 777 }] }],
  });
  const xlsxRestore = await invoke('action', 'revision_restore', {
    entityId: docIdC,
    targetRevId: preXlsxAiRev,
  });
  assert.equal(xlsxRestore.diskSync, 'synced');
  const xlsxDisk = files.get('sheets/binary-test.xlsx');
  assert.ok(xlsxDisk?.base64);
  const parsedXlsx = await importXlsxBuffer(new Uint8Array(Buffer.from(xlsxDisk.base64, 'base64')));
  assert.equal(parsedXlsx.sheets[parsedXlsx.sheetOrder[0]!]!.cellData['1']!['1']!.v, 10);

  // Verify ai1RevId is still addressable (history is forward-only and non-destructive)
  const forwardJump = await invoke('action', 'revision_restore', {
    entityId: docIdA,
    targetRevId: ai1RevId,
  });
  assert.equal(forwardJump.restoredToRevId, ai1RevId);

  await runtime.dispose();
});
