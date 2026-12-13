/** A1 coordinate and range helpers (0-based row/col <-> Excel A1 notation). */

export interface CellCoord {
  row: number;
  col: number;
}

export interface CellRange {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

export const MAX_ROWS = 10_000;
export const MAX_COLS = 256;

const A1_RE = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,5})$/;
const COL_RE = /^([A-Za-z]{1,3})$/;

/** Convert 0-based column index to Excel column letters (0 -> A, 25 -> Z, 26 -> AA). */
export function colToLetter(col: number): string {
  if (!Number.isInteger(col) || col < 0) {
    throw new Error(`Invalid column index: ${col}`);
  }
  let n = col + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** Convert Excel column letters to 0-based column index (A -> 0, AA -> 26). */
export function letterToCol(letters: string): number {
  const m = COL_RE.exec(letters.trim());
  if (!m) throw new Error(`Invalid column label: ${letters}`);
  const upper = m[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < upper.length; i += 1) {
    col = col * 26 + (upper.charCodeAt(i) - 64);
  }
  return col - 1;
}

/** Convert 0-based row and col to A1 string (0, 0 -> "A1"). */
export function coordToA1(row: number, col: number): string {
  if (!Number.isInteger(row) || row < 0 || !Number.isInteger(col) || col < 0) {
    throw new Error(`Invalid cell coordinates: (${row}, ${col})`);
  }
  return `${colToLetter(col)}${row + 1}`;
}

/** Parse A1 string ("B3" or "$B$3") into 0-based { row, col }. */
export function parseA1(ref: string): CellCoord {
  const m = A1_RE.exec(ref.trim());
  if (!m) throw new Error(`Invalid A1 cell reference: ${ref}`);
  const col = letterToCol(m[1]);
  const row = Number.parseInt(m[2], 10) - 1;
  if (row < 0 || row >= MAX_ROWS || col < 0 || col >= MAX_COLS) {
    throw new Error(`Cell reference out of bounds: ${ref}`);
  }
  return { row, col };
}

/** Parse an A1 range ("A1:C10") or single cell ("B2") into a normalized CellRange. */
export function parseRange(rangeRef: string): CellRange {
  const trimmed = rangeRef.trim();
  const parts = trimmed.split(':');
  if (parts.length === 1) {
    const c = parseA1(parts[0]);
    return { startRow: c.row, startCol: c.col, endRow: c.row, endCol: c.col };
  }
  if (parts.length === 2) {
    const a = parseA1(parts[0]);
    const b = parseA1(parts[1]);
    return {
      startRow: Math.min(a.row, b.row),
      startCol: Math.min(a.col, b.col),
      endRow: Math.max(a.row, b.row),
      endCol: Math.max(a.col, b.col),
    };
  }
  throw new Error(`Invalid A1 range: ${rangeRef}`);
}

/** Build a stable lock key for a cell in a sheet. */
export function cellLockKey(sheetId: string, row: number, col: number): string {
  return `${sheetId}!${coordToA1(row, col)}`;
}

/** Expand a CellRange into coordinates (capped to avoid runaway memory). */
export function expandRange(range: CellRange, maxCells = 20_000): CellCoord[] {
  const total = (range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1);
  if (total > maxCells) {
    throw new Error(`Range exceeds maximum cell limit (${maxCells})`);
  }
  const out: CellCoord[] = [];
  for (let r = range.startRow; r <= range.endRow; r += 1) {
    for (let c = range.startCol; c <= range.endCol; c += 1) {
      out.push({ row: r, col: c });
    }
  }
  return out;
}
