# @chengzhiyi/pi-sheets

Self-contained hosted v2 spreadsheet plugin for `pi-webapp`, powered by the open-source Apache-2.0 **Univer Sheets Core** engine (`@univerjs/preset-sheets-core`) and **ExcelJS** (MIT).

## Highlights

- **Zero-intrusion hosted v2 plugin**: integrates with `pi-webapp` via `piWebapp.apiVersion: 2`, `PI_WEBAPP_HOSTED_DEV_ROOTS`, or `register-external` with zero host source modifications.
- **Offline-bundled Univer Sheets canvas**: supports multi-sheet workbooks, live Excel formula calculation (`=SUM`, `=AVERAGE`, `=IF`, `=SUMIF`, `=SUMIFS`, `=COUNTIFS`, `=AVERAGEIFS`, `=REPT`, cross-sheet references, etc.), system-grade layout & styling (merges, borders, custom row heights, hidden gridlines/headers, App View toggle, dropdown validation, conditional formatting data bars, auto-filters, and sheet hyperlinks), light/dark theme sync, and `en` / `zh` locales under strict `HOSTED_FRAME_CSP` with zero external CDN requests.
- **Human-edit conflict protection**: every cell edited by the user on the canvas is automatically tracked and protected. When the Agent runs `sheet_patch` targeting any protected cell, silent overwrite is blocked and a reviewable diff proposal is surfaced in the UI so the user can **Apply non-conflicting changes** or **Keep original**.
- **Local CSV / XLSX / `.pisheet` round-trip**: import messy workspace `.csv`, `.xlsx`, or `.pisheet` files, compute formulas headlessly in Node and live on canvas, and export standard `.xlsx` (with formulas + cached values), `.csv`, and `.pisheet` files back to the local workspace.
- **Strictly open-source dependencies**: build-time license gate forbids `@univerjs-pro/*` and commercial/GPL-only packages and emits full license attributions into `dist/THIRD-PARTY-NOTICES.txt`.

## Agent Tools

| Tool | Readonly | Description |
| --- | --- | --- |
| `sheet_read` | Yes | List workspace workbooks (omit `docId`) or inspect sheets, values, formulas, locked coordinates, and pending proposals |
| `sheet_create` | No | Create a multi-sheet workbook with rows, A1 cells, formulas, styles, column widths, and optional immediate workspace save |
| `sheet_import_csv` | No | Import a workspace `.csv`, `.xlsx`, or `.pisheet` file (or raw CSV text) into a new workbook or merge into an existing workbook |
| `sheet_patch` | No | Apply structured ops (`set_cells`, `append_rows`, `clear_range`, `add_sheet`, `rename_sheet`, `delete_sheet`, `set_column_widths`); queues a diff proposal instead of overwriting human-edited cells |
| `sheet_export` | No | Export a workbook to workspace `.xlsx`, `.csv`, or `.pisheet` via `workspace.commit` |

## Commands

Run from the repository root:

```sh
pnpm --filter @chengzhiyi/pi-sheets check
pnpm --filter @chengzhiyi/pi-sheets build
pnpm --filter @chengzhiyi/pi-sheets test
pnpm --filter @chengzhiyi/pi-sheets demo
pnpm --filter @chengzhiyi/pi-sheets test:csp
```

## Loading in `pi-webapp` (Zero Host Changes)

Build the plugin first (`pnpm --filter @chengzhiyi/pi-sheets build`), then point `pi-webapp` at `packages/sheets` via `PI_WEBAPP_HOSTED_DEV_ROOTS` or register the packed tarball through `register-external`.
