/** RFC 4180 CSV parser and serializer with spreadsheet type inference. */
import type { SheetCellData, SheetWorksheetData } from '../contract/types.ts';

/** Parse CSV text (handles UTF-8 BOM, CRLF/LF, quoted fields, escaped quotes). */
export function parseCsv(text: string): string[][] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // Drop trailing completely empty line caused by final newline
  while (rows.length > 0 && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') {
    rows.pop();
  }
  return rows;
}

const NUMERIC_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

/** Convert raw CSV string cell into typed SheetCellData (preserves leading-zero strings like "0012"). */
export function csvStringToCell(raw: string): SheetCellData | null {
  if (raw === '') return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith('=') && trimmed.length > 1) {
    return { f: trimmed, v: null };
  }
  if (trimmed.toUpperCase() === 'TRUE') return { v: 1, t: 3 };
  if (trimmed.toUpperCase() === 'FALSE') return { v: 0, t: 3 };
  if (NUMERIC_RE.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return { v: num, t: 2 };
  }
  return { v: raw, t: 1 };
}

/** Escape a single CSV cell per RFC 4180. */
function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

/** Serialize a SheetWorksheetData into UTF-8 RFC 4180 CSV text. */
export function worksheetToCsv(sheet: SheetWorksheetData): string {
  const rowKeys = Object.keys(sheet.cellData ?? {})
    .map((k) => Number.parseInt(k, 10))
    .filter((n) => Number.isInteger(n) && n >= 0);
  if (rowKeys.length === 0) return '';

  const maxRow = Math.max(...rowKeys);
  let maxCol = 0;
  for (const r of rowKeys) {
    const cols = Object.keys(sheet.cellData[String(r)] ?? {})
      .map((k) => Number.parseInt(k, 10))
      .filter((n) => Number.isInteger(n) && n >= 0);
    if (cols.length) maxCol = Math.max(maxCol, ...cols);
  }

  const lines: string[] = [];
  for (let r = 0; r <= maxRow; r += 1) {
    const rowObj = sheet.cellData[String(r)] ?? {};
    const fields: string[] = [];
    for (let c = 0; c <= maxCol; c += 1) {
      const cell = rowObj[String(c)];
      if (!cell || (cell.v === undefined && !cell.f)) {
        fields.push('');
      } else if (cell.t === 3) {
        fields.push(cell.v === 1 || cell.v === true ? 'TRUE' : 'FALSE');
      } else if (cell.v !== null && cell.v !== undefined) {
        fields.push(escapeCsvField(String(cell.v)));
      } else if (cell.f) {
        fields.push(escapeCsvField(cell.f));
      } else {
        fields.push('');
      }
    }
    lines.push(fields.join(','));
  }
  return `${lines.join('\n')}\n`;
}
