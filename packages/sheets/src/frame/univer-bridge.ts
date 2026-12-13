/**
 * Univer Sheets browser bridge built strictly on open-source Apache-2.0
 * @univerjs/presets + @univerjs/preset-sheets-core.
 * Handles offline initialization, theme/locale sync, snapshot load/save,
 * formula recalculation, and user-mutation tracking for human-edit cell locks.
 */
import '@univerjs/preset-sheets-core/lib/index.css';
import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core';
import UniverPresetSheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US';
import UniverPresetSheetsCoreZhCN from '@univerjs/preset-sheets-core/locales/zh-CN';
import { createUniver, defaultTheme, LocaleType, mergeLocales } from '@univerjs/presets';
import type { SheetWorkbookData } from '../contract/types.ts';

export interface EditedCellCoord {
  sheetId: string;
  row: number;
  col: number;
}

export interface UniverBridgeOptions {
  container: HTMLElement;
  locale: 'zh' | 'en';
  darkMode: boolean;
  onUserMutation: (editedCells: EditedCellCoord[]) => void;
}

const TRACKED_MUTATION_PREFIXES = [
  'sheet.mutation.set-range-values',
  'sheet.mutation.set-cell-value',
  'sheet.mutation.move-range',
  'sheet.mutation.insert-row',
  'sheet.mutation.remove-row',
  'sheet.mutation.insert-col',
  'sheet.mutation.remove-col',
  'sheet.mutation.set-worksheet-name',
  'sheet.mutation.insert-sheet',
  'sheet.mutation.remove-sheet',
  'sheet.mutation.set-worksheet-col-width',
];

function extractEditedCells(params: unknown): EditedCellCoord[] {
  if (!params || typeof params !== 'object') return [];
  const p = params as Record<string, unknown>;
  const sheetId = typeof p.subUnitId === 'string' ? p.subUnitId : null;
  const cellValue = p.cellValue;
  if (!sheetId || !cellValue || typeof cellValue !== 'object') return [];
  const out: EditedCellCoord[] = [];
  for (const [rKey, rowObj] of Object.entries(cellValue as Record<string, unknown>)) {
    const row = Number.parseInt(rKey, 10);
    if (!Number.isInteger(row) || row < 0 || !rowObj || typeof rowObj !== 'object') continue;
    for (const cKey of Object.keys(rowObj as Record<string, unknown>)) {
      const col = Number.parseInt(cKey, 10);
      if (Number.isInteger(col) && col >= 0) {
        out.push({ sheetId, row, col });
      }
    }
  }
  return out;
}

export class UniverSheetBridge {
  private readonly univer: ReturnType<typeof createUniver>['univer'];
  private readonly univerAPI: ReturnType<typeof createUniver>['univerAPI'];
  private readonly onUserMutation: (editedCells: EditedCellCoord[]) => void;
  private activeUnitId: string | null = null;
  private suppressDepth = 0;
  private disposed = false;
  private eventDisposable: { dispose(): void } | null = null;

  constructor(options: UniverBridgeOptions) {
    this.onUserMutation = options.onUserMutation;
    const univerLocale = options.locale === 'zh' ? LocaleType.ZH_CN : LocaleType.EN_US;

    const { univer, univerAPI } = createUniver({
      locale: univerLocale,
      locales: {
        [LocaleType.EN_US]: mergeLocales(UniverPresetSheetsCoreEnUS),
        [LocaleType.ZH_CN]: mergeLocales(UniverPresetSheetsCoreZhCN),
      },
      theme: defaultTheme,
      darkMode: options.darkMode,
      presets: [
        UniverSheetsCorePreset({
          container: options.container,
          header: true,
          toolbar: true,
          formulaBar: true,
          footer: {
            sheetBar: true,
            statisticBar: true,
            menus: false,
            zoomSlider: true,
          },
        }),
      ],
    });

    this.univer = univer;
    this.univerAPI = univerAPI;

    const cmdEvent = univerAPI.Event?.CommandExecuted;
    if (cmdEvent) {
      this.eventDisposable = univerAPI.addEvent(cmdEvent, (event: unknown) => {
        if (this.disposed || this.suppressDepth > 0) return;
        const ev = event as { id?: string; type?: number; params?: unknown; options?: Record<string, unknown> };
        const id = typeof ev?.id === 'string' ? ev.id : '';
        if (!id) return;
        if (ev.options?.onlyLocal || ev.options?.fromCollab) return;
        // Ignore formula calculation engine's automatic cached-value writes
        if (id.includes('formula') || id.includes('calculation') || id.startsWith('doc.mutation.')) return;
        if (TRACKED_MUTATION_PREFIXES.some((prefix) => id === prefix || id.startsWith(prefix))) {
          const editedCells = extractEditedCells(ev.params);
          this.onUserMutation(editedCells);
        }
      });
    }
  }

  /** Load a workbook snapshot into Univer without triggering human-edit mutation callbacks. */
  loadSnapshot(snapshot: SheetWorkbookData): void {
    if (this.disposed) return;
    this.suppressDepth += 1;
    try {
      if (this.activeUnitId) {
        try {
          this.univerAPI.disposeUnit(this.activeUnitId);
        } catch {
          // Ignore if already disposed
        }
        this.activeUnitId = null;
      }
      const cloned = structuredClone(snapshot);
      // Give each load a clean unitId matching snapshot.id
      const workbook = this.univerAPI.createWorkbook(cloned as unknown as Record<string, unknown>);
      this.activeUnitId = workbook?.getId?.() ?? cloned.id;
      try {
        this.univerAPI.getFormula?.()?.executeCalculation?.();
      } catch {
        // Formula engine starts automatically if manual trigger is unavailable
      }
    } finally {
      // Allow async initial formula calculation microtasks to settle before tracking user edits
      setTimeout(() => {
        this.suppressDepth = Math.max(0, this.suppressDepth - 1);
      }, 150);
    }
  }

  /** Commit any active in-cell editor and export the current Univer IWorkbookData snapshot. */
  async saveSnapshot(): Promise<SheetWorkbookData | null> {
    if (this.disposed) return null;
    const workbook = this.univerAPI.getActiveWorkbook();
    if (!workbook) return null;
    try {
      const endEditing = (workbook as unknown as { endEditingAsync?: (save: boolean) => Promise<boolean> })
        .endEditingAsync;
      if (typeof endEditing === 'function') {
        await endEditing.call(workbook, true);
      }
    } catch {
      // Proceed to save if editor is not open
    }
    const saved = workbook.save() as unknown as SheetWorkbookData;
    return saved ?? null;
  }

  /** Programmatically set a single cell (used by browser smoke tests or quick actions). */
  setCellValue(sheetIndex: number, row: number, col: number, value: string | number | boolean): boolean {
    const workbook = this.univerAPI.getActiveWorkbook();
    if (!workbook) return false;
    const sheets = workbook.getSheets();
    const sheet = sheets[sheetIndex];
    if (!sheet) return false;
    const range = sheet.getRange(row, col, 1, 1);
    range.setValue(value);
    return true;
  }

  /** Read a cell's live evaluated value from Univer's canvas model. */
  getCellValue(sheetIndex: number, row: number, col: number): unknown {
    const workbook = this.univerAPI.getActiveWorkbook();
    if (!workbook) return null;
    const sheets = workbook.getSheets();
    const sheet = sheets[sheetIndex];
    if (!sheet) return null;
    return sheet.getRange(row, col, 1, 1).getValue();
  }

  setDarkMode(dark: boolean): void {
    if (this.disposed) return;
    try {
      const api = this.univerAPI as unknown as { toggleDarkMode?: (dark: boolean) => void };
      if (typeof api.toggleDarkMode === 'function') {
        api.toggleDarkMode(dark);
      }
    } catch {
      // Non-fatal
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.eventDisposable?.dispose();
    } catch {
      // Ignore
    }
    this.eventDisposable = null;
    try {
      this.univer.dispose();
    } catch {
      // Ignore
    }
  }
}
