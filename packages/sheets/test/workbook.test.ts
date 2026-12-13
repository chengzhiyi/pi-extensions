import assert from 'node:assert/strict';
import test from 'node:test';
import { cellLockKey, colToLetter, coordToA1, letterToCol, parseA1, parseRange } from '../src/workbook/a1.ts';
import { csvStringToCell, parseCsv, worksheetToCsv } from '../src/workbook/csv.ts';
import { recalculateWorkbook } from '../src/workbook/formula.ts';
import { analyzePatch, applyPatchOps, createWorkbookData, recordHumanEdits } from '../src/workbook/model.ts';
import { exportXlsxBuffer, importXlsxBuffer } from '../src/workbook/xlsx.ts';

test('A1 coordinate helpers convert columns, cells, and ranges accurately', () => {
  assert.equal(colToLetter(0), 'A');
  assert.equal(colToLetter(25), 'Z');
  assert.equal(colToLetter(26), 'AA');
  assert.equal(letterToCol('A'), 0);
  assert.equal(letterToCol('AA'), 26);
  assert.equal(coordToA1(0, 0), 'A1');
  assert.equal(coordToA1(9, 27), 'AB10');
  assert.deepEqual(parseA1('$C$5'), { row: 4, col: 2 });
  assert.deepEqual(parseRange('D5:B2'), { startRow: 1, startCol: 1, endRow: 4, endCol: 3 });
  assert.throws(() => parseA1('invalid'));
});

test('formula evaluator computes arithmetic, ranges, cross-sheet refs, and guards cycles', () => {
  const wb = createWorkbookData('Formula Test', [
    {
      name: 'Sales',
      rows: [
        ['Region', 'Qty', 'Price', 'Total'],
        ['North', 3, 25, '=B2*C2'],
        ['South', 4, 40, '=B3*C3'],
        ['North', 2, 50, '=B4*C4'],
        ['Sum', '=SUM(B2:B4)', '=AVERAGE(C2:C4)', '=SUM(D2:D4)'],
        ['NorthSum', '=SUMIF(A2:A4,"North",D2:D4)', '=IF(D5>300,"High","Low")', '=ROUND(D5/3,2)'],
      ],
    },
    {
      name: 'Summary',
      rows: [
        ['Grand Total', '=Sales!D5'],
        ['DivZero', '=10/0'],
        ['CycleA', '=B3'],
      ],
      cells: {
        B3: '=A3',
        A3: '=B3',
      },
    },
  ]);

  const sales = wb.sheets[wb.sheetOrder[0]];
  assert.equal(sales.cellData['1']['3'].v, 75);
  assert.equal(sales.cellData['2']['3'].v, 160);
  assert.equal(sales.cellData['3']['3'].v, 100);
  assert.equal(sales.cellData['4']['1'].v, 9);
  assert.equal(sales.cellData['4']['3'].v, 335);
  assert.equal(sales.cellData['5']['1'].v, 175);
  assert.equal(sales.cellData['5']['2'].v, 'High');
  assert.equal(sales.cellData['5']['3'].v, 111.67);

  const summary = wb.sheets[wb.sheetOrder[1]];
  assert.equal(summary.cellData['0']['1'].v, 335);
  assert.equal(summary.cellData['1']['1'].v, '#DIV/0!');
  assert.equal(summary.cellData['2']['0'].v, '#REF!');
});

test('CSV parser and serializer handle BOM, quotes, commas, formulas, and leading zeros', () => {
  const raw = '\uFEFFName,Code,Amount,Note\r\n"Acme, Inc.",0042,125.5,"Line 1\nLine ""2"""\r\nTotal,,=SUM(C2:C2),TRUE\r\n';
  const rows = parseCsv(raw);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], ['Name', 'Code', 'Amount', 'Note']);
  assert.equal(rows[1][0], 'Acme, Inc.');
  assert.equal(rows[1][1], '0042');
  assert.equal(rows[1][3], 'Line 1\nLine "2"');

  assert.deepEqual(csvStringToCell('0042'), { v: '0042', t: 1 });
  assert.deepEqual(csvStringToCell('125.5'), { v: 125.5, t: 2 });
  assert.deepEqual(csvStringToCell('TRUE'), { v: 1, t: 3 });
  assert.deepEqual(csvStringToCell('=SUM(C2:C2)'), { f: '=SUM(C2:C2)', v: null });

  const wb = createWorkbookData('CSV Roundtrip', [
    {
      name: 'Data',
      rows: [
        ['Name', 'Amount'],
        ['Acme, Inc.', 125.5],
        ['Total', '=SUM(B2:B2)'],
      ],
    },
  ]);
  const csvOut = worksheetToCsv(wb.sheets[wb.sheetOrder[0]]);
  assert.match(csvOut, /"Acme, Inc\.",125\.5/);
  assert.match(csvOut, /Total,125\.5/);
});

test('XLSX export and import round-trip preserves multiple sheets, formulas, cached results, and styles', async () => {
  const wb = createWorkbookData('Monthly Ledger', [
    {
      name: 'Expenses',
      freezeHeaderRow: true,
      columnWidths: { A: 180, B: 120 },
      rows: [
        [
          { value: 'Category', style: { bold: true, bgColor: '#E2E8F0' } },
          { value: 'Amount', style: { bold: true, align: 'right' } },
        ],
        ['Hosting', 240],
        ['Software', 160],
        ['Total', { formula: '=SUM(B2:B3)', style: { bold: true, numberFormat: '#,##0.00' } }],
      ],
    },
    {
      name: 'Meta',
      rows: [['Owner', 'Finance']],
    },
  ]);

  const bytes = await exportXlsxBuffer(wb);
  assert.ok(bytes.length > 500, 'XLSX buffer must be non-empty');
  // XLSX files are ZIP archives starting with PK\x03\x04
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);

  const imported = await importXlsxBuffer(bytes, 'Reloaded');
  assert.equal(imported.sheetOrder.length, 2);
  const exp = imported.sheets[imported.sheetOrder[0]];
  assert.equal(exp.name, 'Expenses');
  assert.equal(exp.freeze?.ySplit, 1);
  assert.equal(exp.cellData['1']['1'].v, 240);
  assert.equal(exp.cellData['3']['1'].f, '=SUM(B2:B3)');
  assert.equal(exp.cellData['3']['1'].v, 400);
});

test('human edit tracking locks edited cells without locking formula recalcs, and conflict analysis partitions safe ops', () => {
  const base = createWorkbookData('Pricing', [
    {
      name: 'Items',
      rows: [
        ['Item', 'Qty', 'Price', 'Total'],
        ['Widget', 2, 100, '=B2*C2'],
        ['Gadget', 3, 50, '=B3*C3'],
      ],
    },
  ]);
  const sheetId = base.sheetOrder[0];

  // Simulate human editing C2 from 100 -> 125 and recalculating D2 from 200 -> 250
  const edited = structuredClone(base);
  edited.sheets[sheetId].cellData['1']['2'] = { v: 125, t: 2 };
  recalculateWorkbook(edited);

  const { locks, newlyLocked } = recordHumanEdits(base, edited, {});
  assert.deepEqual(newlyLocked, [cellLockKey(sheetId, 1, 2)]);
  assert.ok(locks[cellLockKey(sheetId, 1, 2)], 'C2 must be locked');
  assert.equal(locks[cellLockKey(sheetId, 1, 3)], undefined, 'Formula cell D2 should not be locked by recalc alone');

  const analysis = analyzePatch(
    edited,
    [
      {
        op: 'set_cells',
        sheet: 'Items',
        cells: [
          { cell: 'C2', value: 90 }, // conflict with human edit!
          { cell: 'C3', value: 60 }, // safe
        ],
      },
      {
        op: 'append_rows',
        sheet: 'Items',
        rows: [['Cable', 5, 10, '=B4*C4']],
      },
    ],
    locks,
  );

  assert.equal(analysis.conflicts.length, 1);
  assert.equal(analysis.conflicts[0].a1, 'C2');
  assert.equal(analysis.conflicts[0].current.value, 125);
  assert.equal(analysis.conflicts[0].proposed.value, 90);
  assert.equal(analysis.safeOps.length, 2);

  const merged = applyPatchOps(edited, analysis.safeOps);
  const ws = merged.sheets[sheetId];
  assert.equal(ws.cellData['1']['2'].v, 125, 'Human-edited C2 preserved');
  assert.equal(ws.cellData['2']['2'].v, 60, 'Safe update C3 applied');
  assert.equal(ws.cellData['2']['3'].v, 180, 'Formula D3 recalculated');
  assert.equal(ws.cellData['3']['3'].v, 50, 'Appended row formula D4 calculated');
});

test('system-UI layout props, SUMIFS/COUNTIFS/AVERAGEIFS/REPT formulas, and XLSX merges/borders round-trip cleanly', async () => {
  const wb = createWorkbookData('ERP System', [
    {
      name: 'Dashboard',
      showGridlines: false,
      showHeaders: false,
      tabColor: '#0F172A',
      merges: ['A1:D1'],
      rowHeights: { '1': 44, '2': 30 },
      rows: [
        [
          {
            value: 'Mini ERP Cockpit',
            style: {
              bold: true,
              fontSize: 15,
              bgColor: '#0F172A',
              fontColor: '#FFFFFF',
              verticalAlign: 'middle',
              borders: { all: '#CBD5E1' },
            },
          },
        ],
        [
          '=SUMIFS(Orders!C2:C5,Orders!A2:A5,"East",Orders!B2:B5,"Paid")',
          '=COUNTIFS(Orders!A2:A5,"East",Orders!B2:B5,"Paid")',
          '=AVERAGEIFS(Orders!C2:C5,Orders!A2:A5,"East",Orders!B2:B5,"Paid")',
          '=REPT("#",4)',
        ],
      ],
    },
    {
      name: 'Orders',
      rows: [
        ['Region', 'Status', 'Total'],
        ['East', 'Paid', 100],
        ['East', 'Paid', 200],
        ['East', 'Pending', 400],
        ['West', 'Paid', 500],
      ],
    },
  ]);

  const dash = wb.sheets[wb.sheetOrder[0]];
  assert.equal(dash.showGridlines, 0);
  assert.equal(dash.rowHeader?.hidden, 1);
  assert.equal(dash.columnHeader?.hidden, 1);
  assert.equal(dash.rowData?.['0']?.h, 44);
  assert.deepEqual(dash.mergeData?.[0], { startRow: 0, endRow: 0, startColumn: 0, endColumn: 3 });
  assert.equal(dash.cellData['1']['0'].v, 300);
  assert.equal(dash.cellData['1']['1'].v, 2);
  assert.equal(dash.cellData['1']['2'].v, 150);
  assert.equal(dash.cellData['1']['3'].v, '####');

  const bytes = await exportXlsxBuffer(wb);
  const reimported = await importXlsxBuffer(bytes);
  const rd = reimported.sheets[reimported.sheetOrder[0]];
  assert.equal(rd.showGridlines, 0);
  assert.equal(rd.mergeData?.length, 1);
  assert.ok((rd.rowData?.['0']?.h ?? 0) >= 40);
  assert.deepEqual((rd.cellData['0']['0'].s as { bd?: unknown })?.bd !== undefined, true);

  const patched = applyPatchOps(wb, [
    { op: 'set_workbook_view', viewMode: 'app' },
    { op: 'set_sheet_view', sheet: 'Orders', filters: ['A1:C5'] },
    { op: 'set_row_heights', sheet: 'Orders', heights: { '1': 34 } },
    { op: 'merge_cells', sheet: 'Orders', ranges: ['A6:B6'] },
  ]);
  assert.equal(patched.custom?.viewMode, 'app');
  assert.equal(patched.sheets[patched.sheetOrder[1]].rowData?.['0']?.h, 34);
  assert.equal(patched.sheets[patched.sheetOrder[1]].mergeData?.length, 1);
});
