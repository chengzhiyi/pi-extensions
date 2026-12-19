/**
 * Cross-plugin production link detection & impact evaluation for `@chengzhiyi/pi-docs`.
 * Detects YAML frontmatter `piProduction`, `#shot-xxx`, `[line:L01]`, and `canvas:` / `scene3d:` / `video:` panel links.
 */
import {
  computeChangeImpact,
  hashProductionText,
  normalizeProductionManifest,
  type ProductionChangeImpact,
  type ProductionDocRole,
  type ProductionManifest,
} from '@chengzhiyi/pi-web-protocol';

export interface DocLineRef {
  lineId: string;
  text: string;
  textHash: string;
  lineNumber: number;
}

export interface DocPanelLink {
  plugin: 'canvas' | '3d' | 'video';
  panelKind: 'editor' | 'workspace';
  contentId: string;
  label: string;
}

export interface DocProductionLinks {
  hasLinks: boolean;
  manifestPath: string | null;
  role: ProductionDocRole | null;
  shotIds: string[];
  lines: DocLineRef[];
  panelLinks: DocPanelLink[];
}

export interface DocProductionImpactSummary {
  links: DocProductionLinks;
  changedLineIds: string[];
  impact: ProductionChangeImpact | null;
  panelLinks: DocPanelLink[];
}

const VALID_ROLES = new Set<ProductionDocRole>(['story', 'script', 'character', 'director-notes']);

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function cleanRelativePath(raw: string): string | null {
  const cleaned = stripQuotes(raw).replaceAll('\\', '/').replace(/^\.?\/+/, '');
  if (!cleaned || cleaned.includes('..') || /[\x00-\x1f]/.test(cleaned)) return null;
  return cleaned;
}

function addPanelLink(
  list: DocPanelLink[],
  seen: Set<string>,
  plugin: DocPanelLink['plugin'],
  rawId: string,
  customLabel?: string,
) {
  const trimmed = rawId.trim();
  if (!trimmed) return;
  const prefix = plugin === 'canvas' ? 'canvas:' : plugin === '3d' ? 'scene3d:' : 'video:';
  const contentId = trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
  if (seen.has(contentId)) return;
  seen.add(contentId);
  const panelKind: DocPanelLink['panelKind'] = plugin === 'video' ? 'workspace' : 'editor';
  const shortTarget = contentId.slice(prefix.length).split('/').pop() || contentId;
  const label =
    customLabel ||
    (plugin === 'canvas' ? `Canvas · ${shortTarget}` : plugin === '3d' ? `3D · ${shortTarget}` : `Video · ${shortTarget}`);
  list.push({ plugin, panelKind, contentId, label });
}

interface ParsedFrontmatter {
  bodyStartLine: number;
  manifestPath: string | null;
  role: ProductionDocRole | null;
  canvasRef: string | null;
  scene3dRef: string | null;
  videoRef: string | null;
}

function parseFrontmatter(lines: string[]): ParsedFrontmatter {
  const empty: ParsedFrontmatter = {
    bodyStartLine: 0,
    manifestPath: null,
    role: null,
    canvasRef: null,
    scene3dRef: null,
    videoRef: null,
  };
  if ((lines[0] ?? '').trim() !== '---') return empty;
  let endIdx = -1;
  for (let i = 1; i < Math.min(lines.length, 80); i += 1) {
    if ((lines[i] ?? '').trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx < 0) return empty;

  const result: ParsedFrontmatter = { ...empty, bodyStartLine: endIdx + 1 };
  let inPiProductionBlock = false;

  for (let i = 1; i < endIdx; i += 1) {
    const raw = lines[i] ?? '';
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const isIndented = /^\s+/.test(raw);
    if (!isIndented) {
      inPiProductionBlock = false;
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(raw.trim());
      if (!m) continue;
      const key = m[1]!;
      const val = stripQuotes(m[2] ?? '');
      if (key === 'piProduction') {
        if (!val) {
          inPiProductionBlock = true;
        } else if (val.toLowerCase() === 'true') {
          result.manifestPath = 'production.json';
        } else {
          result.manifestPath = cleanRelativePath(val);
        }
      } else if (key === 'piProductionManifest' && val) {
        result.manifestPath = cleanRelativePath(val);
      }
      continue;
    }

    if (inPiProductionBlock) {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(raw.trim());
      if (!m) continue;
      const key = m[1]!;
      const val = stripQuotes(m[2]!);
      if (key === 'manifest' || key === 'manifestPath') {
        result.manifestPath = cleanRelativePath(val);
      } else if (key === 'role' && VALID_ROLES.has(val as ProductionDocRole)) {
        result.role = val as ProductionDocRole;
      } else if (key === 'canvas' || key === 'canvasId') {
        result.canvasRef = val;
      } else if (key === 'scene3d' || key === 'scene3dPath') {
        result.scene3dRef = val;
      } else if (key === 'video' || key === 'videoId') {
        result.videoRef = val;
      }
    }
  }

  return result;
}

/**
 * Parse cross-plugin production references from Markdown frontmatter and body.
 */
export function parseDocProductionLinks(markdown: string): DocProductionLinks {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const rawLines = normalized.split('\n');
  const fm = parseFrontmatter(rawLines);

  const shotIds: string[] = [];
  const seenShots = new Set<string>();
  const lines: DocLineRef[] = [];
  const seenLines = new Set<string>();
  const panelLinks: DocPanelLink[] = [];
  const seenPanels = new Set<string>();

  if (fm.canvasRef) addPanelLink(panelLinks, seenPanels, 'canvas', fm.canvasRef);
  if (fm.scene3dRef) addPanelLink(panelLinks, seenPanels, '3d', fm.scene3dRef);
  if (fm.videoRef) addPanelLink(panelLinks, seenPanels, 'video', fm.videoRef);

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = fm.bodyStartLine; i < rawLines.length; i += 1) {
    const line = rawLines[i] ?? '';
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;

    // Detect `#shot-xxx` tags (avoid matching markdown heading hashes followed by space)
    for (const m of line.matchAll(/(?:^|[\s([`'"*])#(shot-[a-zA-Z0-9_-]+)/g)) {
      const shotId = m[1]!;
      if (!seenShots.has(shotId)) {
        seenShots.add(shotId);
        shotIds.push(shotId);
      }
    }

    // Detect `[line:L01]` dialogue / voiceover markers and capture spoken text on that line
    const lineMarker = /\[line:([a-zA-Z0-9._-]+)\]\s*(.*)$/.exec(line);
    if (lineMarker) {
      const lineId = lineMarker[1]!;
      if (!seenLines.has(lineId)) {
        seenLines.add(lineId);
        const text = lineMarker[2]!.replace(/\s*#shot-[a-zA-Z0-9_-]+/g, '').trim();
        lines.push({
          lineId,
          text,
          textHash: hashProductionText(text),
          lineNumber: i + 1,
        });
      }
    }

    // Detect explicit panel alias references: canvas:<id>, scene3d:<id-or-path>, video:<id>
    for (const m of line.matchAll(/\b(canvas|scene3d|video):([a-zA-Z0-9._/-]+)/g)) {
      const prefix = m[1]!;
      const target = m[2]!;
      if (prefix === 'canvas') addPanelLink(panelLinks, seenPanels, 'canvas', target);
      else if (prefix === 'scene3d') addPanelLink(panelLinks, seenPanels, '3d', target);
      else if (prefix === 'video') addPanelLink(panelLinks, seenPanels, 'video', target);
    }

    // Detect workspace .pi3d scene paths referenced inline (e.g. `scenes/opening.pi3d`)
    for (const m of line.matchAll(/(?:^|[\s(`'"])((?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+\.pi3d)(?=$|[\s)`'",;])/g)) {
      const p = cleanRelativePath(m[1]!);
      if (p) addPanelLink(panelLinks, seenPanels, '3d', p);
    }
  }

  const hasLinks =
    Boolean(fm.manifestPath) ||
    Boolean(fm.role) ||
    shotIds.length > 0 ||
    lines.length > 0 ||
    panelLinks.length > 0;

  return {
    hasLinks,
    manifestPath: fm.manifestPath,
    role: fm.role,
    shotIds,
    lines,
    panelLinks,
  };
}

/**
 * Compare parsed doc line hashes against a `ProductionManifest` to compute exact incremental impact
 * and enrich jump targets for `canvas:`, `scene3d:`, and `video:` panels.
 */
export function evaluateDocProductionImpact(
  markdown: string,
  rawManifest: ProductionManifest | null,
): DocProductionImpactSummary {
  const links = parseDocProductionLinks(markdown);
  const panelLinks = [...links.panelLinks];
  const seenPanels = new Set(panelLinks.map((p) => p.contentId));

  if (!rawManifest) {
    return { links, changedLineIds: [], impact: null, panelLinks };
  }

  const manifest = normalizeProductionManifest(rawManifest);
  const manifestLineById = new Map(manifest.lines.map((l) => [l.lineId, l]));
  const manifestShotById = new Map(manifest.shots.map((s) => [s.shotId, s]));
  const manifestSceneById = new Map(manifest.scenes.map((s) => [s.sceneId, s]));

  const changedLineIds: string[] = [];
  for (const docLine of links.lines) {
    const existing = manifestLineById.get(docLine.lineId);
    if (!existing || existing.textHash !== docLine.textHash) {
      changedLineIds.push(docLine.lineId);
    }
  }

  // Enrich cross-plugin jump targets from referenced shots/lines in the manifest
  const referencedShotIds = new Set<string>(links.shotIds);
  for (const docLine of links.lines) {
    const ml = manifestLineById.get(docLine.lineId);
    if (ml?.shotId) referencedShotIds.add(ml.shotId);
  }
  for (const shotId of referencedShotIds) {
    const shot = manifestShotById.get(shotId);
    if (!shot) continue;
    if (shot.canvasNodeId) {
      addPanelLink(panelLinks, seenPanels, 'canvas', shot.canvasNodeId, `Canvas · ${shot.shotId}`);
    }
    const scene = manifestSceneById.get(shot.sceneId);
    if (scene?.scene3dPath) {
      addPanelLink(panelLinks, seenPanels, '3d', scene.scene3dPath, `3D · ${scene.title}`);
    }
  }
  if (referencedShotIds.size > 0 && !panelLinks.some((p) => p.plugin === 'video')) {
    const firstShot = [...referencedShotIds][0]!;
    addPanelLink(panelLinks, seenPanels, 'video', firstShot, 'Video Studio');
  }

  const impact =
    changedLineIds.length > 0
      ? computeChangeImpact(manifest, { changedLineIds })
      : null;

  return {
    links,
    changedLineIds,
    impact,
    panelLinks,
  };
}
