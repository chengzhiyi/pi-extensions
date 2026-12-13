/**
 * Reproducible end-to-end demo for @chengzhiyi/pi-sheets:
 *   Messy local CSV + Markdown notes -> Multi-sheet formula workbook (=SUM) ->
 *   Human cell edit lock -> Agent incremental merge without overwriting human edits ->
 *   Verified local .xlsx / .csv / .pisheet export.
 *
 * Usage: pnpm --filter @chengzhiyi/pi-sheets demo
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ExcelJS from 'exceljs';

const { createRuntime } = await import(new URL('../dist/runtime.js', import.meta.url).href);

const workspaceDir = await mkdtemp(join(tmpdir(), 'pi-sheets-demo-'));

try {
  // 1. Seed messy workspace files: a CSV export + unstructured Markdown expense notes
  await mkdir(join(workspaceDir, 'inbox'), { recursive: true });
  await writeFile(
    join(workspaceDir, 'inbox/cloud-invoices.csv'),
    [
      'Vendor,Category,Qty,Unit Price',
      'Compute Cluster,Infrastructure,3,140',
      'Managed Postgres,Infrastructure,1,95',
      'CDN Edge,Network,2,35',
    ].join('\n') + '\n',
    'utf8',
  );
  await writeFile(
    join(workspaceDir, 'inbox/contractor-notes.md'),
    [
      '# Late February Receipts',
      '- Design QA contractor: 2 sessions @ $110 each (Category: Product)',
      '- Note: Compute Cluster quote was originally $140/unit before human adjustment.',
    ].join('\n') + '\n',
    'utf8',
  );

  // Local filesystem-backed broker matching the hosted v2 broker contract
  const state = new Map();
  const broker = {
    async call(method, input) {
      if (method === 'state.read') return structuredClone(state.get(input.key) ?? null);
      if (method === 'state.compareAndSwap') {
        const prev = state.get(input.key);
        const curRev = prev?.revision ?? 0;
        assert.equal(input.expectedRevision, curRev, `CAS mismatch on ${input.key}`);
        const next = { revision: curRev + 1, schema: input.schema, value: structuredClone(input.value) };
        state.set(input.key, next);
        return structuredClone(next);
      }
      if (method === 'workspace.read') {
        const full = join(workspaceDir, input.path);
        const bytes = await readFile(full);
        const hash = createHash('sha256').update(bytes).digest('hex');
        if (input.encoding === 'base64') return { base64: bytes.toString('base64'), hash };
        return { content: bytes.toString('utf8'), hash };
      }
      if (method === 'workspace.commit') {
        const full = join(workspaceDir, input.path);
        await mkdir(dirname(full), { recursive: true });
        const bytes =
          typeof input.base64 === 'string'
            ? Buffer.from(input.base64, 'base64')
            : Buffer.from(input.content ?? '', 'utf8');
        await writeFile(full, bytes);
        return { path: input.path, hash: createHash('sha256').update(bytes).digest('hex') };
      }
      throw new Error(`Unexpected broker call: ${method}`);
    },
  };

  const scope = { cwd: workspaceDir, workspaceId: 'demo-ws', sessionId: 'demo-session' };
  const runtime = await createRuntime({ pluginId: 'sheets', version: '0.1.0', generation: 1, broker });

  // 2. Agent imports the CSV and adds formulas + a Summary worksheet
  const imported = await runtime.invoke({
    requestId: 'demo-1',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'import_csv',
    input: { path: 'inbox/cloud-invoices.csv', title: 'Monthly Ops Budget', sheetName: 'Expenses' },
  });

  await runtime.invoke({
    requestId: 'demo-2',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'patch',
    input: {
      docId: imported.docId,
      title: 'Add line totals and Summary sheet',
      ops: [
        {
          op: 'set_cells',
          sheet: 'Expenses',
          cells: [
            { cell: 'E1', value: 'Subtotal', style: { bold: true } },
            { cell: 'E2', formula: '=C2*D2' },
            { cell: 'E3', formula: '=C3*D3' },
            { cell: 'E4', formula: '=C4*D4' },
          ],
        },
        {
          op: 'add_sheet',
          name: 'Summary',
          freezeHeaderRow: true,
          rows: [
            ['Metric', 'Amount'],
            ['Total Spend', '=SUM(Expenses!E2:E10)'],
            ['Infrastructure Spend', '=SUMIF(Expenses!B2:B10,"Infrastructure",Expenses!E2:E10)'],
          ],
        },
      ],
    },
  });

  const beforeHuman = await runtime.invoke({
    requestId: 'demo-3',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'read',
    input: { docId: imported.docId, sheet: 'Summary' },
  });
  const initialTotal = beforeHuman.sheets[0].cells.find((c) => c.a1 === 'B2')?.value;
  assert.equal(initialTotal, 585, 'Initial total must be 3*140 + 95 + 2*35 = 585');

  // 3. Human negotiates a discount and edits Compute Cluster unit price (D2) from 140 -> 120
  const docState = await runtime.invoke({
    requestId: 'demo-4',
    generation: 1,
    scope,
    kind: 'action',
    action: 'get',
    input: { docId: imported.docId },
  });
  const editedWorkbook = structuredClone(docState.workbook);
  const expSheetId = editedWorkbook.sheetOrder[0];
  editedWorkbook.sheets[expSheetId].cellData['1']['3'] = { v: 120, t: 2 };

  const syncRes = await runtime.invoke({
    requestId: 'demo-5',
    generation: 1,
    scope,
    kind: 'action',
    action: 'sync',
    input: {
      docId: imported.docId,
      baseRev: docState.rev,
      workbook: editedWorkbook,
      editedCells: [{ sheetId: expSheetId, row: 1, col: 3 }],
    },
  });
  assert.equal(syncRes.newlyLocked.length, 1);

  // 4. Agent reads contractor-notes.md and attempts an incremental patch that BOTH appends
  //    the new Design QA row AND mistakenly tries to rewrite D2 back to 140.
  const notesText = await readFile(join(workspaceDir, 'inbox/contractor-notes.md'), 'utf8');
  assert.match(notesText, /Design QA contractor/);

  const patchRes = await runtime.invoke({
    requestId: 'demo-6',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'patch',
    input: {
      docId: imported.docId,
      title: 'Merge contractor-notes.md',
      ops: [
        {
          op: 'set_cells',
          sheet: 'Expenses',
          cells: [
            { cell: 'D2', value: 140 }, // Conflicts with human-locked D2 (120)
            { cell: 'A5', value: 'Design QA Contractor' },
            { cell: 'B5', value: 'Product' },
            { cell: 'C5', value: 2 },
            { cell: 'D5', value: 110 },
            { cell: 'E5', formula: '=C5*D5' },
          ],
        },
      ],
    },
  });

  assert.equal(patchRes.status, 'proposal_pending');
  assert.equal(patchRes.applied, false);
  assert.equal(patchRes.conflicts.length, 1);
  assert.equal(patchRes.conflicts[0].a1, 'D2');

  // 5. Human chooses "Apply non-conflicting changes" so D2 stays 120 while row 5 merges cleanly
  const resolveRes = await runtime.invoke({
    requestId: 'demo-7',
    generation: 1,
    scope,
    kind: 'action',
    action: 'resolve_proposal',
    input: { docId: imported.docId, proposalId: patchRes.proposalId, mode: 'non_conflicting' },
  });
  assert.equal(resolveRes.status, 'applied_non_conflicting');

  // 6. Export to .xlsx, .csv, and .pisheet and independently verify the .xlsx file with ExcelJS
  const xlsxExport = await runtime.invoke({
    requestId: 'demo-8',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'export_tool',
    input: { docId: imported.docId, path: 'sheets/monthly-ops-budget.xlsx' },
  });
  const csvExport = await runtime.invoke({
    requestId: 'demo-9',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'export_tool',
    input: { docId: imported.docId, path: 'sheets/monthly-ops-budget.csv', sheet: 'Expenses' },
  });
  const piSheetExport = await runtime.invoke({
    requestId: 'demo-10',
    generation: 1,
    scope,
    kind: 'tool',
    action: 'export_tool',
    input: { docId: imported.docId, path: 'sheets/monthly-ops-budget.pisheet' },
  });

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(join(workspaceDir, xlsxExport.path));
  const expWs = wb.getWorksheet('Expenses');
  const sumWs = wb.getWorksheet('Summary');
  assert.equal(expWs.getCell('D2').value, 120, 'Human-edited D2 must remain 120 in exported XLSX');
  assert.equal(expWs.getCell('A5').value, 'Design QA Contractor');
  assert.equal(sumWs.getCell('B2').value.result, 745, 'Total Spend must equal 3*120 + 95 + 70 + 220 = 745');
  assert.equal(sumWs.getCell('B3').value.result, 455, 'Infrastructure Spend must equal 3*120 + 95 = 455');

  await runtime.dispose();

  console.log(
    JSON.stringify(
      {
        demo: 'passed',
        docId: imported.docId,
        initialTotal,
        lockedCell: syncRes.newlyLocked[0],
        blockedConflict: {
          cell: patchRes.conflicts[0].a1,
          humanValue: patchRes.conflicts[0].current.value,
          agentProposed: patchRes.conflicts[0].proposed.value,
        },
        finalTotalSpend: sumWs.getCell('B2').value.result,
        finalInfrastructureSpend: sumWs.getCell('B3').value.result,
        exports: [xlsxExport.path, csvExport.path, piSheetExport.path],
      },
      null,
      2,
    ),
  );
} finally {
  await rm(workspaceDir, { recursive: true, force: true });
}
