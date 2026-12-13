/**
 * Deterministic, zero-eval Excel formula evaluator for headless Node reads and XLSX exports.
 * Univer Sheets runs its own full formula engine in the browser; this evaluator ensures
 * backend tool reads and exported .xlsx/.csv files carry accurate cached values.
 */
import type { SheetCellData, SheetWorkbookData, SheetWorksheetData } from '../contract/types.ts';
import { letterToCol, parseA1, parseRange } from './a1.ts';

type EvalScalar = number | string | boolean | null;
type EvalValue = EvalScalar | EvalScalar[];

interface Token {
  type: 'number' | 'string' | 'ident' | 'op' | 'lparen' | 'rparen' | 'comma' | 'eof';
  value: string;
}

const SHEET_CELL_RE = /^(?:'([^']+)'|([A-Za-z0-9_\u4e00-\u9fff-]+))!(\$?[A-Za-z]{1,3}\$?[1-9]\d{0,5}(?::\$?[A-Za-z]{1,3}\$?[1-9]\d{0,5})?)$/;
const PLAIN_RANGE_RE = /^\$?[A-Za-z]{1,3}\$?[1-9]\d{0,5}:\$?[A-Za-z]{1,3}\$?[1-9]\d{0,5}$/;
const PLAIN_CELL_RE = /^\$?[A-Za-z]{1,3}\$?[1-9]\d{0,5}$/;

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = expr.length;

  while (i < len) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // String literal "..." with "" escape
    if (ch === '"') {
      let str = '';
      i += 1;
      while (i < len) {
        if (expr[i] === '"') {
          if (expr[i + 1] === '"') {
            str += '"';
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          str += expr[i];
          i += 1;
        }
      }
      tokens.push({ type: 'string', value: str });
      continue;
    }

    // Quoted sheet reference: 'Sheet Name'!A1:B2
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < len && expr[i] !== "'") {
        if (expr[i] === "'" && expr[i + 1] === "'") i += 2;
        else i += 1;
      }
      if (i < len) i += 1; // closing quote
      if (expr[i] === '!') {
        i += 1;
        while (i < len && /[A-Za-z0-9$:]/.test(expr[i])) i += 1;
      }
      tokens.push({ type: 'ident', value: expr.slice(start, i) });
      continue;
    }

    // Number literal
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(expr[i + 1] ?? ''))) {
      const start = i;
      while (i < len && /[0-9.]/.test(expr[i])) i += 1;
      if ((expr[i] === 'e' || expr[i] === 'E') && /[+-0-9]/.test(expr[i + 1] ?? '')) {
        i += 1;
        if (expr[i] === '+' || expr[i] === '-') i += 1;
        while (i < len && /[0-9]/.test(expr[i])) i += 1;
      }
      tokens.push({ type: 'number', value: expr.slice(start, i) });
      continue;
    }

    // Multi-char comparison operators
    const two = expr.slice(i, i + 2);
    if (two === '<=' || two === '>=' || two === '<>') {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }

    if ('+-*/^=&<>'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen', value: ch });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen', value: ch });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma', value: ch });
      i += 1;
      continue;
    }

    // Identifiers, cell refs, sheet refs, ranges (e.g. SUM, A1, A1:B5, Sheet1!A1:A10)
    if (/[A-Za-z_$#\u4e00-\u9fff]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_$!:.#\u4e00-\u9fff-]/.test(expr[i])) {
        // Do not consume '-' unless followed by identifier before '!'
        if (expr[i] === '-') {
          const rest = expr.slice(i);
          if (!/^-[A-Za-z0-9_\u4e00-\u9fff-]+!/.test(rest)) break;
        }
        i += 1;
      }
      tokens.push({ type: 'ident', value: expr.slice(start, i) });
      continue;
    }

    throw new Error(`Unexpected token character: ${ch}`);
  }

  tokens.push({ type: 'eof', value: '' });
  return tokens;
}

function toNumber(v: EvalScalar): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === null || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function toStrictNumber(v: EvalScalar): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function toScalar(v: EvalValue): EvalScalar {
  return Array.isArray(v) ? (v[0] ?? null) : v;
}

function flattenNumbers(args: EvalValue[]): number[] {
  const nums: number[] = [];
  for (const arg of args) {
    if (Array.isArray(arg)) {
      for (const item of arg) {
        if (typeof item === 'number' && Number.isFinite(item)) nums.push(item);
      }
    } else if (typeof arg === 'number' && Number.isFinite(arg)) {
      nums.push(arg);
    } else if (typeof arg === 'boolean') {
      nums.push(arg ? 1 : 0);
    } else if (typeof arg === 'string' && arg.trim() !== '') {
      const n = Number(arg);
      if (Number.isFinite(n)) nums.push(n);
    }
  }
  return nums;
}

function flattenAll(args: EvalValue[]): EvalScalar[] {
  const out: EvalScalar[] = [];
  for (const arg of args) {
    if (Array.isArray(arg)) out.push(...arg);
    else out.push(arg);
  }
  return out;
}

function matchesCriterion(val: EvalScalar, criterion: EvalScalar): boolean {
  if (typeof criterion === 'string') {
    const m = /^(<=|>=|<>|=|<|>)(.*)$/.exec(criterion.trim());
    if (m) {
      const [, op, rhsRaw] = m;
      const rhsNum = Number(rhsRaw);
      const lhsNum = toStrictNumber(val);
      if (Number.isFinite(rhsNum) && rhsRaw.trim() !== '' && lhsNum !== null) {
        if (op === '=') return lhsNum === rhsNum;
        if (op === '<>') return lhsNum !== rhsNum;
        if (op === '<') return lhsNum < rhsNum;
        if (op === '<=') return lhsNum <= rhsNum;
        if (op === '>') return lhsNum > rhsNum;
        if (op === '>=') return lhsNum >= rhsNum;
      }
      const lhsStr = String(val ?? '').toLowerCase();
      const rhsStr = rhsRaw.toLowerCase();
      if (op === '=') return lhsStr === rhsStr;
      if (op === '<>') return lhsStr !== rhsStr;
      return false;
    }
    return String(val ?? '').toLowerCase() === criterion.toLowerCase();
  }
  return val === criterion;
}

function applyFunction(name: string, args: EvalValue[]): EvalScalar {
  const fn = name.toUpperCase();
  switch (fn) {
    case 'SUM':
      return flattenNumbers(args).reduce((a, b) => a + b, 0);
    case 'AVERAGE':
    case 'AVG': {
      const nums = flattenNumbers(args);
      return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : '#DIV/0!';
    }
    case 'MIN': {
      const nums = flattenNumbers(args);
      return nums.length ? Math.min(...nums) : 0;
    }
    case 'MAX': {
      const nums = flattenNumbers(args);
      return nums.length ? Math.max(...nums) : 0;
    }
    case 'COUNT':
      return flattenNumbers(args).length;
    case 'COUNTA':
      return flattenAll(args).filter((v) => v !== null && v !== '').length;
    case 'PRODUCT': {
      const nums = flattenNumbers(args);
      return nums.length ? nums.reduce((a, b) => a * b, 1) : 0;
    }
    case 'MEDIAN': {
      const nums = flattenNumbers(args).sort((a, b) => a - b);
      if (!nums.length) return '#NUM!';
      const mid = Math.floor(nums.length / 2);
      return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
    }
    case 'ROUND': {
      const val = toNumber(toScalar(args[0] ?? 0));
      const digits = Math.trunc(toNumber(toScalar(args[1] ?? 0)));
      const factor = 10 ** digits;
      return Math.round((val + Number.EPSILON) * factor) / factor;
    }
    case 'ABS':
      return Math.abs(toNumber(toScalar(args[0] ?? 0)));
    case 'INT':
      return Math.floor(toNumber(toScalar(args[0] ?? 0)));
    case 'FLOOR': {
      const val = toNumber(toScalar(args[0] ?? 0));
      const sig = toNumber(toScalar(args[1] ?? 1)) || 1;
      return Math.floor(val / sig) * sig;
    }
    case 'CEILING': {
      const val = toNumber(toScalar(args[0] ?? 0));
      const sig = toNumber(toScalar(args[1] ?? 1)) || 1;
      return Math.ceil(val / sig) * sig;
    }
    case 'IF': {
      const cond = toScalar(args[0] ?? false);
      const truthy = typeof cond === 'boolean' ? cond : typeof cond === 'number' ? cond !== 0 : Boolean(cond);
      return truthy ? toScalar(args[1] ?? true) : toScalar(args[2] ?? false);
    }
    case 'IFERROR': {
      const primary = toScalar(args[0] ?? null);
      if (typeof primary === 'string' && primary.startsWith('#')) {
        return toScalar(args[1] ?? '');
      }
      return primary;
    }
    case 'IFNA': {
      const primary = toScalar(args[0] ?? null);
      return primary === '#N/A' ? toScalar(args[1] ?? '') : primary;
    }
    case 'AND':
      return flattenAll(args).every((v) => Boolean(v));
    case 'OR':
      return flattenAll(args).some((v) => Boolean(v));
    case 'NOT':
      return !Boolean(toScalar(args[0] ?? false));
    case 'SUMIF': {
      const range = Array.isArray(args[0]) ? args[0] : [toScalar(args[0] ?? null)];
      const criterion = toScalar(args[1] ?? '');
      const sumRange = args[2] ? (Array.isArray(args[2]) ? args[2] : [toScalar(args[2])]) : range;
      let total = 0;
      for (let i = 0; i < range.length; i += 1) {
        if (matchesCriterion(range[i], criterion)) {
          total += toNumber(sumRange[i] ?? 0);
        }
      }
      return total;
    }
    case 'SUMIFS': {
      const sumRange = Array.isArray(args[0]) ? args[0] : [toScalar(args[0] ?? null)];
      let total = 0;
      for (let i = 0; i < sumRange.length; i += 1) {
        let matched = true;
        for (let p = 1; p + 1 < args.length; p += 2) {
          const cRange = Array.isArray(args[p]) ? (args[p] as EvalScalar[]) : [toScalar(args[p] ?? null)];
          const crit = toScalar(args[p + 1] ?? '');
          if (!matchesCriterion(cRange[i] ?? null, crit)) {
            matched = false;
            break;
          }
        }
        if (matched) total += toNumber(sumRange[i] ?? 0);
      }
      return total;
    }
    case 'COUNTIF': {
      const range = Array.isArray(args[0]) ? args[0] : [toScalar(args[0] ?? null)];
      const criterion = toScalar(args[1] ?? '');
      let count = 0;
      for (const item of range) {
        if (matchesCriterion(item, criterion)) count += 1;
      }
      return count;
    }
    case 'COUNTIFS': {
      const firstRange = Array.isArray(args[0]) ? args[0] : [toScalar(args[0] ?? null)];
      let count = 0;
      for (let i = 0; i < firstRange.length; i += 1) {
        let matched = true;
        for (let p = 0; p + 1 < args.length; p += 2) {
          const cRange = Array.isArray(args[p]) ? (args[p] as EvalScalar[]) : [toScalar(args[p] ?? null)];
          const crit = toScalar(args[p + 1] ?? '');
          if (!matchesCriterion(cRange[i] ?? null, crit)) {
            matched = false;
            break;
          }
        }
        if (matched) count += 1;
      }
      return count;
    }
    case 'AVERAGEIFS': {
      const avgRange = Array.isArray(args[0]) ? args[0] : [toScalar(args[0] ?? null)];
      let total = 0;
      let count = 0;
      for (let i = 0; i < avgRange.length; i += 1) {
        let matched = true;
        for (let p = 1; p + 1 < args.length; p += 2) {
          const cRange = Array.isArray(args[p]) ? (args[p] as EvalScalar[]) : [toScalar(args[p] ?? null)];
          const crit = toScalar(args[p + 1] ?? '');
          if (!matchesCriterion(cRange[i] ?? null, crit)) {
            matched = false;
            break;
          }
        }
        if (matched) {
          const n = toStrictNumber(avgRange[i] ?? null);
          if (n !== null) {
            total += n;
            count += 1;
          }
        }
      }
      return count > 0 ? total / count : '#DIV/0!';
    }
    case 'REPT': {
      const str = String(toScalar(args[0] ?? '') ?? '');
      const count = Math.max(0, Math.min(200, Math.trunc(toNumber(toScalar(args[1] ?? 0)))));
      return str.repeat(count);
    }
    case 'CONCAT':
    case 'CONCATENATE':
      return flattenAll(args)
        .map((v) => (v === null ? '' : String(v)))
        .join('');
    case 'LEN':
      return String(toScalar(args[0] ?? '') ?? '').length;
    case 'UPPER':
      return String(toScalar(args[0] ?? '') ?? '').toUpperCase();
    case 'LOWER':
      return String(toScalar(args[0] ?? '') ?? '').toLowerCase();
    case 'TRIM':
      return String(toScalar(args[0] ?? '') ?? '').trim();
    case 'LEFT': {
      const s = String(toScalar(args[0] ?? '') ?? '');
      const n = Math.max(0, Math.trunc(toNumber(toScalar(args[1] ?? 1))));
      return s.slice(0, n);
    }
    case 'RIGHT': {
      const s = String(toScalar(args[0] ?? '') ?? '');
      const n = Math.max(0, Math.trunc(toNumber(toScalar(args[1] ?? 1))));
      return n === 0 ? '' : s.slice(-n);
    }
    case 'MID': {
      const s = String(toScalar(args[0] ?? '') ?? '');
      const start = Math.max(1, Math.trunc(toNumber(toScalar(args[1] ?? 1))));
      const len = Math.max(0, Math.trunc(toNumber(toScalar(args[2] ?? 0))));
      return s.slice(start - 1, start - 1 + len);
    }
    default:
      return `#NAME?`;
  }
}

class FormulaContext {
  private readonly cache = new Map<string, EvalScalar>();
  private readonly visiting = new Set<string>();
  private readonly byName = new Map<string, SheetWorksheetData>();
  private readonly workbook: SheetWorkbookData;

  constructor(workbook: SheetWorkbookData) {
    this.workbook = workbook;
    for (const sheetId of workbook.sheetOrder) {
      const sheet = workbook.sheets[sheetId];
      if (sheet) this.byName.set(sheet.name.toLowerCase(), sheet);
    }
  }

  resolveSheet(nameOrId: string, fallback: SheetWorksheetData): SheetWorksheetData | null {
    if (this.workbook.sheets[nameOrId]) return this.workbook.sheets[nameOrId];
    return this.byName.get(nameOrId.toLowerCase()) ?? fallback;
  }

  evalCell(sheet: SheetWorksheetData, row: number, col: number): EvalScalar {
    const key = `${sheet.id}!${row},${col}`;
    if (this.cache.has(key)) return this.cache.get(key) ?? null;
    if (this.visiting.has(key)) return '#REF!';

    const cell: SheetCellData | undefined = sheet.cellData?.[String(row)]?.[String(col)];
    if (!cell) {
      this.cache.set(key, null);
      return null;
    }

    if (typeof cell.f === 'string' && cell.f.trim().startsWith('=')) {
      this.visiting.add(key);
      let result: EvalScalar = '#ERROR!';
      try {
        result = this.evalExpression(cell.f.trim().slice(1), sheet);
      } catch {
        result = '#ERROR!';
      } finally {
        this.visiting.delete(key);
      }
      this.cache.set(key, result);
      return result;
    }

    let scalar: EvalScalar = null;
    if (cell.t === 3) {
      scalar = cell.v === 1 || cell.v === true || cell.v === 'TRUE';
    } else if (typeof cell.v === 'number' || typeof cell.v === 'string' || typeof cell.v === 'boolean') {
      scalar = cell.v;
    }
    this.cache.set(key, scalar);
    return scalar;
  }

  private resolveRef(ident: string, currentSheet: SheetWorksheetData): EvalValue {
    const upper = ident.toUpperCase();
    if (upper === 'TRUE') return true;
    if (upper === 'FALSE') return false;

    const sheetMatch = SHEET_CELL_RE.exec(ident);
    let targetSheet: SheetWorksheetData | null = currentSheet;
    let refPart = ident;
    if (sheetMatch) {
      const sheetName = sheetMatch[1] ?? sheetMatch[2];
      targetSheet = this.byName.get(sheetName.toLowerCase()) ?? this.workbook.sheets[sheetName] ?? null;
      if (!targetSheet) return '#REF!';
      refPart = sheetMatch[3];
    }

    if (PLAIN_RANGE_RE.test(refPart)) {
      const range = parseRange(refPart);
      const values: EvalScalar[] = [];
      for (let r = range.startRow; r <= range.endRow; r += 1) {
        for (let c = range.startCol; c <= range.endCol; c += 1) {
          values.push(this.evalCell(targetSheet, r, c));
        }
      }
      return values;
    }

    if (PLAIN_CELL_RE.test(refPart)) {
      const { row, col } = parseA1(refPart);
      return this.evalCell(targetSheet, row, col);
    }

    // Column-only reference like A:A is uncommon in small sheets; guard cleanly.
    const colRange = /^\$?([A-Za-z]{1,3}):\$?([A-Za-z]{1,3})$/.exec(refPart);
    if (colRange) {
      const c1 = letterToCol(colRange[1]);
      const c2 = letterToCol(colRange[2]);
      const startCol = Math.min(c1, c2);
      const endCol = Math.max(c1, c2);
      const values: EvalScalar[] = [];
      for (const rKey of Object.keys(targetSheet.cellData ?? {})) {
        const r = Number.parseInt(rKey, 10);
        if (!Number.isInteger(r)) continue;
        for (let c = startCol; c <= endCol; c += 1) {
          values.push(this.evalCell(targetSheet, r, c));
        }
      }
      return values;
    }

    return '#NAME?';
  }

  private evalExpression(expr: string, sheet: SheetWorksheetData): EvalScalar {
    const tokens = tokenize(expr);
    let pos = 0;

    const peek = (): Token => tokens[pos] ?? { type: 'eof', value: '' };
    const consume = (): Token => tokens[pos++] ?? { type: 'eof', value: '' };

    const parseComparison = (): EvalValue => {
      let left = parseConcat();
      while (peek().type === 'op' && ['=', '<>', '<', '<=', '>', '>='].includes(peek().value)) {
        const op = consume().value;
        const right = parseConcat();
        const l = toScalar(left);
        const r = toScalar(right);
        const ln = toStrictNumber(l);
        const rn = toStrictNumber(r);
        if (ln !== null && rn !== null) {
          if (op === '=') left = ln === rn;
          else if (op === '<>') left = ln !== rn;
          else if (op === '<') left = ln < rn;
          else if (op === '<=') left = ln <= rn;
          else if (op === '>') left = ln > rn;
          else left = ln >= rn;
        } else {
          const ls = String(l ?? '').toLowerCase();
          const rs = String(r ?? '').toLowerCase();
          if (op === '=') left = ls === rs;
          else if (op === '<>') left = ls !== rs;
          else if (op === '<') left = ls < rs;
          else if (op === '<=') left = ls <= rs;
          else if (op === '>') left = ls > rs;
          else left = ls >= rs;
        }
      }
      return left;
    };

    const parseConcat = (): EvalValue => {
      let left = parseAdditive();
      while (peek().type === 'op' && peek().value === '&') {
        consume();
        const right = parseAdditive();
        left = `${toScalar(left) ?? ''}${toScalar(right) ?? ''}`;
      }
      return left;
    };

    const parseAdditive = (): EvalValue => {
      let left = parseMultiplicative();
      while (peek().type === 'op' && (peek().value === '+' || peek().value === '-')) {
        const op = consume().value;
        const right = parseMultiplicative();
        const l = toNumber(toScalar(left));
        const r = toNumber(toScalar(right));
        left = op === '+' ? l + r : l - r;
      }
      return left;
    };

    const parseMultiplicative = (): EvalValue => {
      let left = parsePower();
      while (peek().type === 'op' && (peek().value === '*' || peek().value === '/')) {
        const op = consume().value;
        const right = parsePower();
        const l = toNumber(toScalar(left));
        const r = toNumber(toScalar(right));
        if (op === '/') {
          left = r === 0 ? '#DIV/0!' : l / r;
        } else {
          left = l * r;
        }
      }
      return left;
    };

    const parsePower = (): EvalValue => {
      let left = parseUnary();
      while (peek().type === 'op' && peek().value === '^') {
        consume();
        const right = parseUnary();
        left = toNumber(toScalar(left)) ** toNumber(toScalar(right));
      }
      return left;
    };

    const parseUnary = (): EvalValue => {
      if (peek().type === 'op' && (peek().value === '+' || peek().value === '-')) {
        const op = consume().value;
        const operand = toNumber(toScalar(parseUnary()));
        return op === '-' ? -operand : operand;
      }
      return parsePrimary();
    };

    const parsePrimary = (): EvalValue => {
      const tok = peek();
      if (tok.type === 'number') {
        consume();
        return Number(tok.value);
      }
      if (tok.type === 'string') {
        consume();
        return tok.value;
      }
      if (tok.type === 'lparen') {
        consume();
        const val = parseComparison();
        if (peek().type === 'rparen') consume();
        return val;
      }
      if (tok.type === 'ident') {
        consume();
        if (peek().type === 'lparen') {
          consume();
          const args: EvalValue[] = [];
          if (peek().type !== 'rparen') {
            args.push(parseComparison());
            while (peek().type === 'comma') {
              consume();
              args.push(parseComparison());
            }
          }
          if (peek().type === 'rparen') consume();
          return applyFunction(tok.value, args);
        }
        return this.resolveRef(tok.value, sheet);
      }
      return null;
    };

    const result = toScalar(parseComparison());
    return typeof result === 'number' && !Number.isFinite(result) ? '#NUM!' : result;
  }
}

/** Recalculate cached values (`v` and `t`) for all formula cells in a workbook in place. */
export function recalculateWorkbook(workbook: SheetWorkbookData): SheetWorkbookData {
  const ctx = new FormulaContext(workbook);
  for (const sheetId of workbook.sheetOrder) {
    const sheet = workbook.sheets[sheetId];
    if (!sheet?.cellData) continue;
    for (const [rKey, rowObj] of Object.entries(sheet.cellData)) {
      const row = Number.parseInt(rKey, 10);
      if (!Number.isInteger(row) || !rowObj) continue;
      for (const [cKey, cell] of Object.entries(rowObj)) {
        const col = Number.parseInt(cKey, 10);
        if (!Number.isInteger(col) || !cell) continue;
        if (typeof cell.f === 'string' && cell.f.trim().startsWith('=')) {
          const computed = ctx.evalCell(sheet, row, col);
          if (typeof computed === 'number') {
            cell.v = Math.round((computed + Number.EPSILON) * 1e10) / 1e10;
            cell.t = 2;
          } else if (typeof computed === 'boolean') {
            cell.v = computed ? 1 : 0;
            cell.t = 3;
          } else if (typeof computed === 'string') {
            cell.v = computed;
            cell.t = 1;
          } else {
            cell.v = '';
            cell.t = 1;
          }
        }
      }
    }
  }
  return workbook;
}
