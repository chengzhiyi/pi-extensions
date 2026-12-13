/** Shared contract types for @chengzhiyi/pi-sheets (Univer IWorkbookData-compatible). */

export type CellValueType = 1 | 2 | 3 | 4; // 1: string, 2: number, 3: boolean (0|1), 4: force text

export interface SheetColorStyle {
  rgb?: string;
}

export interface SheetBorderStyleData {
  s?: number;
  cl?: SheetColorStyle;
}

export interface SheetBorderData {
  t?: SheetBorderStyleData;
  r?: SheetBorderStyleData;
  b?: SheetBorderStyleData;
  l?: SheetBorderStyleData;
}

export interface SheetStyleData {
  ff?: string;
  fs?: number;
  it?: 0 | 1;
  bl?: 0 | 1;
  ul?: { s?: 0 | 1 };
  bg?: SheetColorStyle;
  cl?: SheetColorStyle;
  bd?: SheetBorderData;
  ht?: 0 | 1 | 2 | 3; // 1 left, 2 center, 3 right
  vt?: 0 | 1 | 2 | 3; // 1 top, 2 middle, 3 bottom
  tb?: 1 | 2 | 3; // 1 overflow, 2 clip, 3 wrap
  n?: { pattern: string };
}

export interface SheetCellData {
  v?: string | number | boolean | null;
  t?: CellValueType;
  f?: string | null;
  si?: string | null;
  s?: string | SheetStyleData | null;
  custom?: Record<string, unknown>;
}

export type SheetCellMatrix = Record<string, Record<string, SheetCellData>>;

export interface SheetColumnData {
  w?: number;
  hd?: 0 | 1;
}

export interface SheetRowData {
  h?: number;
  hd?: 0 | 1;
}

export interface SheetMergeRange {
  startRow: number;
  endRow: number;
  startColumn: number;
  endColumn: number;
}

export interface SheetWorksheetData {
  id: string;
  name: string;
  tabColor?: string;
  hidden?: 0 | 1;
  rowCount: number;
  columnCount: number;
  defaultColumnWidth?: number;
  defaultRowHeight?: number;
  freeze?: {
    xSplit: number;
    ySplit: number;
    startRow: number;
    startColumn: number;
  };
  mergeData?: SheetMergeRange[];
  cellData: SheetCellMatrix;
  rowData?: Record<string, SheetRowData>;
  columnData?: Record<string, SheetColumnData>;
  showGridlines?: 0 | 1;
  rightToLeft?: 0 | 1;
}

export interface SheetWorkbookData {
  id: string;
  name: string;
  appVersion: string;
  locale: string;
  styles: Record<string, SheetStyleData>;
  sheetOrder: string[];
  sheets: Record<string, SheetWorksheetData>;
  resources?: Array<{ name: string; data: string }>;
}

export interface CellStyleInput {
  bold?: boolean;
  italic?: boolean;
  fontSize?: number;
  fontColor?: string;
  bgColor?: string;
  align?: 'left' | 'center' | 'right';
  wrap?: boolean;
  numberFormat?: string;
}

export interface CellInput {
  value?: string | number | boolean | null;
  formula?: string | null;
  style?: CellStyleInput;
}

export interface SheetSeedInput {
  name: string;
  rows?: Array<Array<string | number | boolean | null | CellInput>>;
  cells?: Record<string, string | number | boolean | null | CellInput>;
  columnWidths?: Record<string, number>;
  freezeHeaderRow?: boolean;
}

export interface CellSetEntry {
  cell: string; // A1 notation, e.g. "B2"
  value?: string | number | boolean | null;
  formula?: string | null;
  style?: CellStyleInput;
}

export type SheetPatchOp =
  | {
      op: 'set_cells';
      sheet: string;
      cells: CellSetEntry[];
    }
  | {
      op: 'append_rows';
      sheet: string;
      rows: Array<Array<string | number | boolean | null | CellInput>>;
    }
  | {
      op: 'clear_range';
      sheet: string;
      range: string; // A1 or A1:D10
    }
  | {
      op: 'add_sheet';
      name: string;
      rows?: Array<Array<string | number | boolean | null | CellInput>>;
      cells?: Record<string, string | number | boolean | null | CellInput>;
      columnWidths?: Record<string, number>;
      freezeHeaderRow?: boolean;
    }
  | {
      op: 'rename_sheet';
      sheet: string;
      newName: string;
    }
  | {
      op: 'delete_sheet';
      sheet: string;
    }
  | {
      op: 'set_column_widths';
      sheet: string;
      widths: Record<string, number>;
    };

export interface HumanCellLock {
  sheetId: string;
  sheetName: string;
  row: number;
  col: number;
  a1: string;
  editedAt: string;
  value: string | number | boolean | null;
  formula: string | null;
}

export type HumanLockMap = Record<string, HumanCellLock>; // key: `${sheetId}!${a1}`

export interface CellSnapshotSummary {
  value: string | number | boolean | null;
  formula: string | null;
}

export interface CellConflictDiff {
  key: string; // `${sheetId}!${a1}`
  sheetId: string;
  sheetName: string;
  row: number;
  col: number;
  a1: string;
  current: CellSnapshotSummary;
  proposed: CellSnapshotSummary;
  reason: 'human_edited_cell' | 'human_edited_sheet';
}

export interface CellChangePreview {
  key: string;
  sheetId: string;
  sheetName: string;
  a1: string;
  before: CellSnapshotSummary;
  after: CellSnapshotSummary;
}

export interface PatchProposal {
  id: string;
  title: string;
  createdAt: string;
  baseRev: number;
  status: 'pending' | 'applied_non_conflicting' | 'applied_all' | 'rejected';
  ops: SheetPatchOp[];
  safeOps: SheetPatchOp[];
  conflicts: CellConflictDiff[];
  nonConflictingPreview: CellChangePreview[];
  resolvedAt?: string;
}

export interface WorkbookBatchRecord {
  kind: 'agent' | 'human' | 'revert' | 'import';
  title: string;
  appliedRev: number;
  at: string;
  before?: SheetWorkbookData;
  reverted?: boolean;
}

export interface WorkbookRecord {
  schema: number;
  docId: string;
  title: string;
  rev: number;
  workbook: SheetWorkbookData;
  humanEditedCells: HumanLockMap;
  proposals: PatchProposal[];
  batches: WorkbookBatchRecord[];
  path: string | null;
  diskHash: string | null;
  savedRev: number | null;
}

export interface WorkbookSummary {
  docId: string;
  title: string;
  rev: number;
  sheetNames: string[];
  humanEditedCount: number;
  pendingProposals: number;
  path: string | null;
  saved: boolean;
}
