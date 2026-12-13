/**
 * Bidirectional XLSX <-> Univer SheetWorkbookData conversion built on open-source ExcelJS (MIT).
 * Preserves multiple worksheets, formulas + cached results, basic styles, column widths, and frozen headers.
 */
import ExcelJS from 'exceljs';
import type {
  SheetCellData,
  SheetStyleData,
  SheetWorkbookData,
  SheetWorksheetData,
} from '../contract/types.ts';
import { parseRange } from './a1.ts';
import { recalculateWorkbook } from './formula.ts';
import { makeSheetId, sanitizeSheetName } from './model.ts';

function normalizeArgbToHex(argb?: string): string | undefined {
  if (!argb || typeof argb !== 'string') return undefined;
  const cleaned = argb.trim().replace(/^#/, '');
  if (cleaned.length === 8) return `#${cleaned.slice(2).toUpperCase()}`;
  if (cleaned.length === 6) return `#${cleaned.toUpperCase()}`;
  return undefined;
}

function hexToArgb(hex?: string): string | undefined {
  if (!hex || typeof hex !== 'string') return undefined;
  const cleaned = hex.trim().replace(/^#/, '');
  if (cleaned.length === 6) return `FF${cleaned.toUpperCase()}`;
  if (cleaned.length === 8) return cleaned.toUpperCase();
  return undefined;
}

function excelBorderStyleToUniver(side?: Partial<ExcelJS.Border>) {
  if (!side || !side.style) return undefined;
  const s = side.style === 'medium' || side.style === 'thick' ? 8 : side.style === 'dashed' || side.style === 'dotted' ? 3 : 1;
  const rgb = normalizeArgbToHex(side.color?.argb) ?? '#CBD5E1';
  return { s, cl: { rgb } };
}

function excelCellStyleToUniver(cell: ExcelJS.Cell): SheetStyleData | undefined {
  const style: SheetStyleData = {};
  if (cell.font) {
    if (cell.font.bold) style.bl = 1;
    if (cell.font.italic) style.it = 1;
    if (typeof cell.font.size === 'number') style.fs = cell.font.size;
    const rgb = normalizeArgbToHex(cell.font.color?.argb);
    if (rgb) style.cl = { rgb };
  }
  if (cell.fill && cell.fill.type === 'pattern' && cell.fill.pattern === 'solid') {
    const rgb = normalizeArgbToHex(cell.fill.fgColor?.argb);
    if (rgb) style.bg = { rgb };
  }
  if (cell.alignment) {
    if (cell.alignment.horizontal === 'left') style.ht = 1;
    else if (cell.alignment.horizontal === 'center') style.ht = 2;
    else if (cell.alignment.horizontal === 'right') style.ht = 3;
    if (cell.alignment.vertical === 'top') style.vt = 1;
    else if (cell.alignment.vertical === 'middle') style.vt = 2;
    else if (cell.alignment.vertical === 'bottom') style.vt = 3;
    if (cell.alignment.wrapText) style.tb = 3;
  }
  if (cell.border) {
    const bd: NonNullable<SheetStyleData['bd']> = {};
    const t = excelBorderStyleToUniver(cell.border.top);
    const r = excelBorderStyleToUniver(cell.border.right);
    const b = excelBorderStyleToUniver(cell.border.bottom);
    const l = excelBorderStyleToUniver(cell.border.left);
    if (t) bd.t = t;
    if (r) bd.r = r;
    if (b) bd.b = b;
    if (l) bd.l = l;
    if (Object.keys(bd).length > 0) style.bd = bd;
  }
  if (typeof cell.numFmt === 'string' && cell.numFmt && cell.numFmt !== 'General') {
    style.n = { pattern: cell.numFmt };
  }
  return Object.keys(style).length > 0 ? style : undefined;
}

function toExcelBorderSide(side?: { s?: number; cl?: { rgb?: string } }): Partial<ExcelJS.Border> | undefined {
  if (!side) return undefined;
  const style: ExcelJS.BorderStyle = side.s === 8 ? 'medium' : side.s === 3 ? 'dashed' : 'thin';
  const argb = hexToArgb(side.cl?.rgb);
  return argb ? { style, color: { argb } } : { style };
}

function applyUniverStyleToExcelCell(
  cell: ExcelJS.Cell,
  styleRef: string | SheetStyleData | null | undefined,
  workbookStyles: Record<string, SheetStyleData>,
): void {
  const style = typeof styleRef === 'string' ? workbookStyles[styleRef] : styleRef;
  if (!style || typeof style !== 'object') return;

  const font: Partial<ExcelJS.Font> = {};
  if (style.bl === 1) font.bold = true;
  if (style.it === 1) font.italic = true;
  if (typeof style.fs === 'number') font.size = style.fs;
  if (style.cl?.rgb) {
    const argb = hexToArgb(style.cl.rgb);
    if (argb) font.color = { argb };
  }
  if (Object.keys(font).length > 0) cell.font = font;

  if (style.bg?.rgb) {
    const argb = hexToArgb(style.bg.rgb);
    if (argb) {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
    }
  }

  const alignment: Partial<ExcelJS.Alignment> = {};
  if (style.ht === 1) alignment.horizontal = 'left';
  else if (style.ht === 2) alignment.horizontal = 'center';
  else if (style.ht === 3) alignment.horizontal = 'right';
  if (style.vt === 1) alignment.vertical = 'top';
  else if (style.vt === 2) alignment.vertical = 'middle';
  else if (style.vt === 3) alignment.vertical = 'bottom';
  if (style.tb === 3) alignment.wrapText = true;
  if (Object.keys(alignment).length > 0) cell.alignment = alignment;

  if (style.bd) {
    const border: Partial<ExcelJS.Borders> = {};
    const t = toExcelBorderSide(style.bd.t);
    const r = toExcelBorderSide(style.bd.r);
    const b = toExcelBorderSide(style.bd.b);
    const l = toExcelBorderSide(style.bd.l);
    if (t) border.top = t;
    if (r) border.right = r;
    if (b) border.bottom = b;
    if (l) border.left = l;
    if (Object.keys(border).length > 0) cell.border = border;
  }

  if (style.n?.pattern) cell.numFmt = style.n.pattern;
}

/** Import an XLSX byte buffer into a Univer SheetWorkbookData snapshot. */
export async function importXlsxBuffer(
  bytes: Uint8Array,
  title = 'Imported Workbook',
): Promise<SheetWorkbookData> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(bytes) as unknown as ArrayBuffer);

  const usedIds = new Set<string>();
  const usedNames = new Set<string>();
  const sheetOrder: string[] = [];
  const sheets: Record<string, SheetWorksheetData> = {};

  wb.worksheets.forEach((ws, idx) => {
    const sheetId = makeSheetId(idx, usedIds);
    const name = sanitizeSheetName(ws.name || `Sheet${idx + 1}`, usedNames);
    const cellData: SheetWorksheetData['cellData'] = {};
    const columnData: Record<string, { w?: number }> = {};
    const rowData: Record<string, { h?: number }> = {};

    ws.columns.forEach((col, cIdx) => {
      if (typeof col.width === 'number' && Number.isFinite(col.width) && col.width > 0) {
        columnData[String(cIdx)] = { w: Math.round(col.width * 8) };
      }
    });

    let maxRow = 0;
    let maxCol = 0;

    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      const rIdx = rowNumber - 1;
      maxRow = Math.max(maxRow, rIdx);
      if (typeof row.height === 'number' && Number.isFinite(row.height) && row.height > 0) {
        rowData[String(rIdx)] = { h: Math.round(row.height / 0.75) };
      }
      const rowMap: Record<string, SheetCellData> = {};

      row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
        const cIdx = colNumber - 1;
        maxCol = Math.max(maxCol, cIdx);
        const rawVal = cell.value;
        const out: SheetCellData = {};

        if (rawVal === null || rawVal === undefined) return;

        if (typeof rawVal === 'object' && 'formula' in rawVal && typeof rawVal.formula === 'string') {
          const f = rawVal.formula.trim();
          out.f = f.startsWith('=') ? f : `=${f}`;
          const res = (rawVal as ExcelJS.CellFormulaValue).result;
          if (typeof res === 'number') {
            out.v = res;
            out.t = 2;
          } else if (typeof res === 'boolean') {
            out.v = res ? 1 : 0;
            out.t = 3;
          } else if (typeof res === 'string') {
            out.v = res;
            out.t = 1;
          } else if (res instanceof Date) {
            out.v = res.toISOString().slice(0, 10);
            out.t = 1;
          } else {
            out.v = null;
          }
        } else if (typeof rawVal === 'object' && 'richText' in rawVal && Array.isArray(rawVal.richText)) {
          out.v = rawVal.richText.map((part) => part.text).join('');
          out.t = 1;
        } else if (typeof rawVal === 'object' && 'text' in rawVal && typeof rawVal.text === 'string') {
          out.v = rawVal.text;
          out.t = 1;
        } else if (rawVal instanceof Date) {
          out.v = rawVal.toISOString().slice(0, 10);
          out.t = 1;
        } else if (typeof rawVal === 'number') {
          out.v = rawVal;
          out.t = 2;
        } else if (typeof rawVal === 'boolean') {
          out.v = rawVal ? 1 : 0;
          out.t = 3;
        } else if (typeof rawVal === 'string') {
          out.v = rawVal;
          out.t = 1;
        } else {
          out.v = String(rawVal);
          out.t = 1;
        }

        const style = excelCellStyleToUniver(cell);
        if (style) out.s = style;
        rowMap[String(cIdx)] = out;
      });

      if (Object.keys(rowMap).length > 0) cellData[String(rIdx)] = rowMap;
    });

    const mergeRangesRaw = (ws.model as { merges?: string[] })?.merges ?? [];
    const mergeData = Array.isArray(mergeRangesRaw)
      ? mergeRangesRaw.map((rangeStr) => {
          const p = parseRange(rangeStr);
          return { startRow: p.startRow, endRow: p.endRow, startColumn: p.startCol, endColumn: p.endCol };
        })
      : [];

    const view = ws.views?.[0];
    const freeze =
      view && view.state === 'frozen' && ((view.ySplit ?? 0) > 0 || (view.xSplit ?? 0) > 0)
        ? {
            xSplit: view.xSplit ?? 0,
            ySplit: view.ySplit ?? 0,
            startRow: view.ySplit ?? 0,
            startColumn: view.xSplit ?? 0,
          }
        : undefined;

    sheetOrder.push(sheetId);
    sheets[sheetId] = {
      id: sheetId,
      name,
      rowCount: Math.max(100, maxRow + 20),
      columnCount: Math.max(26, maxCol + 6),
      defaultColumnWidth: 112,
      defaultRowHeight: 26,
      showGridlines: view?.showGridLines === false ? 0 : 1,
      ...(freeze ? { freeze } : {}),
      ...(mergeData.length > 0 ? { mergeData } : {}),
      ...(Object.keys(rowData).length > 0 ? { rowData } : {}),
      cellData,
      columnData,
    };
  });

  if (sheetOrder.length === 0) {
    sheetOrder.push('sheet-1');
    sheets['sheet-1'] = {
      id: 'sheet-1',
      name: 'Sheet1',
      rowCount: 100,
      columnCount: 26,
      defaultColumnWidth: 112,
      defaultRowHeight: 26,
      showGridlines: 1,
      cellData: {},
    };
  }

  return recalculateWorkbook({
    id: `wb-${Date.now().toString(36)}`,
    name: title.trim().slice(0, 120) || 'Imported Workbook',
    appVersion: '0.1.0',
    locale: 'enUS',
    styles: {},
    sheetOrder,
    sheets,
  });
}

/** Export a Univer SheetWorkbookData snapshot to XLSX bytes using ExcelJS. */
export async function exportXlsxBuffer(workbook: SheetWorkbookData): Promise<Uint8Array> {
  const evaluated = recalculateWorkbook(structuredClone(workbook));
  const wb = new ExcelJS.Workbook();
  wb.creator = '@chengzhiyi/pi-sheets';
  wb.created = new Date();
  wb.modified = new Date();

  for (const sheetId of evaluated.sheetOrder) {
    const src = evaluated.sheets[sheetId];
    if (!src) continue;
    const ws = wb.addWorksheet(src.name.slice(0, 31) || 'Sheet', {
      ...(src.tabColor ? { properties: { tabColor: { argb: hexToArgb(src.tabColor) } } } : {}),
      views: [
        {
          ...(src.freeze && (src.freeze.xSplit > 0 || src.freeze.ySplit > 0)
            ? { state: 'frozen' as const, xSplit: src.freeze.xSplit, ySplit: src.freeze.ySplit }
            : {}),
          showGridLines: src.showGridlines !== 0,
        },
      ],
    });

    if (src.rowData) {
      for (const [rKey, rowDef] of Object.entries(src.rowData)) {
        const rowIdx = Number.parseInt(rKey, 10);
        if (Number.isInteger(rowIdx) && rowIdx >= 0 && typeof rowDef?.h === 'number' && rowDef.h > 0) {
          ws.getRow(rowIdx + 1).height = Math.max(10, Math.round(rowDef.h * 0.75 * 10) / 10);
        }
      }
    }

    if (Array.isArray(src.mergeData)) {
      for (const m of src.mergeData) {
        try {
          ws.mergeCells(m.startRow + 1, m.startColumn + 1, m.endRow + 1, m.endColumn + 1);
        } catch {
          // Ignore invalid or overlapping merge ranges during export
        }
      }
    }

    if (src.columnData) {
      for (const [cKey, colDef] of Object.entries(src.columnData)) {
        const colIdx = Number.parseInt(cKey, 10);
        if (Number.isInteger(colIdx) && colIdx >= 0 && typeof colDef?.w === 'number' && colDef.w > 0) {
          ws.getColumn(colIdx + 1).width = Math.max(6, Math.round((colDef.w / 8) * 10) / 10);
        }
      }
    }

    for (const [rKey, rowObj] of Object.entries(src.cellData ?? {})) {
      const rIdx = Number.parseInt(rKey, 10);
      if (!Number.isInteger(rIdx) || rIdx < 0 || !rowObj) continue;
      for (const [cKey, cellData] of Object.entries(rowObj)) {
        const cIdx = Number.parseInt(cKey, 10);
        if (!Number.isInteger(cIdx) || cIdx < 0 || !cellData) continue;
        const excelCell = ws.getCell(rIdx + 1, cIdx + 1);

        if (typeof cellData.f === 'string' && cellData.f.trim().startsWith('=')) {
          const formulaExpr = cellData.f.trim().slice(1);
          const cached =
            cellData.t === 3
              ? cellData.v === 1 || cellData.v === true
              : cellData.v !== null && cellData.v !== undefined
                ? cellData.v
                : undefined;
          excelCell.value =
            cached !== undefined
              ? { formula: formulaExpr, result: cached }
              : { formula: formulaExpr };
        } else if (cellData.t === 3) {
          excelCell.value = cellData.v === 1 || cellData.v === true;
        } else if (cellData.v !== null && cellData.v !== undefined) {
          excelCell.value = cellData.v;
        }

        applyUniverStyleToExcelCell(excelCell, cellData.s, evaluated.styles ?? {});
      }
    }
  }

  const buffer = await wb.xlsx.writeBuffer();
  return new Uint8Array(buffer as ArrayBuffer);
}
