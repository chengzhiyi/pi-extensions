/**
 * Built-in style-neutral starter templates for `@chengzhiyi/pi-canvas`:
 * - `blank`: Clean empty infinite canvas
 * - `research`: Spatial thinking & technical architecture research board
 * - `storyboard`: Four-Gate storyboard review studio (Gate 1 Beat -> Gate 2 Shots -> Gate 3 Animatic -> Gate 4 Render)
 */
import type { CanvasDocument, PiCanvasTemplateName } from './types.ts';

export type CanvasTemplateId = PiCanvasTemplateName;

export function createTemplateDocument(template: CanvasTemplateId = 'blank', title?: string): CanvasDocument {
  if (template === 'generic-pipeline') {
    return {
      'x-pi': { version: 2, title: title || 'Generic Workflow Pipeline', template: 'generic-pipeline', assetManifestPath: 'assets/manifest.json' },
      nodes: [
        {
          id: 'step-brief',
          type: 'file',
          file: 'docs/brief.md',
          x: 60, y: 100, width: 300, height: 190, color: '1',
          'x-pi': { title: 'Step 1 · Brief & Specs', role: 'step', pluginHint: '@chengzhiyi/pi-docs', runMode: 'agent', locked: false, runState: 'idle' },
        },
        {
          id: 'step-draft',
          type: 'file',
          file: 'diagrams/draft.excalidraw',
          x: 430, y: 100, width: 300, height: 190, color: '2',
          'x-pi': { title: 'Step 2 · Visual Draft', role: 'step', pluginHint: '@chengzhiyi/pi-excalidraw', runMode: 'agent', locked: false, runState: 'idle' },
        },
        {
          id: 'step-output',
          type: 'file',
          file: 'outputs/final.md',
          x: 800, y: 100, width: 300, height: 190, color: '4',
          'x-pi': { title: 'Step 3 · Final Deliverable', role: 'output', pluginHint: '@chengzhiyi/pi-docs', runMode: 'agent', locked: false, runState: 'idle' },
        },
      ],
      edges: [
        { id: 'e-gp1', fromNode: 'step-brief', fromSide: 'right', toNode: 'step-draft', toSide: 'left', label: 'flow', 'x-pi': { semantic: 'flow' } },
        { id: 'e-gp2', fromNode: 'step-draft', fromSide: 'right', toNode: 'step-output', toSide: 'left', label: 'flow', 'x-pi': { semantic: 'flow' } },
      ],
    };
  }

  if (template === 'story-excalidraw-3d-video') {
    return {
      'x-pi': { version: 2, title: title || 'Story → Excalidraw → 3D → Video', template: 'story-excalidraw-3d-video', assetManifestPath: 'assets/manifest.json' },
      nodes: [
        {
          id: 'node-script',
          type: 'file',
          file: 'episodes/ep01/01-beat.md',
          x: 60, y: 100, width: 310, height: 200, color: '1',
          'x-pi': {
            title: '第 1 步：故事骨架 (Docs)',
            role: 'step',
            pluginHint: '@chengzhiyi/pi-docs',
            runMode: 'agent',
            locked: false,
            runState: 'idle',
            gate: 1,
            templateMeta: { gate: 1, reviewStatus: 'pending' },
          },
        },
        {
          id: 'node-protagonist-ref',
          type: 'file',
          file: 'assets/characters/protagonist/rig.glb',
          x: 60, y: 360, width: 310, height: 170, color: '3',
          'x-pi': {
            title: '共享角色资产（可锁定版本）',
            role: 'asset-ref',
            pinMode: 'latest',
            pluginHint: '@chengzhiyi/pi-3d',
            locked: true,
          },
        },
        {
          id: 'node-storyboard',
          type: 'file',
          file: 'episodes/ep01/02-storyboard.excalidraw',
          x: 440, y: 100, width: 310, height: 200, color: '2',
          'x-pi': {
            title: '第 2 步：手绘分镜验题 (Excalidraw)',
            role: 'step',
            pluginHint: '@chengzhiyi/pi-excalidraw',
            runMode: 'agent',
            locked: false,
            runState: 'idle',
            gate: 2,
            templateMeta: { gate: 2, reviewStatus: 'pending' },
          },
        },
        {
          id: 'node-stage-3d',
          type: 'file',
          file: 'episodes/ep01/main.pi3d',
          x: 820, y: 100, width: 310, height: 200, color: '4',
          'x-pi': {
            title: '第 3 步：3D 舞台与表演 (3D Stage)',
            role: 'step',
            pluginHint: '@chengzhiyi/pi-3d',
            runMode: 'agent',
            locked: false,
            runState: 'idle',
            gate: 3,
            templateMeta: { gate: 3, reviewStatus: 'pending' },
          },
        },
        {
          id: 'node-render-video',
          type: 'file',
          file: 'renders/ep01/scene-main.mp4',
          x: 1200, y: 100, width: 320, height: 210, color: '5',
          'x-pi': {
            title: '第 4 步：无头渲染与成片 (Video Job)',
            role: 'step',
            pluginHint: '@chengzhiyi/pi-video',
            runMode: 'job',
            jobSpec: {
              pluginId: '@chengzhiyi/pi-video',
              action: 'video_render_scene3d',
              params: { scenePath: 'episodes/ep01/main.pi3d', fps: 30 },
            },
            targetNode: 'local',
            locked: false,
            runState: 'idle',
            gate: 4,
            templateMeta: { gate: 4, reviewStatus: 'pending' },
          },
        },
      ],
      edges: [
        { id: 'e-sv1', fromNode: 'node-script', fromSide: 'right', toNode: 'node-storyboard', toSide: 'left', label: 'beat', 'x-pi': { semantic: 'flow' } },
        { id: 'e-sv2', fromNode: 'node-storyboard', fromSide: 'right', toNode: 'node-stage-3d', toSide: 'left', label: 'storyboard', 'x-pi': { semantic: 'flow' } },
        { id: 'e-sv3', fromNode: 'node-protagonist-ref', fromSide: 'right', toNode: 'node-stage-3d', toSide: 'left', label: 'character ref', 'x-pi': { semantic: 'reference' } },
        { id: 'e-sv4', fromNode: 'node-stage-3d', fromSide: 'right', toNode: 'node-render-video', toSide: 'left', label: 'render', 'x-pi': { semantic: 'flow' } },
      ],
    };
  }

  if (template === 'research') {
    return {
      'x-pi': { version: 1, title: title || 'Research & Architecture', template: 'research' },
      nodes: [
        {
          id: 'grp-context',
          type: 'group',
          label: 'Context & Constraints (Locked Facts)',
          x: 40,
          y: 40,
          width: 340,
          height: 390,
          color: '1',
        },
        {
          id: 'grp-options',
          type: 'group',
          label: 'Options & Trade-offs',
          x: 430,
          y: 40,
          width: 650,
          height: 390,
          color: '4',
        },
        {
          id: 'res-problem',
          type: 'text',
          x: 70,
          y: 95,
          width: 280,
          height: 150,
          color: '1',
          text: '### Problem & Goals\n- Define the core question or system requirement here\n- Double-click any card to edit Markdown directly\n- Locked cards cannot be overwritten by the agent without review',
          'x-pi': { title: 'Problem Statement', role: 'note', locked: true, origin: 'human' },
        },
        {
          id: 'res-constraints',
          type: 'text',
          x: 70,
          y: 265,
          width: 280,
          height: 135,
          color: '3',
          text: '### Constraints\n- Latency, security, or compatibility boundaries\n- Drop specs or reference files onto the canvas to link as upstream context',
          'x-pi': { title: 'Constraints', role: 'asset-ref', locked: true, origin: 'human' },
        },
        {
          id: 'res-opt-a',
          type: 'text',
          x: 465,
          y: 95,
          width: 270,
          height: 145,
          color: '2',
          text: '### Option A (Minimal)\n- Lightweight footprint and fast delivery\n- Select this card and click Agent Generate to expand using upstream constraints',
          'x-pi': { title: 'Option A', role: 'note', origin: 'human' },
        },
        {
          id: 'res-opt-b',
          type: 'text',
          x: 465,
          y: 265,
          width: 270,
          height: 135,
          color: '5',
          text: '### Option B (Extensible)\n- Higher upfront cost for broader extensibility\n- Compare side by side before committing',
          'x-pi': { title: 'Option B', role: 'note', origin: 'human' },
        },
        {
          id: 'res-decision',
          type: 'text',
          x: 780,
          y: 175,
          width: 270,
          height: 165,
          color: '4',
          text: '### Decision & Next Steps\n1. Summarize trade-offs across options\n2. Capture verifiable milestones\n3. Save to workspace as a `.canvas` file',
          'x-pi': { title: 'Decision Summary', role: 'output', origin: 'human' },
        },
      ],
      edges: [
        { id: 'e-r1', fromNode: 'res-problem', fromSide: 'right', toNode: 'res-opt-a', toSide: 'left', label: 'informs', 'x-pi': { semantic: 'reference' } },
        { id: 'e-r2', fromNode: 'res-constraints', fromSide: 'right', toNode: 'res-opt-a', toSide: 'left', 'x-pi': { semantic: 'reference' } },
        { id: 'e-r3', fromNode: 'res-constraints', fromSide: 'right', toNode: 'res-opt-b', toSide: 'left', 'x-pi': { semantic: 'reference' } },
        { id: 'e-r4', fromNode: 'res-opt-a', fromSide: 'right', toNode: 'res-decision', toSide: 'left', label: 'compare', 'x-pi': { semantic: 'flow' } },
        { id: 'e-r5', fromNode: 'res-opt-b', fromSide: 'right', toNode: 'res-decision', toSide: 'left', label: 'compare', 'x-pi': { semantic: 'flow' } },
      ],
    };
  }

  if (template === 'storyboard') {
    return {
      'x-pi': { version: 1, title: title || 'Storyboard Studio', template: 'storyboard' },
      nodes: [
        {
          id: 'grp-assets',
          type: 'group',
          label: 'Gate 1 · Story Beat & Locked Visual Assets',
          x: 40,
          y: 40,
          width: 340,
          height: 430,
          color: '1',
        },
        {
          id: 'grp-shots',
          type: 'group',
          label: 'Gate 2–3 · Storyboard Shots & Animatic Flow',
          x: 430,
          y: 40,
          width: 970,
          height: 430,
          color: '4',
        },
        {
          id: 'sb-script',
          type: 'text',
          x: 70,
          y: 95,
          width: 280,
          height: 170,
          color: '1',
          text: '### Gate 1 · Story Beat Sheet\nKeep the beat outline concise (<= 150 lines / 6 KB) before generating frames.\n- **Beat 1 (Hook)**: Open with one clear question or contrast\n- **Beat 2 (Turn)**: Show the core mechanism or turning point\n- **Beat 3 (Payoff)**: Deliver the takeaway cleanly',
          'x-pi': {
            title: 'Gate 1 · Story Beat',
            role: 'script',
            locked: true,
            origin: 'human',
            gate: 1,
            gateReview: { status: 'pending' },
          },
        },
        {
          id: 'sb-character',
          type: 'text',
          x: 70,
          y: 285,
          width: 280,
          height: 160,
          color: '3',
          text: '### 角色与画风设定 / Style & Visual Reference\n- Drop palette, framing, or style reference images onto the canvas\n- Keep key focal subjects inside the central 9:16 safe zone\n- Downstream shots inherit locked reference cards automatically',
          'x-pi': {
            title: 'Style & Visual Reference',
            role: 'asset-ref',
            locked: true,
            origin: 'human',
            gate: 1,
            gateReview: { status: 'pending' },
          },
        },
        {
          id: 'sb-shot-1',
          type: 'text',
          x: 465,
          y: 110,
          width: 280,
          height: 220,
          color: '2',
          text: '### Shot 01 · Opening Hook\n- **Framing**: Medium establishing shot\n- **Duration**: 3s\n- Toggle `9:16` safe zone, mark `Pass` / `Revise`, or click **Agent Generate** to render a frame',
          'x-pi': {
            title: 'Shot 01 · Opening Hook',
            role: 'shot',
            prompt: 'Generate Shot 01 frame following the locked story beat and visual reference.',
            origin: 'human',
            gate: 2,
            gateReview: {
              status: 'pending',
              durationSec: 3,
              caption: 'Shot 01: Open with a clear visual hook framed inside the 9:16 safe zone.',
            },
          },
        },
        {
          id: 'sb-shot-2',
          type: 'text',
          x: 785,
          y: 110,
          width: 280,
          height: 220,
          color: '2',
          text: '### Shot 02 · Core Demonstration\n- **Framing**: Close-up detail beat\n- **Duration**: 4s\n- Inherits locked Gate 1 script and style constraints via upstream edges',
          'x-pi': {
            title: 'Shot 02 · Core Demonstration',
            role: 'shot',
            prompt: 'Generate Shot 02 maintaining consistent framing and visual style.',
            origin: 'human',
            gate: 2,
            gateReview: {
              status: 'pending',
              durationSec: 4,
              caption: 'Shot 02: Demonstrate the core turning point with clean visual contrast.',
            },
          },
        },
        {
          id: 'sb-shot-3',
          type: 'text',
          x: 1105,
          y: 110,
          width: 270,
          height: 220,
          color: '2',
          text: '### Shot 03 · Resolution Beat\n- **Framing**: Clean pull-back summary\n- **Duration**: 3s\n- Preview the full sequence in Gate 3 Animatic before final render',
          'x-pi': {
            title: 'Shot 03 · Resolution Beat',
            role: 'shot',
            prompt: 'Generate Shot 03 resolving the narrative arc cleanly.',
            origin: 'human',
            gate: 2,
            gateReview: {
              status: 'pending',
              durationSec: 3,
              caption: 'Shot 03: Land the final takeaway and transition cleanly to Gate 4.',
            },
          },
        },
        {
          id: 'sb-assembly',
          type: 'text',
          x: 1445,
          y: 145,
          width: 270,
          height: 175,
          color: '5',
          text: '### Gate 4 · Final Render Handoff\n- Drop rendered `.png` / `.mp4` / `.mp3` assets onto the board\n- Click **Send to Video** to emit a structured shot list & timing handoff for `pi-video`',
          'x-pi': {
            title: 'Gate 4 · Video Handoff',
            role: 'output',
            origin: 'human',
            gate: 4,
            gateReview: { status: 'pending' },
          },
        },
      ],
      edges: [
        { id: 'e-s1', fromNode: 'sb-script', fromSide: 'right', toNode: 'sb-shot-1', toSide: 'left', label: 'beat', 'x-pi': { semantic: 'reference' } },
        { id: 'e-s2', fromNode: 'sb-character', fromSide: 'right', toNode: 'sb-shot-1', toSide: 'left', label: 'style ref', 'x-pi': { semantic: 'reference' } },
        { id: 'e-s3', fromNode: 'sb-script', fromSide: 'right', toNode: 'sb-shot-2', toSide: 'left', 'x-pi': { semantic: 'reference' } },
        { id: 'e-s4', fromNode: 'sb-character', fromSide: 'right', toNode: 'sb-shot-2', toSide: 'left', 'x-pi': { semantic: 'reference' } },
        { id: 'e-s5', fromNode: 'sb-shot-1', fromSide: 'right', toNode: 'sb-shot-2', toSide: 'left', label: 'flow', 'x-pi': { semantic: 'flow' } },
        { id: 'e-s6', fromNode: 'sb-shot-2', fromSide: 'right', toNode: 'sb-shot-3', toSide: 'left', label: 'flow', 'x-pi': { semantic: 'flow' } },
        { id: 'e-s7', fromNode: 'sb-shot-3', fromSide: 'right', toNode: 'sb-assembly', toSide: 'left', label: 'handoff', 'x-pi': { semantic: 'flow' } },
      ],
    };
  }

  return {
    'x-pi': { version: 1, title: title || 'Untitled Canvas', template: 'blank' },
    nodes: [],
    edges: [],
  };
}
