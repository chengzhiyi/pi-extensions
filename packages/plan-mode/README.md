# @chengzhiyi/pi-plan-mode

Read-only Plan Mode for Pi and [pi-webapp](https://github.com/chengzhiyi/pi-webapp), providing structured plan approvals, interactive multi-question clarification, and full-document plan previews over `@chengzhiyi/pi-web-protocol`.

## Install

```bash
pi install npm:@chengzhiyi/pi-plan-mode
```

## Usage

- `/plan` or **Plan Mode** in the composer menu: enter Plan Mode.
- `/plan <task>`: enter Plan Mode and send the task immediately; `/plan on` and `/plan off` toggle explicitly.
- When active, the composer displays a **Plan** badge (hover to turn off).
- Every request in Plan Mode routes through interactive clarification (`ask_user`) or plan approval (`submit_plan`):
  - **Clarifying questions (`ask_user`)**: the agent submits 1–5 questions with 2–5 options each (with optional recommended choices), keyboard navigation, and 1–4000 character custom answers. Answers are submitted as a batch, saved to the session, and used by the agent to produce or revise the plan within the same request. Cancelling aborts the request while keeping Plan Mode active.
  - **Plan approval (`submit_plan`)**: opens the full plan document and replaces the composer with an approval card.
  - **Request revisions**: submit 1–4000 characters of feedback to generate a revised plan in the same request while remaining read-only.
  - **Cancel plan**: records an explicit cancellation decision, aborts the request, and stays in Plan Mode.
  - **Approve & execute**: grants a scoped, in-memory execution permission for that approved revision only (badge switches to **Executing approved plan**). You can stop at any time; read-only Plan Mode resumes after completion, failure, or interruption (retained across automatic retries and revoked at `agent_settled`).
- While an approval card is open, the regular composer remains mounted but hidden and disabled; closing the card restores your unsent draft and attachments (switching sessions clears them).
- If the model finishes without calling `submit_plan` or `ask_user`, Plan Mode retries at most twice within the same request before reporting the miss and staying read-only (network failures and aborts do not retry).

## Preview, persistence, and recovery

- **Web preview**: supports multi-tab, split, floating, fullscreen, and collapsed layouts rendered by the host with code copy, syntax highlighting, tables, and math. On narrow viewports, preview opens fullscreen and can be collapsed to reach the approval card.
- **Session state (`schemaVersion: 2`)**: plan documents (`planId`, `revision`, `callId`) and decisions persist as Pi custom session entries. Page reloads restore active pending approvals and unanswered question drafts (when browser storage is available). Process restarts restore Plan Mode and plan history without faking interrupted tool calls as still pending.
- **Resubmit & resume**: idle, unapproved interrupted plans offer **Resubmit for approval**; the latest approved plan that stopped, failed, or restarted offers **Re-approve and continue** (which inspects existing progress read-only, submits a new revision of the same plan, and resumes only unfinished steps after re-approval). Completed, cancelled, or superseded revisions cannot be resumed, and temporary execution grants never carry across reloads, branch switches, or restarts.
- **Read-only tool boundary**: in Plan Mode, only `read`, `grep`, `find`, `ls`, `submit_plan`, and `ask_user` are permitted. Write tools, shell commands, and unknown tools are blocked at the tool boundary (user-initiated host settings changes are unaffected). Without `pi-webapp`, Pi TUI falls back to native selection prompts; headless print sessions save the plan or questions and stop.

## Package layout

- `src/extension.ts` — Plan Mode state machine, read-only tool enforcement, and approval execution flow.
- `src/state.ts`, `src/questions.ts`, `src/question-drafts.ts` — session entry schema, question validation, and draft persistence.
- `src/client.tsx` — Web v1 browser plugin registration and host interaction bridge.
- `src/ui/` — plan badge, plan card, preview panel, approval card, and question UI components.
- `src/ui/primitives/` — buttons, status dots, document icons, and Markdown summary primitives.

React, Markdown rendering, and `--piw-*` theme tokens are provided by the host.

## License

MIT. See [LICENSE](LICENSE). Parts of the UI primitives and Markdown utilities originate from MIT-licensed [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness); attribution is preserved in `LICENSE`.
