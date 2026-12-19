# @chengzhiyi/pi-docs

Self-contained Hosted v2 collaborative Markdown document plugin for `pi-webapp`, built on Tiptap / ProseMirror.

## Highlights

- **Feishu-style Block Editor**: Headings (H1–H4), `/`-command block menu, GFM tables, checklists, code blocks, quotes, and Callouts (`> [!NOTE]`, `> [!TIP]`, `> [!WARNING]`, `> [!IMPORTANT]`).
- **Auto Outline (TOC) & Workspace `.md` Sync**: Opens and commits native workspace `.md` files with SHA-256 conflict protection; metadata (comments, suggestions, revision history) stays in plugin state without polluting your Markdown source.
- **Inline Comments -> Batch Dispatch to AI**: Select any passage to add review comments or ask AI directly, or batch-send all open comments into the main chat in one click.
- **Red/Green AI Suggestions (Accept / Reject)**: Agent edits via `doc_patch` appear in-place as red/green ProseMirror Decorations and side-panel cards — never silently overwriting human edits.
- **One-Click Copy for Feishu / Notion**: Copies clean styled HTML + Markdown to the clipboard.
- **Strict Offline CSP**: Zero external network requests, zero `unsafe-eval`, zero runtime `<style>` tags.
