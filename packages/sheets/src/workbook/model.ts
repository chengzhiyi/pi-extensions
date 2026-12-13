/**
 * Univer IWorkbookData model helpers, human-edit lock tracking, and conflict-aware patching.
 */
import type {
  BorderSideInput,
  CellChangePreview,
  CellConflictDiff,
  CellInput,
  CellSnapshotSummary,
  CellStyleInput,
  HumanLockMap,
  SheetBorderStyleData,
  SheetCellData,
  SheetPatchOp,
  SheetSeedInput,
  SheetStyleData,
  SheetUiExtensions,
  SheetWorkbookData,
  SheetWorksheetData,
} from '../contract/types.ts';
import { cellLockKey, coordToA1, expandRange, letterToCol, MAX_COLS, MAX_ROWS, parseA1, parseRange } from './a1.ts';
import { recalculateWorkbook } from './formula.ts';

const DEFAULT_ROW_COUNT = 100;
const DEFAULT_COL_COUNT = 26;

export function makeSheetId(index: number, existing: Set<string>): string {
  let n = index + 1;
  while (existing.has(`sheet-${n}`)) n += 1;
  const id = `sheet-${n}`;
  existing.add(id);
  return id;
}

export function sanitizeSheetName(name: string, existingNames: Set<string>): string {
  const cleaned = String(name || 'Sheet1')
    .replace(/[\\/?*[\]:]/g, ' ')
    .trim()
    .slice(0, 31) || 'Sheet1';
  if (!existingNames.has(cleaned.toLowerCase())) {
    existingNames.add(cleaned.toLowerCase());
    return cleaned;
  }
  let suffix = 2;
  while (suffix < 1000) {
    const candidate = `${cleaned.slice(0, Math.max(1, 30 - String(suffix).length))}-${suffix}`;
    if (!existingNames.has(candidate.toLowerCase())) {
      existingNames.add(candidate.toLowerCase());
      return candidate;
    }
    suffix += 1;
  }
  return `${cleaned.slice(0, 24)}-${Date.now().toString(36).slice(-4)}`;
}

function toBorderSide(side?: BorderSideInput): SheetBorderStyleData | undefined {
  if (!side) return undefined;
  if (typeof side === 'string') {
    return /^#[0-9a-fA-F]{6}$/.test(side) ? { s: 1, cl: { rgb: side } } : undefined;
  }
  const s = side.style === 'medium' ? 8 : side.style === 'dashed' ? 3 : 1;
  const color = typeof side.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(side.color) ? side.color : '#CBD5E1';
  return { s, cl: { rgb: color } };
}

export function toStyleData(style?: CellStyleInput): SheetStyleData | undefined {
  if (!style) return undefined;
  const out: SheetStyleData = {};
  if (style.bold !== undefined) out.bl = style.bold ? 1 : 0;
  if (style.italic !== undefined) out.it = style.italic ? 1 : 0;
  if (typeof style.fontSize === 'number' && style.fontSize >= 6 && style.fontSize <= 144) {
    out.fs = style.fontSize;
  }
  if (typeof style.fontColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(style.fontColor)) {
    out.cl = { rgb: style.fontColor };
  }
  if (typeof style.bgColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(style.bgColor)) {
    out.bg = { rgb: style.bgColor };
  }
  if (style.align === 'left') out.ht = 1;
  else if (style.align === 'center') out.ht = 2;
  else if (style.align === 'right') out.ht = 3;
  if (style.verticalAlign === 'top') out.vt = 1;
  else if (style.verticalAlign === 'middle') out.vt = 2;
  else if (style.verticalAlign === 'bottom') out.vt = 3;
  if (style.wrap) out.tb = 3;
  if (typeof style.numberFormat === 'string' && style.numberFormat.trim()) {
    out.n = { pattern: style.numberFormat.trim().slice(0, 64) };
  }
  if (style.borders) {
    const bd: NonNullable<SheetStyleData['bd']> = {};
    const allSide = toBorderSide(style.borders.all);
    const t = toBorderSide(style.borders.top) ?? allSide;
    const r = toBorderSide(style.borders.right) ?? allSide;
    const b = toBorderSide(style.borders.bottom) ?? allSide;
    const l = toBorderSide(style.borders.left) ?? allSide;
    if (t) bd.t = t;
    if (r) bd.r = r;
    if (b) bd.b = b;
    if (l) bd.l = l;
    if (Object.keys(bd).length > 0) out.bd = bd;
  }
  return Object.keys(out).length ? out : undefined;
}

export function toSheetCellData(
  input: string | number | boolean | null | undefined | CellInput,
): SheetCellData | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'string') {
    if (input === '') return null;
    if (input.startsWith('=') && input.length > 1) return { f: input, v: null };
    return { v: input, t: 1 };
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return { v: String(input), t: 1 };
    return { v: input, t: 2 };
  }
  if (typeof input === 'boolean') {
    return { v: input ? 1 : 0, t: 3 };
  }
  if (typeof input === 'object') {
    const cell: SheetCellData = {};
    const style = toStyleData(input.style);
    if (style) cell.s = style;
    if (typeof input.formula === 'string' && input.formula.trim()) {
      const f = input.formula.trim();
      cell.f = f.startsWith('=') ? f : `=${f}`;
      cell.v = input.value !== undefined ? input.value : null;
      return cell;
    }
    const val = input.value;
    if (val === null || val === undefined || val === '') {
      return style ? cell : null;
    }
    if (typeof val === 'string') {
      if (val.startsWith('=') && val.length > 1) {
        cell.f = val;
        cell.v = null;
      } else {
        cell.v = val;
        cell.t = 1;
      }
    } else if (typeof val === 'number') {
      cell.v = Number.isFinite(val) ? val : String(val);
      cell.t = Number.isFinite(val) ? 2 : 1;
    } else if (typeof val === 'boolean') {
      cell.v = val ? 1 : 0;
      cell.t = 3;
    }
    return cell;
  }
  return null;
}

export function cellSummary(cell: SheetCellData | null | undefined): CellSnapshotSummary {
  if (!cell) return { value: null, formula: null };
  const formula = typeof cell.f === 'string' && cell.f.trim() ? cell.f.trim() : null;
  let value: string | number | boolean | null = null;
  if (cell.t === 3) {
    value = cell.v === 1 || cell.v === true;
  } else if (typeof cell.v === 'string' || typeof cell.v === 'number' || typeof cell.v === 'boolean') {
    value = cell.v;
  }
  return { value, formula };
}

export function cellsSemanticallyEqual(
  a: SheetCellData | null | undefined,
  b: SheetCellData | null | undefined,
): boolean {
  const sa = cellSummary(a);
  const sb = cellSummary(b);
  if (sa.formula || sb.formula) {
    return sa.formula === sb.formula;
  }
  return sa.value === sb.value;
}

function setCellOnSheet(sheet: SheetWorksheetData, row: number, col: number, cell: SheetCellData | null): void {
  if (row < 0 || row >= MAX_ROWS || col < 0 || col >= MAX_COLS) {
    throw new Error(`Cell (${row}, ${col}) out of supported bounds`);
  }
  if (row + 1 > sheet.rowCount) sheet.rowCount = Math.min(MAX_ROWS, Math.max(sheet.rowCount, row + 20));
  if (col + 1 > sheet.columnCount) sheet.columnCount = Math.min(MAX_COLS, Math.max(sheet.columnCount, col + 5));

  const rKey = String(row);
  const cKey = String(col);
  if (!cell) {
    if (sheet.cellData[rKey]) {
      delete sheet.cellData[rKey][cKey];
      if (Object.keys(sheet.cellData[rKey]).length === 0) delete sheet.cellData[rKey];
    }
    return;
  }
  if (!sheet.cellData[rKey]) sheet.cellData[rKey] = {};
  sheet.cellData[rKey][cKey] = cell;
}

function applySheetUiExtensions(sheet: SheetWorksheetData, ext: SheetUiExtensions) {
  const prev = (sheet.custom?.piSystem as SheetUiExtensions | undefined) ?? {};
  const next: SheetUiExtensions = {
    ...(ext.dropdowns !== undefined ? { dropdowns: ext.dropdowns } : prev.dropdowns ? { dropdowns: prev.dropdowns } : {}),
    ...(ext.dataBars !== undefined ? { dataBars: ext.dataBars } : prev.dataBars ? { dataBars: prev.dataBars } : {}),
    ...(ext.filters !== undefined ? { filters: ext.filters } : prev.filters ? { filters: prev.filters } : {}),
    ...(ext.hyperlinks !== undefined ? { hyperlinks: ext.hyperlinks } : prev.hyperlinks ? { hyperlinks: prev.hyperlinks } : {}),
  };
  if (Object.keys(next).length > 0) {
    sheet.custom = { ...(sheet.custom ?? {}), piSystem: next };
  }
}

export function createWorksheetFromSeed(
  seed: SheetSeedInput,
  id: string,
  existingNames: Set<string>,
): SheetWorksheetData {
  const name = sanitizeSheetName(seed.name || 'Sheet1', existingNames);
  const sheet: SheetWorksheetData = {
    id,
    name,
    rowCount: DEFAULT_ROW_COUNT,
    columnCount: DEFAULT_COL_COUNT,
    defaultColumnWidth: 112,
    defaultRowHeight: 26,
    showGridlines: seed.showGridlines === false ? 0 : 1,
    cellData: {},
    columnData: {},
    rowData: {},
  };

  if (seed.tabColor && /^#[0-9a-fA-F]{6}$/.test(seed.tabColor)) {
    sheet.tabColor = seed.tabColor;
  }
  if (seed.showHeaders === false) {
    sheet.rowHeader = { width: 46, hidden: 1 };
    sheet.columnHeader = { height: 20, hidden: 1 };
  }

  if (Array.isArray(seed.rows)) {
    seed.rows.forEach((row, rIdx) => {
      if (!Array.isArray(row)) return;
      row.forEach((rawCell, cIdx) => {
        const cell = toSheetCellData(rawCell);
        if (cell) setCellOnSheet(sheet, rIdx, cIdx, cell);
      });
    });
  }

  if (seed.cells && typeof seed.cells === 'object') {
    for (const [ref, rawCell] of Object.entries(seed.cells)) {
      const { row, col } = parseA1(ref);
      const cell = toSheetCellData(rawCell);
      setCellOnSheet(sheet, row, col, cell);
    }
  }

  if (seed.columnWidths && typeof seed.columnWidths === 'object') {
    for (const [colKey, width] of Object.entries(seed.columnWidths)) {
      if (typeof width !== 'number' || !Number.isFinite(width) || width < 8 || width > 1200) continue;
      const col = /^\d+$/.test(colKey) ? Number.parseInt(colKey, 10) : letterToCol(colKey);
      if (col >= 0 && col < MAX_COLS) {
        sheet.columnData![String(col)] = { w: Math.round(width) };
      }
    }
  }

  if (seed.rowHeights && typeof seed.rowHeights === 'object') {
    for (const [rowKey, height] of Object.entries(seed.rowHeights)) {
      if (typeof height !== 'number' || !Number.isFinite(height) || height < 12 || height > 400) continue;
      const rowNum = Number.parseInt(rowKey, 10);
      if (Number.isInteger(rowNum) && rowNum >= 1 && rowNum <= MAX_ROWS) {
        sheet.rowData![String(rowNum - 1)] = { h: Math.round(height) };
      }
    }
  }

  if (Array.isArray(seed.merges) && seed.merges.length > 0) {
    sheet.mergeData = seed.merges.map((r) => {
      const p = parseRange(r);
      return { startRow: p.startRow, endRow: p.endRow, startColumn: p.startCol, endColumn: p.endCol };
    });
  }

  if (seed.freezeHeaderRow) {
    sheet.freeze = { xSplit: 0, ySplit: 1, startRow: 1, startColumn: 0 };
  }

  applySheetUiExtensions(sheet, {
    dropdowns: seed.dropdowns,
    dataBars: seed.dataBars,
    filters: seed.filters,
    hyperlinks: seed.hyperlinks,
  });

  return sheet;
}

export function createWorkbookData(
  title: string,
  seeds: SheetSeedInput[] = [],
  id = `wb-${Date.now().toString(36)}`,
): SheetWorkbookData {
  const effectiveSeeds = seeds.length > 0 ? seeds : [{ name: 'Sheet1', rows: [] }];
  const usedIds = new Set<string>();
  const usedNames = new Set<string>();
  const sheetOrder: string[] = [];
  const sheets: Record<string, SheetWorksheetData> = {};

  effectiveSeeds.forEach((seed, idx) => {
    const sheetId = makeSheetId(idx, usedIds);
    const ws = createWorksheetFromSeed(seed, sheetId, usedNames);
    sheetOrder.push(sheetId);
    sheets[sheetId] = ws;
  });

  const workbook: SheetWorkbookData = {
    id,
    name: title.trim().slice(0, 120) || 'Untitled Workbook',
    appVersion: '0.1.0',
    locale: 'enUS',
    styles: {},
    sheetOrder,
    sheets,
  };
  return recalculateWorkbook(workbook);
}

export function normalizeWorkbookData(raw: unknown, fallbackTitle = 'Untitled Workbook'): SheetWorkbookData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createWorkbookData(fallbackTitle);
  }
  const obj = raw as Partial<SheetWorkbookData>;
  const sheetsInput = obj.sheets && typeof obj.sheets === 'object' ? obj.sheets : {};
  const rawOrder = Array.isArray(obj.sheetOrder) && obj.sheetOrder.length > 0
    ? obj.sheetOrder.filter((id): id is string => typeof id === 'string' && !!sheetsInput[id])
    : Object.keys(sheetsInput);

  if (rawOrder.length === 0) {
    return createWorkbookData(typeof obj.name === 'string' ? obj.name : fallbackTitle);
  }

  const sheets: Record<string, SheetWorksheetData> = {};
  const sheetOrder: string[] = [];
  for (const sheetId of rawOrder) {
    const src = sheetsInput[sheetId];
    if (!src || typeof src !== 'object') continue;
    const cellData: SheetWorksheetData['cellData'] = {};
    if (src.cellData && typeof src.cellData === 'object') {
      for (const [rKey, rowObj] of Object.entries(src.cellData)) {
        if (!rowObj || typeof rowObj !== 'object') continue;
        const cleanRow: Record<string, SheetCellData> = {};
        for (const [cKey, cell] of Object.entries(rowObj)) {
          if (!cell || typeof cell !== 'object') continue;
          const cleanCell: SheetCellData = {};
          if (cell.v !== undefined) cleanCell.v = cell.v;
          if (cell.t !== undefined) cleanCell.t = cell.t;
          if (typeof cell.f === 'string' && cell.f.trim()) cleanCell.f = cell.f;
          if (typeof cell.si === 'string') cleanCell.si = cell.si;
          if (cell.s !== undefined && cell.s !== null) cleanCell.s = structuredClone(cell.s);
          if (cell.custom !== undefined) cleanCell.custom = structuredClone(cell.custom);
          if (Object.keys(cleanCell).length > 0) cleanRow[cKey] = cleanCell;
        }
        if (Object.keys(cleanRow).length > 0) cellData[rKey] = cleanRow;
      }
    }
    sheetOrder.push(sheetId);
    sheets[sheetId] = {
      id: sheetId,
      name: typeof src.name === 'string' && src.name.trim() ? src.name.trim() : sheetId,
      rowCount: Number.isInteger(src.rowCount) && src.rowCount > 0 ? Math.min(MAX_ROWS, src.rowCount) : DEFAULT_ROW_COUNT,
      columnCount: Number.isInteger(src.columnCount) && src.columnCount > 0 ? Math.min(MAX_COLS, src.columnCount) : DEFAULT_COL_COUNT,
      defaultColumnWidth: src.defaultColumnWidth ?? 112,
      defaultRowHeight: src.defaultRowHeight ?? 26,
      showGridlines: src.showGridlines ?? 1,
      ...(src.tabColor ? { tabColor: src.tabColor } : {}),
      ...(src.hidden !== undefined ? { hidden: src.hidden } : {}),
      ...(src.freeze ? { freeze: structuredClone(src.freeze) } : {}),
      ...(Array.isArray(src.mergeData) ? { mergeData: structuredClone(src.mergeData) } : {}),
      ...(src.columnData ? { columnData: structuredClone(src.columnData) } : {}),
      ...(src.rowData ? { rowData: structuredClone(src.rowData) } : {}),
      ...(src.rowHeader ? { rowHeader: structuredClone(src.rowHeader) } : {}),
      ...(src.columnHeader ? { columnHeader: structuredClone(src.columnHeader) } : {}),
      ...(src.custom ? { custom: structuredClone(src.custom) } : {}),
      cellData,
    };
  }

  const normalized: SheetWorkbookData = {
    id: typeof obj.id === 'string' && obj.id.trim() ? obj.id : `wb-${Date.now().toString(36)}`,
    name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 120) : fallbackTitle,
    appVersion: typeof obj.appVersion === 'string' ? obj.appVersion : '0.1.0',
    locale: typeof obj.locale === 'string' ? obj.locale : 'enUS',
    styles: obj.styles && typeof obj.styles === 'object' ? structuredClone(obj.styles) : {},
    sheetOrder,
    sheets,
    ...(Array.isArray(obj.resources) ? { resources: structuredClone(obj.resources) } : {}),
    ...(obj.custom ? { custom: structuredClone(obj.custom) } : {}),
  };
  return recalculateWorkbook(normalized);
}

export function findWorksheet(workbook: SheetWorkbookData, sheetRef: string): SheetWorksheetData | null {
  if (!sheetRef) {
    const first = workbook.sheetOrder[0];
    return first ? workbook.sheets[first] ?? null : null;
  }
  if (workbook.sheets[sheetRef]) return workbook.sheets[sheetRef];
  const lower = sheetRef.trim().toLowerCase();
  for (const id of workbook.sheetOrder) {
    const ws = workbook.sheets[id];
    if (ws && ws.name.toLowerCase() === lower) return ws;
  }
  return null;
}

export function getNextAppendRow(sheet: SheetWorksheetData): number {
  const rows = Object.keys(sheet.cellData ?? {})
    .map((k) => Number.parseInt(k, 10))
    .filter((n) => Number.isInteger(n) && n >= 0 && Object.keys(sheet.cellData[String(n)] ?? {}).length > 0);
  return rows.length === 0 ? 0 : Math.max(...rows) + 1;
}

/**
 * Diff previous and next workbook snapshots after a human edit in the UI.
 * Any cell whose raw value or formula changed is recorded in the human lock map.
 * Formula cells whose formula string stayed identical (only cached `v` recalculated) are NOT locked.
 */
export function recordHumanEdits(
  prevWorkbook: SheetWorkbookData,
  nextWorkbook: SheetWorkbookData,
  existingLocks: HumanLockMap,
  explicitTargets: Array<{ sheetId: string; row: number; col: number }> = [],
  editedAt = new Date().toISOString(),
): { locks: HumanLockMap; newlyLocked: string[] } {
  const locks: HumanLockMap = structuredClone(existingLocks);
  const newlyLocked: string[] = [];

  const markCell = (sheet: SheetWorksheetData, row: number, col: number) => {
    const key = cellLockKey(sheet.id, row, col);
    const cell = sheet.cellData?.[String(row)]?.[String(col)];
    const summary = cellSummary(cell);
    if (!locks[key]) newlyLocked.push(key);
    locks[key] = {
      sheetId: sheet.id,
      sheetName: sheet.name,
      row,
      col,
      a1: coordToA1(row, col),
      editedAt,
      value: summary.value,
      formula: summary.formula,
    };
  };

  for (const sheetId of nextWorkbook.sheetOrder) {
    const nextSheet = nextWorkbook.sheets[sheetId];
    if (!nextSheet) continue;
    const prevSheet = prevWorkbook.sheets[sheetId];

    // Update sheetName on existing locks if the human renamed the sheet
    for (const lock of Object.values(locks)) {
      if (lock.sheetId === sheetId) lock.sheetName = nextSheet.name;
    }

    const rowSet = new Set<string>([
      ...Object.keys(prevSheet?.cellData ?? {}),
      ...Object.keys(nextSheet.cellData ?? {}),
    ]);
    for (const rKey of rowSet) {
      const row = Number.parseInt(rKey, 10);
      if (!Number.isInteger(row) || row < 0) continue;
      const prevRow = prevSheet?.cellData?.[rKey] ?? {};
      const nextRow = nextSheet.cellData?.[rKey] ?? {};
      const colSet = new Set<string>([...Object.keys(prevRow), ...Object.keys(nextRow)]);
      for (const cKey of colSet) {
        const col = Number.parseInt(cKey, 10);
        if (!Number.isInteger(col) || col < 0) continue;
        if (!cellsSemanticallyEqual(prevRow[cKey], nextRow[cKey])) {
          markCell(nextSheet, row, col);
        }
      }
    }
  }

  for (const target of explicitTargets) {
    const sheet = nextWorkbook.sheets[target.sheetId];
    if (sheet && Number.isInteger(target.row) && Number.isInteger(target.col) && target.row >= 0 && target.col >= 0) {
      markCell(sheet, target.row, target.col);
    }
  }

  return { locks, newlyLocked };
}

export interface PatchAnalysis {
  conflicts: CellConflictDiff[];
  safeOps: SheetPatchOp[];
  nonConflictingPreview: CellChangePreview[];
  totalTargetCells: number;
}

/**
 * Analyze a batch of Agent patch ops against the workbook and humanEditedCells lock map.
 * Separates conflicting writes (which target human-edited cells) from safe non-conflicting ops.
 */
export function analyzePatch(
  workbook: SheetWorkbookData,
  ops: SheetPatchOp[],
  humanEditedCells: HumanLockMap,
): PatchAnalysis {
  const conflicts: CellConflictDiff[] = [];
  const safeOps: SheetPatchOp[] = [];
  const nonConflictingPreview: CellChangePreview[] = [];
  let totalTargetCells = 0;

  // Track virtual append cursors per sheet across multiple append_rows ops in the same patch
  const appendCursor = new Map<string, number>();
  // Track sheets created earlier in this same patch so later ops in the batch can target them
  const virtualSheets = new Map<string, string>(); // lower name -> virtual id

  for (const op of ops) {
    switch (op.op) {
      case 'add_sheet': {
        virtualSheets.set(op.name.trim().toLowerCase(), `virtual:${op.name.trim()}`);
        safeOps.push(structuredClone(op));
        const rowCount = op.rows?.reduce((n, r) => n + r.length, 0) ?? 0;
        const cellCount = op.cells ? Object.keys(op.cells).length : 0;
        totalTargetCells += rowCount + cellCount;
        break;
      }
      case 'rename_sheet': {
        const sheet = findWorksheet(workbook, op.sheet);
        if (!sheet) throw new Error(`Unknown sheet: ${op.sheet}`);
        safeOps.push(structuredClone(op));
        break;
      }
      case 'set_column_widths':
      case 'set_row_heights':
      case 'merge_cells':
      case 'set_sheet_view': {
        const sheet = findWorksheet(workbook, op.sheet);
        if (!sheet && !virtualSheets.has(op.sheet.trim().toLowerCase())) {
          throw new Error(`Unknown sheet: ${op.sheet}`);
        }
        safeOps.push(structuredClone(op));
        break;
      }
      case 'set_workbook_view': {
        safeOps.push(structuredClone(op));
        break;
      }
      case 'delete_sheet': {
        const sheet = findWorksheet(workbook, op.sheet);
        if (!sheet) throw new Error(`Unknown sheet: ${op.sheet}`);
        const lockedOnSheet = Object.values(humanEditedCells).filter((l) => l.sheetId === sheet.id);
        if (lockedOnSheet.length > 0) {
          for (const lock of lockedOnSheet) {
            const existingCell = sheet.cellData?.[String(lock.row)]?.[String(lock.col)];
            conflicts.push({
              key: cellLockKey(sheet.id, lock.row, lock.col),
              sheetId: sheet.id,
              sheetName: sheet.name,
              row: lock.row,
              col: lock.col,
              a1: lock.a1,
              current: cellSummary(existingCell),
              proposed: { value: null, formula: null },
              reason: 'human_edited_sheet',
            });
          }
        } else {
          safeOps.push(structuredClone(op));
        }
        break;
      }
      case 'set_cells': {
        const sheet = findWorksheet(workbook, op.sheet);
        if (!sheet) {
          if (virtualSheets.has(op.sheet.trim().toLowerCase())) {
            safeOps.push(structuredClone(op));
            totalTargetCells += op.cells.length;
            break;
          }
          throw new Error(`Unknown sheet: ${op.sheet}`);
        }
        const safeCells: typeof op.cells = [];
        for (const entry of op.cells) {
          const { row, col } = parseA1(entry.cell);
          const a1 = coordToA1(row, col);
          const key = cellLockKey(sheet.id, row, col);
          const existingCell = sheet.cellData?.[String(row)]?.[String(col)];
          const proposedCell = toSheetCellData({
            value: entry.value,
            formula: entry.formula,
            style: entry.style,
          });
          totalTargetCells += 1;
          if (humanEditedCells[key] && !cellsSemanticallyEqual(existingCell, proposedCell)) {
            conflicts.push({
              key,
              sheetId: sheet.id,
              sheetName: sheet.name,
              row,
              col,
              a1,
              current: cellSummary(existingCell),
              proposed: cellSummary(proposedCell),
              reason: 'human_edited_cell',
            });
          } else {
            safeCells.push(structuredClone(entry));
            if (!cellsSemanticallyEqual(existingCell, proposedCell)) {
              nonConflictingPreview.push({
                key,
                sheetId: sheet.id,
                sheetName: sheet.name,
                a1,
                before: cellSummary(existingCell),
                after: cellSummary(proposedCell),
              });
            }
          }
        }
        if (safeCells.length > 0) {
          safeOps.push({ op: 'set_cells', sheet: op.sheet, cells: safeCells });
        }
        break;
      }
      case 'append_rows': {
        const sheet = findWorksheet(workbook, op.sheet);
        if (!sheet) {
          if (virtualSheets.has(op.sheet.trim().toLowerCase())) {
            safeOps.push(structuredClone(op));
            totalTargetCells += op.rows.reduce((n, r) => n + r.length, 0);
            break;
          }
          throw new Error(`Unknown sheet: ${op.sheet}`);
        }
        let nextRow = appendCursor.get(sheet.id) ?? getNextAppendRow(sheet);
        const safeRows: typeof op.rows = [];
        for (const rowVals of op.rows) {
          const rowIndex = nextRow;
          nextRow += 1;
          let rowHasConflict = false;
          rowVals.forEach((rawCell, colIndex) => {
            const key = cellLockKey(sheet.id, rowIndex, colIndex);
            const proposedCell = toSheetCellData(rawCell);
            totalTargetCells += 1;
            if (humanEditedCells[key]) {
              const existingCell = sheet.cellData?.[String(rowIndex)]?.[String(colIndex)];
              if (!cellsSemanticallyEqual(existingCell, proposedCell)) {
                rowHasConflict = true;
                conflicts.push({
                  key,
                  sheetId: sheet.id,
                  sheetName: sheet.name,
                  row: rowIndex,
                  col: colIndex,
                  a1: coordToA1(rowIndex, colIndex),
                  current: cellSummary(existingCell),
                  proposed: cellSummary(proposedCell),
                  reason: 'human_edited_cell',
                });
              }
            } else if (proposedCell) {
              nonConflictingPreview.push({
                key,
                sheetId: sheet.id,
                sheetName: sheet.name,
                a1: coordToA1(rowIndex, colIndex),
                before: { value: null, formula: null },
                after: cellSummary(proposedCell),
              });
            }
          });
          if (!rowHasConflict) safeRows.push(structuredClone(rowVals));
        }
        appendCursor.set(sheet.id, nextRow);
        if (safeRows.length > 0) {
          safeOps.push({ op: 'append_rows', sheet: op.sheet, rows: safeRows });
        }
        break;
      }
      case 'clear_range': {
        const sheet = findWorksheet(workbook, op.sheet);
        if (!sheet) throw new Error(`Unknown sheet: ${op.sheet}`);
        const coords = expandRange(parseRange(op.range));
        const safeClears: Array<{ cell: string; value: null }> = [];
        for (const { row, col } of coords) {
          const a1 = coordToA1(row, col);
          const key = cellLockKey(sheet.id, row, col);
          const existingCell = sheet.cellData?.[String(row)]?.[String(col)];
          totalTargetCells += 1;
          if (!existingCell) continue;
          if (humanEditedCells[key]) {
            conflicts.push({
              key,
              sheetId: sheet.id,
              sheetName: sheet.name,
              row,
              col,
              a1,
              current: cellSummary(existingCell),
              proposed: { value: null, formula: null },
              reason: 'human_edited_cell',
            });
          } else {
            safeClears.push({ cell: a1, value: null });
            nonConflictingPreview.push({
              key,
              sheetId: sheet.id,
              sheetName: sheet.name,
              a1,
              before: cellSummary(existingCell),
              after: { value: null, formula: null },
            });
          }
        }
        if (safeClears.length > 0) {
          safeOps.push({ op: 'set_cells', sheet: op.sheet, cells: safeClears });
        }
        break;
      }
    }
  }

  return { conflicts, safeOps, nonConflictingPreview, totalTargetCells };
}

/** Apply validated patch ops to a cloned workbook and recalculate all formulas. */
export function applyPatchOps(workbook: SheetWorkbookData, ops: SheetPatchOp[]): SheetWorkbookData {
  const next = structuredClone(workbook);
  const usedIds = new Set(next.sheetOrder);
  const usedNames = new Set(next.sheetOrder.map((id) => (next.sheets[id]?.name ?? '').toLowerCase()));

  for (const op of ops) {
    switch (op.op) {
      case 'add_sheet': {
        const sheetId = makeSheetId(next.sheetOrder.length, usedIds);
        const ws = createWorksheetFromSeed(
          {
            name: op.name,
            rows: op.rows,
            cells: op.cells,
            columnWidths: op.columnWidths,
            rowHeights: op.rowHeights,
            merges: op.merges,
            freezeHeaderRow: op.freezeHeaderRow,
            showGridlines: op.showGridlines,
            showHeaders: op.showHeaders,
            tabColor: op.tabColor,
            dropdowns: op.dropdowns,
            dataBars: op.dataBars,
            filters: op.filters,
            hyperlinks: op.hyperlinks,
          },
          sheetId,
          usedNames,
        );
        next.sheetOrder.push(sheetId);
        next.sheets[sheetId] = ws;
        break;
      }
      case 'rename_sheet': {
        const sheet = findWorksheet(next, op.sheet);
        if (!sheet) throw new Error(`Unknown sheet: ${op.sheet}`);
        usedNames.delete(sheet.name.toLowerCase());
        sheet.name = sanitizeSheetName(op.newName, usedNames);
        break;
      }
      case 'delete_sheet': {
        const sheet = findWorksheet(next, op.sheet);
        if (!sheet) throw new Error(`Unknown sheet: ${op.sheet}`);
        if (next.sheetOrder.length <= 1) {
          throw new Error('Cannot delete the only worksheet in the workbook');
        }
        usedNames.delete(sheet.name.toLowerCase());
        next.sheetOrder = next.sheetOrder.filter((id) => id !== sheet.id);
        delete next.sheets[sheet.id];
        break;
      }
      case 'set_cells': {
        const sheet = findWorksheet(next, op.sheet);
        if (!sheet) throw new Error(`Unknown sheet: ${op.sheet}`);
        for (const entry of op.cells) {
          const { row, col } = parseA1(entry.cell);
          const cell = toSheetCellData({
            value: entry.value,
            formula: entry.formula,
            style: entry.style,
          });
          setCellOnSheet(sheet, row, col, cell);
        }
        break;
      }
      case 'append_rows': {
        const sheet = findWorksheet(next, op.sheet);
        if (!sheet) throw new Error(`Unknown sheet: ${op.sheet}`);
        let rowIdx = getNextAppendRow(sheet);
        for (const rowVals of op.rows) {
          rowVals.forEach((rawCell, colIdx) => {
            const cell = toSheetCellData(rawCell);
            if (cell) setCellOnSheet(sheet, rowIdx, colIdx, cell);
          });
          rowIdx += 1;
        }
        break;
      }
      case 'clear_range': {
        const sheet = findWorksheet(next, op.sheet);
        if (!sheet) throw new Error(`Unknown sheet: ${op.sheet}`);
        const coords = expandRange(parseRange(op.range));
        for (const { row, col } of coords) {
          setCellOnSheet(sheet, row, col, null);
        }
        break;
      }
      case 'set_column_widths': {
        const sheet = findWorksheet(next, op.sheet);
        if (!sheet) throw new Error(`Unknown sheet: ${op.sheet}`);
        sheet.columnData ??= {};
        for (const [colKey, width] of Object.entries(op.widths)) {
          if (typeof width !== 'number' || !Number.isFinite(width) || width < 8 || width > 1200) continue;
          const col = /^\d+$/.test(colKey) ? Number.parseInt(colKey, 10) : letterToCol(colKey);
          if (col >= 0 && col < MAX_COLS) {
            sheet.columnData[String(col)] = { ...(sheet.columnData[String(col)] ?? {}), w: Math.round(width) };
          }
        }
        break;
      }
      case 'set_row_heights': {
        const sheet = findWorksheet(next, op.sheet);
        if (!sheet) throw new Error(`Unknown sheet: ${op.sheet}`);
        sheet.rowData ??= {};
        for (const [rowKey, height] of Object.entries(op.heights)) {
          if (typeof height !== 'number' || !Number.isFinite(height) || height < 12 || height > 400) continue;
          const rowNum = Number.parseInt(rowKey, 10);
          if (Number.isInteger(rowNum) && rowNum >= 1 && rowNum <= MAX_ROWS) {
            sheet.rowData[String(rowNum - 1)] = { ...(sheet.rowData[String(rowNum - 1)] ?? {}), h: Math.round(height) };
          }
        }
        break;
      }
      case 'merge_cells': {
        const sheet = findWorksheet(next, op.sheet);
        if (!sheet) throw new Error(`Unknown sheet: ${op.sheet}`);
        const parsed = op.ranges.map((r) => {
          const p = parseRange(r);
          return { startRow: p.startRow, endRow: p.endRow, startColumn: p.startCol, endColumn: p.endCol };
        });
        sheet.mergeData = [...(sheet.mergeData ?? []), ...parsed];
        break;
      }
      case 'set_sheet_view': {
        const sheet = findWorksheet(next, op.sheet);
        if (!sheet) throw new Error(`Unknown sheet: ${op.sheet}`);
        if (typeof op.showGridlines === 'boolean') sheet.showGridlines = op.showGridlines ? 1 : 0;
        if (typeof op.showHeaders === 'boolean') {
          sheet.rowHeader = { width: 46, hidden: op.showHeaders ? 0 : 1 };
          sheet.columnHeader = { height: 20, hidden: op.showHeaders ? 0 : 1 };
        }
        if (typeof op.tabColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(op.tabColor)) {
          sheet.tabColor = op.tabColor;
        }
        if (typeof op.freezeHeaderRow === 'boolean') {
          if (op.freezeHeaderRow) sheet.freeze = { xSplit: 0, ySplit: 1, startRow: 1, startColumn: 0 };
          else delete sheet.freeze;
        }
        applySheetUiExtensions(sheet, {
          dropdowns: op.dropdowns,
          dataBars: op.dataBars,
          filters: op.filters,
          hyperlinks: op.hyperlinks,
        });
        break;
      }
      case 'set_workbook_view': {
        next.custom = { ...(next.custom ?? {}), viewMode: op.viewMode };
        break;
      }
    }
  }

  return recalculateWorkbook(next);
}

export interface SheetReadView {
  id: string;
  name: string;
  usedRows: number;
  usedCols: number;
  truncated: boolean;
  lockedCells: string[];
  cells: Array<{
    a1: string;
    row: number;
    col: number;
    value: string | number | boolean | null;
    formula: string | null;
    locked: boolean;
  }>;
  rows: Array<Array<string | number | boolean | null>>;
}

export function readWorksheetView(
  sheet: SheetWorksheetData,
  humanEditedCells: HumanLockMap,
  options: { range?: string; maxRows?: number } = {},
): SheetReadView {
  const maxRows = Math.min(Math.max(1, options.maxRows ?? 200), 1000);
  const rowKeys = Object.keys(sheet.cellData ?? {})
    .map((k) => Number.parseInt(k, 10))
    .filter((n) => Number.isInteger(n) && n >= 0)
    .sort((a, b) => a - b);

  const usedRows = rowKeys.length ? rowKeys[rowKeys.length - 1] + 1 : 0;
  let usedCols = 0;
  for (const r of rowKeys) {
    for (const cKey of Object.keys(sheet.cellData[String(r)] ?? {})) {
      const c = Number.parseInt(cKey, 10);
      if (Number.isInteger(c)) usedCols = Math.max(usedCols, c + 1);
    }
  }

  let startRow = 0;
  let endRow = Math.min(Math.max(0, usedRows - 1), maxRows - 1);
  let startCol = 0;
  let endCol = Math.max(0, usedCols - 1);
  let truncated = usedRows > maxRows;

  if (options.range) {
    const parsed = parseRange(options.range);
    startRow = parsed.startRow;
    endRow = Math.min(parsed.endRow, parsed.startRow + maxRows - 1);
    startCol = parsed.startCol;
    endCol = parsed.endCol;
    truncated = parsed.endRow > endRow;
  }

  const cells: SheetReadView['cells'] = [];
  const rows: SheetReadView['rows'] = [];
  const lockedCells = Object.values(humanEditedCells)
    .filter((l) => l.sheetId === sheet.id)
    .map((l) => l.a1)
    .sort();

  if (usedRows > 0 || options.range) {
    for (let r = startRow; r <= endRow; r += 1) {
      const rowObj = sheet.cellData[String(r)] ?? {};
      const rowOut: Array<string | number | boolean | null> = [];
      for (let c = startCol; c <= endCol; c += 1) {
        const cell = rowObj[String(c)];
        const summary = cellSummary(cell);
        rowOut.push(summary.value);
        if (cell) {
          const a1 = coordToA1(r, c);
          cells.push({
            a1,
            row: r,
            col: c,
            value: summary.value,
            formula: summary.formula,
            locked: !!humanEditedCells[cellLockKey(sheet.id, r, c)],
          });
        }
      }
      rows.push(rowOut);
    }
  }

  return {
    id: sheet.id,
    name: sheet.name,
    usedRows,
    usedCols,
    truncated,
    lockedCells,
    cells,
    rows,
  };
}
