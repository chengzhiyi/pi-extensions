/**
 * Hosted v2 Agent tool descriptors for `@chengzhiyi/pi-canvas`.
 */
import type { HostedToolDescriptor } from '@chengzhiyi/pi-web-protocol';

export function canvasTools(): HostedToolDescriptor[] {
  return [
    {
      name: 'canvas_guide',
      label: 'Canvas Guide',
      description:
        'Return the JSON Canvas 1.0 + `x-pi` schema, upstream-dependency rerun conventions, human-lock rules, and `pi-3d`/`pi-video` asset handoff guidance.',
      action: 'guide',
      readonly: true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: 'canvas_read',
      label: 'Read Canvas',
      description:
        'Read the active infinite canvas (or open a workspace `.canvas` file), including nodes, edges, current human selection, and optional upstream dependency context for a target node.',
      action: 'read',
      readonly: true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          canvasId: { type: 'string', description: 'Optional canvas draft ID; defaults to the active canvas.' },
          path: { type: 'string', description: 'Optional workspace-relative `.canvas` path (e.g. `canvases/arch.canvas`).' },
          nodeId: { type: 'string', description: 'Optional target node ID to inspect with its incoming upstream dependencies.' },
          includeUpstream: { type: 'boolean', description: 'When true with `nodeId`, traverses incoming edges and returns all upstream texts and file paths.' },
        },
      },
    },
    {
      name: 'canvas_create',
      label: 'Create Canvas',
      description:
        'Create a new infinite canvas (blank, research, or storyboard template, or with initial `nodes` and `edges`). Returns a `canvas:<id>` panel link.',
      action: 'create',
      readonly: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', description: 'Canvas title.' },
          template: {
            type: 'string',
            enum: ['blank', 'research', 'storyboard'],
            description: 'Optional starter template (defaults to `blank`).',
          },
          nodes: {
            type: 'array',
            items: { type: 'object' },
            description: 'Optional initial JSON Canvas nodes (`text`, `file`, `link`, `group`).',
          },
          edges: {
            type: 'array',
            items: { type: 'object' },
            description: 'Optional initial edges connecting nodes (`fromNode`, `toNode`, `label`, `x-pi.semantic`).',
          },
          autoLayout: { type: 'boolean', description: 'If true, runs deterministic topological layout on the initial nodes.' },
          workspacePath: { type: 'string', description: 'Optional workspace-relative `.canvas` path to save immediately.' },
        },
      },
    },
    {
      name: 'canvas_patch',
      label: 'Patch Canvas',
      description:
        'Incrementally add, update, or remove nodes and edges on an infinite canvas. Human-locked nodes (`x-pi.locked: true`) are NEVER silently overwritten; conflicting updates are recorded as reviewable proposals in the UI, and downstream dependents of modified nodes are marked `stale`.',
      action: 'patch',
      readonly: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          canvasId: { type: 'string', description: 'Target canvas ID; defaults to the active canvas.' },
          note: { type: 'string', description: 'Short summary shown in history and proposal banners.' },
          title: { type: 'string', description: 'Optional new canvas title.' },
          upsertNodes: {
            type: 'array',
            items: { type: 'object' },
            description:
              'Nodes to add or update (each needs `id`, `type`: `text`|`file`|`link`|`group`, and type fields like `text`/`file`/`label`, optional `x`/`y`/`width`/`height`/`color`/`x-pi`).',
          },
          removeNodeIds: { type: 'array', items: { type: 'string' } },
          upsertEdges: {
            type: 'array',
            items: { type: 'object' },
            description: 'Edges to add or update (`id`, `fromNode`, `toNode`, optional `fromSide`, `toSide`, `label`, `x-pi: { semantic: "reference"|"flow"|"derived" }`).',
          },
          removeEdgeIds: { type: 'array', items: { type: 'string' } },
          asProposal: {
            type: 'boolean',
            description: 'When true, newly added nodes carry a reviewable AI proposal badge for explicit human accept/reject.',
          },
          autoLayout: {
            type: 'boolean',
            description: 'When true, automatically arranges unlocked nodes cleanly after applying the patch.',
          },
        },
      },
    },
    {
      name: 'canvas_layout',
      label: 'Layout Canvas',
      description:
        'Deterministically arrange canvas nodes in topological layers (`LR` or `TB`) without overlapping. Human-locked nodes keep their exact coordinates by default.',
      action: 'layout',
      readonly: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          canvasId: { type: 'string', description: 'Target canvas ID; defaults to the active canvas.' },
          direction: { type: 'string', enum: ['LR', 'TB'], description: 'Flow direction (`LR` left-to-right or `TB` top-to-bottom).' },
          respectLocked: { type: 'boolean', description: 'Defaults to true so human-locked cards stay fixed.' },
        },
      },
    },
    {
      name: 'canvas_save',
      label: 'Save Canvas',
      description: 'Commit the active infinite canvas as a standard Obsidian-compatible `.canvas` file in the workspace with conflict-safe SHA-256 hash verification.',
      action: 'save',
      readonly: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          canvasId: { type: 'string', description: 'Target canvas ID; defaults to the active canvas.' },
          path: { type: 'string', description: 'Optional workspace-relative `.canvas` path (defaults to `canvases/<slug>.canvas`).' },
        },
      },
    },
  ];
}

export function canvasGuideText(): string {
  return [
    '# pi-canvas Guide (JSON Canvas 1.0 + AI Director Board)',
    '',
    '## Node Types',
    '- `text`: Markdown card (`{ id, type: "text", text, x, y, width, height, color?, "x-pi"?: { title, role, locked, prompt } }`)',
    '- `file`: Workspace file or multimodal asset (`{ id, type: "file", file: "canvases/hero.png", ... }`). Supports `.md`, `.pi3d`, `.json`, `.png`, `.jpg`, `.webp`, `.svg`, `.mp4`, `.webm`, `.mp3`, `.wav`.',
    '- `link`: External/reference link card (`{ id, type: "link", url, ... }`).',
    '- `group`: Visual container (`{ id, type: "group", label, x, y, width, height, color? }`).',
    '',
    '## Edge Semantics (`x-pi.semantic`)',
    '- `reference`: Upstream context dependency (e.g. locked character sheet, script, or architecture constraint).',
    '- `flow`: Sequential progression (e.g. Shot 1 -> Shot 2 -> Video assembly).',
    '- `derived`: Alternative version / comparison branch.',
    '',
    '## Four-Gate Storyboard & 4-Plugin Production Links (`x-pi`)',
    '- `x-pi.gate`: `1` (Story Beat / Locked Refs), `2` (Storyboard Shot), `3` (Animatic Frame/Audio), or `4` (Final Render Handoff).',
    '- `x-pi.gateReview`: `{ status: "pending" | "pass" | "revise", note?, durationSec?, caption?, audioRef? }`.',
    '- Production links: `shotId`, `sceneId`, `scene3dPath` (`.pi3d`), `docRef` (`doc:...` or `.md`), `lineIds[]`, `cameraId` enable one-click jumps to `pi-docs`/`pi-3d`/`pi-video` and incremental `computeChangeImpact` tracking.',
    '- Keep Gate 1 story beat text cards concise (`<= 150` lines / `<= 6 KB`) before fanning out Gate 2 renders.',
    '',
    '## Human-Priority Locking & Rerun Workflow',
    '1. Always call `canvas_read(nodeId, includeUpstream: true)` when asked to generate or rerun a specific card so you honor all connected reference nodes (texts and workspace asset paths).',
    '2. Never assume a locked node (`x-pi.locked: true`) can be silently overwritten: `canvas_patch` automatically turns updates to locked nodes into UI review proposals (`accept` / `reject` / `fork`).',
    '3. When generating images/videos/3D renders with other tools (e.g. `pi-3d` or image/video MCP tools), save the output into the workspace and attach it to the canvas as a `file` node connected via `derived` or `flow`.',
    '4. Pass `autoLayout: true` on `canvas_create` or `canvas_patch` when adding multiple nodes so cards never overlap.',
  ].join('\n');
}
