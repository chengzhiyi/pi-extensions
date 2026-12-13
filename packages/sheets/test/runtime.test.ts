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
