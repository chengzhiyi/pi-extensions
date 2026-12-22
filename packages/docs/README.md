# @chengzhiyi/pi-docs

Self-contained Hosted v2 collaborative Markdown document workbench native to `pi-webapp`, built on BlockNote 0.58 and ProseMirror.

## Highlights

- **Designed for `pi-webapp`**: Cleanly separates the `Docs` Home tab (search, recent docs, templates, workspace `.md` tree) from distraction-free `editor` tabs (default-closed drawers, 90% paper canvas, floating left-margin outline ticks, and native host `palette` harmony).
- **Live `π` Orb Symbiosis (`reportContext`)**: Automatically reports the active document and selected passage to `pi-webapp`'s floating `π` composer orb so pressing `⌘J` lets you co-edit naturally without copying IDs or snippets.
- **Zero-Disruption Block Editing & Lossless Markdown**: Supports headings, `/` slash commands, interactive tables, checklists, Shiki code blocks, offline image embeds, and native Callout blocks (`> [!NOTE]`, `> [!TIP]`, `> [!WARNING]`, `> [!IMPORTANT]`), while unifying the borderless title with leading `# H1` and preserving YAML frontmatter losslessly.
- **Foolproof Auto-Save & Disk Conflict Recovery**: Bound workspace `.md` files auto-save silently with SHA-256 protection; external disk edits surface an actionable recovery bar (reload with automatic history backup, overwrite via safe read-then-CAS, or save as).
- **Reviewable AI Co-Editing**: Selection toolbar includes 1-click AI rewrite presets (`Tighten`, `Polish`, `Expand`, `Translate`, `To bullets`) and inline comments (single or batch dispatch). Agent edits arrive as non-destructive red/green suggestions in an auto-opening/auto-closing Review Drawer that resolves linked comments upon acceptance.
- **Version History, Find & Export**: Slide-over Version History with word-level diff preview, in-doc Find (`⌘F`), `⌘S` save, `⌘\` drawer toggle, one-click Copy for Feishu / Notion, and `.md` / `.html` export.
- **Strict Offline CSP**: Zero external network requests, zero `unsafe-eval`, zero runtime `<style>` tags.
