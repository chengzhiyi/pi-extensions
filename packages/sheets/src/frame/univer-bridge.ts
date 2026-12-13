/**
 * Univer Sheets browser bridge built strictly on open-source Apache-2.0
 * @univerjs/presets + core/data-validation/conditional-formatting/filter/hyper-link presets.
 * Handles offline initialization, theme/locale sync, snapshot load/save,
 * interactive dropdowns / data bars / filters / sheet navigation links,
 * formula recalculation, and user-mutation tracking for human-edit cell locks.
 */
import '@univerjs/preset-sheets-core/lib/index.css';
import '@univerjs/preset-sheets-data-validation/lib/index.css';
import '@univerjs/preset-sheets-conditional-formatting/lib/index.css';
import '@univerjs/preset-sheets-filter/lib/index.css';
import '@univerjs/preset-sheets-hyper-link/lib/index.css';
import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core';
import UniverPresetSheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US';
import UniverPresetSheetsCoreZhCN from '@univerjs/preset-sheets-core/locales/zh-CN';
import { UniverSheetsDataValidationPreset } from '@univerjs/preset-sheets-data-validation';
import UniverPresetSheetsDataValidationEnUS from '@univerjs/preset-sheets-data-validation/locales/en-US';
import UniverPresetSheetsDataValidationZhCN from '@univerjs/preset-sheets-data-validation/locales/zh-CN';
import { CFValueType, UniverSheetsConditionalFormattingPreset } from '@univerjs/preset-sheets-conditional-formatting';
import UniverPresetSheetsConditionalFormattingEnUS from '@univerjs/preset-sheets-conditional-formatting/locales/en-US';
import UniverPresetSheetsConditionalFormattingZhCN from '@univerjs/preset-sheets-conditional-formatting/locales/zh-CN';
import { UniverSheetsFilterPreset } from '@univerjs/preset-sheets-filter';
import UniverPresetSheetsFilterEnUS from '@univerjs/preset-sheets-filter/locales/en-US';
import UniverPresetSheetsFilterZhCN from '@univerjs/preset-sheets-filter/locales/zh-CN';
import { UniverSheetsHyperLinkPreset } from '@univerjs/preset-sheets-hyper-link';
import UniverPresetSheetsHyperLinkEnUS from '@univerjs/preset-sheets-hyper-link/locales/en-US';
import UniverPresetSheetsHyperLinkZhCN from '@univerjs/preset-sheets-hyper-link/locales/zh-CN';
import { createUniver, defaultTheme, LocaleType, mergeLocales } from '@univerjs/presets';
import type { SheetUiExtensions, SheetWorkbookData } from '../contract/types.ts';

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
        [LocaleType.EN_US]: mergeLocales(
          UniverPresetSheetsCoreEnUS,
          UniverPresetSheetsDataValidationEnUS,
          UniverPresetSheetsConditionalFormattingEnUS,
          UniverPresetSheetsFilterEnUS,
          UniverPresetSheetsHyperLinkEnUS,
        ),
        [LocaleType.ZH_CN]: mergeLocales(
          UniverPresetSheetsCoreZhCN,
          UniverPresetSheetsDataValidationZhCN,
          UniverPresetSheetsConditionalFormattingZhCN,
          UniverPresetSheetsFilterZhCN,
          UniverPresetSheetsHyperLinkZhCN,
        ),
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
        UniverSheetsDataValidationPreset(),
        UniverSheetsConditionalFormattingPreset(),
        UniverSheetsFilterPreset(),
        UniverSheetsHyperLinkPreset(),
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
        // Ignore formula calculation engine and decorative extension setup mutations
        if (id.includes('formula') || id.includes('calculation') || id.startsWith('doc.mutation.')) return;
        if (TRACKED_MUTATION_PREFIXES.some((prefix) => id === prefix || id.startsWith(prefix))) {
          const editedCells = extractEditedCells(ev.params);
          this.onUserMutation(editedCells);
        }
      });
    }
  }

  private async applyUiExtensions(snapshot: SheetWorkbookData): Promise<void> {
    if (this.disposed) return;
    const fWorkbook = this.univerAPI.getActiveWorkbook();
    if (!fWorkbook) return;

    for (const sheetId of snapshot.sheetOrder) {
      const sheetMeta = snapshot.sheets[sheetId];
      if (!sheetMeta) continue;
      const fSheet = fWorkbook.getSheetBySheetId(sheetId) ?? fWorkbook.getSheetByName(sheetMeta.name);
      if (!fSheet) continue;

      if (sheetMeta.showGridlines === 0) {
        try {
          fSheet.setHiddenGridlines(true);
        } catch {
          // Non-fatal
        }
      }

      const ext = sheetMeta.custom?.piSystem as SheetUiExtensions | undefined;
      if (!ext) continue;

      if (Array.isArray(ext.dropdowns)) {
        for (const dv of ext.dropdowns) {
          try {
            const rule = this.univerAPI
              .newDataValidation()
              .requireValueInList(dv.values)
              .setOptions({ showDropDown: true, showErrorMessage: false })
              .build();
            fSheet.getRange(dv.range).setDataValidation(rule);
          } catch {
            // Non-fatal
          }
        }
      }

      if (Array.isArray(ext.dataBars)) {
        for (const bar of ext.dataBars) {
          try {
            const rule = fSheet
              .newConditionalFormattingRule()
              .setDataBar({
                min:
                  typeof bar.min === 'number'
                    ? { type: CFValueType.num, value: bar.min }
                    : { type: CFValueType.min },
                max:
                  typeof bar.max === 'number'
                    ? { type: CFValueType.num, value: bar.max }
                    : { type: CFValueType.max },
                positiveColor: bar.color ?? '#2563EB',
                nativeColor: bar.negativeColor ?? '#EF4444',
                isShowValue: bar.showValue !== false,
                isGradient: false,
              })
              .setRanges([fSheet.getRange(bar.range).getRange()])
              .build();
            fSheet.addConditionalFormattingRule(rule);
          } catch {
            // Non-fatal
          }
        }
      }

      if (Array.isArray(ext.filters)) {
        for (const filterRange of ext.filters) {
          try {
            const existing = fSheet.getFilter();
            if (existing) existing.remove();
            fSheet.getRange(filterRange).createFilter();
          } catch {
            // Non-fatal
          }
        }
      }

      if (Array.isArray(ext.hyperlinks)) {
        for (const hl of ext.hyperlinks) {
          try {
            const targetSheet = fWorkbook.getSheetByName(hl.sheet);
            if (!targetSheet) continue;
            const url = targetSheet.getUrl();
            const range = fSheet.getRange(hl.cell);
            await range.setHyperLink(url, hl.label, hl.tooltip);
            // Restore styled sidebar font color / remove harsh underline if cell had custom foreground style
            const row = range.getRow();
            const col = range.getColumn();
            const cellStyleRef = sheetMeta.cellData?.[String(row)]?.[String(col)]?.s;
            const resolvedStyle =
              typeof cellStyleRef === 'string' ? snapshot.styles?.[cellStyleRef] : cellStyleRef;
            if (resolvedStyle?.cl?.rgb) {
              range.setFontColor(resolvedStyle.cl.rgb);
            }
          } catch {
            // Non-fatal
          }
        }
      }
    }
  }

  /** Load a workbook snapshot into Univer without triggering human-edit mutation callbacks. */
  loadSnapshot(snapshot: SheetWorkbookData): void {
    if (this.disposed) return;
    this.suppressDepth += 1;
    let decremented = false;
    const release = () => {
      if (decremented) return;
      decremented = true;
      setTimeout(() => {
        this.suppressDepth = Math.max(0, this.suppressDepth - 1);
      }, 220);
    };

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
      const workbook = this.univerAPI.createWorkbook(cloned as unknown as Record<string, unknown>);
      this.activeUnitId = workbook?.getId?.() ?? cloned.id;
      try {
        this.univerAPI.getFormula?.()?.executeCalculation?.();
      } catch {
        // Formula engine starts automatically if manual trigger is unavailable
      }
      void this.applyUiExtensions(cloned).finally(release);
    } catch (err) {
      release();
      throw err;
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

  /** Switch active worksheet tab cleanly from script or UI. */
  activateSheet(sheetNameOrIndex: string | number): boolean {
    const workbook = this.univerAPI.getActiveWorkbook();
    if (!workbook) return false;
    const sheet =
      typeof sheetNameOrIndex === 'number'
        ? workbook.getSheets()[sheetNameOrIndex]
        : workbook.getSheetByName(sheetNameOrIndex);
    if (!sheet) return false;
    sheet.activate();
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
