# @chengzhiyi/pi-canvas

> **Status: Frozen / Experimental (`"private": true`)** — Excluded from npm publishing and the `pi-webapp` official catalog while the Canvas plugin's product direction is being re-evaluated. Source code is retained in this repository for future reference or redesign.

Self-contained Hosted v2 infinite canvas & Four-Gate Storyboard Review Studio plugin for `pi-webapp`, compatible with Obsidian JSON Canvas 1.0 and built on `@xyflow/react`.

## Highlights

- **JSON Canvas 1.0 Compatible**: Saves and opens standard `.canvas` files in your workspace (`text`, `file`, `link`, and `group` cards) while storing review, lock, and workflow metadata cleanly in backward-compatible `x-pi` extensions.
- **Human-Priority Locking & Upstream Dependency Reruns**: Lock finalized cards so `canvas_patch` never silently overwrites them (conflicting edits become side-by-side Accept / Reject / Fork proposals), and trace upstream `reference` / `flow` edges automatically when asking the agent to regenerate downstream cards.
- **Four-Gate Storyboard Review Studio (Gate 1–4)**:
  - **Gate 1 (Story Beat)**: Tracks Gate 1 beat sheet line & byte budget with a non-blocking amber warning above `150` lines or `6 KB`.
  - **Gate 2 (Storyboard Review)**: Per-card `Pass` / `Revise` status pills with inline revision notes, optional `9:16` central vertical safe-zone overlay (`x ∈ [34.17%, 65.83%]`), and one-click **Send Revise Notes to Agent** batch composer handoff.
  - **Gate 3 (Animatic Preview)**: Lightweight offline overlay player that walks storyboard shots along `flow` edges (falling back to left-to-right spatial order) with timed durations, live script captions, scrubber, and optional local audio playback.
  - **Gate 4 (Structured Video Handoff)**: Emits an ordered Markdown + JSON handoff summary (shots, durations, media paths, captions, audio refs, and review status) for `pi-video`.
- **Workspace File Discovery & Strict Offline CSP**: Discovers `.canvas` files via `workspace.list` with fallback path input on older hosts, supports optional host-provided `workspaceAssetBase` streaming URLs with automatic `read_asset` fallback and Blob URL lifecycle cleanup, and runs under strict `HOSTED_FRAME_CSP` with zero external requests.
