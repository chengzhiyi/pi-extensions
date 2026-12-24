/**
 * Figma / Lovart magnetic alignment guides during node dragging.
 * Computes exact edge/center alignment within a small snap threshold and renders crisp 1px viewport-space laser lines.
 */
import React from 'react';
import { useViewport } from '@xyflow/react';
import type { CanvasNode } from '../contract/types.ts';

export interface GuideLine {
  orientation: 'v' | 'h';
  pos: number;
  start: number;
  end: number;
}

export interface SnapResult {
  x: number;
  y: number;
  guides: GuideLine[];
}

const SNAP_THRESHOLD = 6;

export function computeSnapAlignment(
  movingId: string,
  pos: { x: number; y: number },
  size: { width: number; height: number },
  allNodes: CanvasNode[],
): SnapResult {
  const others = allNodes.filter((n) => n.id !== movingId && n.type !== 'group');
  if (others.length === 0) return { x: pos.x, y: pos.y, guides: [] };

  let bestDx = SNAP_THRESHOLD + 1;
  let snappedX = pos.x;
  let vGuide: GuideLine | null = null;

  let bestDy = SNAP_THRESHOLD + 1;
  let snappedY = pos.y;
  let hGuide: GuideLine | null = null;

  const mLeft = pos.x;
  const mCenterX = pos.x + size.width / 2;
  const mRight = pos.x + size.width;
  const mTop = pos.y;
  const mCenterY = pos.y + size.height / 2;
  const mBottom = pos.y + size.height;

  for (const o of others) {
    const oLeft = o.x;
    const oCenterX = o.x + o.width / 2;
    const oRight = o.x + o.width;
    const oTop = o.y;
    const oCenterY = o.y + o.height / 2;
    const oBottom = o.y + o.height;

    const xChecks: Array<{ delta: number; targetX: number; guideX: number }> = [
      { delta: oLeft - mLeft, targetX: oLeft, guideX: oLeft },
      { delta: oRight - mRight, targetX: oRight - size.width, guideX: oRight },
      { delta: oCenterX - mCenterX, targetX: oCenterX - size.width / 2, guideX: oCenterX },
      { delta: oRight - mLeft, targetX: oRight, guideX: oRight },
      { delta: oLeft - mRight, targetX: oLeft - size.width, guideX: oLeft },
    ];
    for (const c of xChecks) {
      const dist = Math.abs(c.delta);
      if (dist <= SNAP_THRESHOLD && dist < bestDx) {
        bestDx = dist;
        snappedX = Math.round(c.targetX);
        vGuide = {
          orientation: 'v',
          pos: c.guideX,
          start: Math.min(mTop, oTop) - 18,
          end: Math.max(mBottom, oBottom) + 18,
        };
      }
    }

    const yChecks: Array<{ delta: number; targetY: number; guideY: number }> = [
      { delta: oTop - mTop, targetY: oTop, guideY: oTop },
      { delta: oBottom - mBottom, targetY: oBottom - size.height, guideY: oBottom },
      { delta: oCenterY - mCenterY, targetY: oCenterY - size.height / 2, guideY: oCenterY },
      { delta: oBottom - mTop, targetY: oBottom, guideY: oBottom },
      { delta: oTop - mBottom, targetY: oTop - size.height, guideY: oTop },
    ];
    for (const c of yChecks) {
      const dist = Math.abs(c.delta);
      if (dist <= SNAP_THRESHOLD && dist < bestDy) {
        bestDy = dist;
        snappedY = Math.round(c.targetY);
        hGuide = {
          orientation: 'h',
          pos: c.guideY,
          start: Math.min(mLeft, oLeft) - 18,
          end: Math.max(mRight, oRight) + 18,
        };
      }
    }
  }

  const guides: GuideLine[] = [];
  if (vGuide) guides.push(vGuide);
  if (hGuide) guides.push(hGuide);
  return { x: snappedX, y: snappedY, guides };
}

export const SmartGuidesOverlay: React.FC<{ guides: GuideLine[] }> = ({ guides }) => {
  const { x, y, zoom } = useViewport();
  if (guides.length === 0) return null;

  return (
    <svg className="pc-smart-guides" aria-hidden="true">
      {guides.map((g, i) => {
        if (g.orientation === 'v') {
          const sx = g.pos * zoom + x;
          const sy1 = g.start * zoom + y;
          const sy2 = g.end * zoom + y;
          return <line key={`v-${i}`} x1={sx} y1={sy1} x2={sx} y2={sy2} className="pc-guide-line" />;
        }
        const sy = g.pos * zoom + y;
        const sx1 = g.start * zoom + x;
        const sx2 = g.end * zoom + x;
        return <line key={`h-${i}`} x1={sx1} y1={sy} x2={sx2} y2={sy} className="pc-guide-line" />;
      })}
    </svg>
  );
};
