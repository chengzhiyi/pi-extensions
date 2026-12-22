/**
 * ProseMirror CollaborationOverlay extension grafted onto BlockNote's underlying Tiptap editor.
 * Renders non-destructive Decorations for:
 *  1. Open inline comments (warm amber highlights, click to jump to thread)
 *  2. Pending AI suggestions (Feishu-style red strikethrough + green inline preview + ✓/✕ chips)
 */
import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { DocComment, DocSuggestion, TextAnchor } from '../contract/types.ts';
import { type Locale, getCopy } from './i18n.ts';

function stripInlineMarkdown(md: string): string {
  return md
    .replace(/^#{1,4}\s+/gm, '')
    .replace(/^>\s*(\[!(NOTE|TIP|WARNING|IMPORTANT)\]\s*)?/gim, '')
    .replace(/^[-*+]\s+\[[ xX]\]\s+/gm, '')
    .replace(/^[-*+]\s+/gm, '')
    .replace(/^\d+\.\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/\*(.+?)\*/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/==(.+?)==/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

interface FlatTextMap {
  text: string;
  posAt: number[];
}

function buildFlatTextMap(doc: PmNode): FlatTextMap {
  let text = '';
  const posAt: number[] = [];

  doc.descendants((node, pos) => {
    if (node.isText && node.text) {
      for (let i = 0; i < node.text.length; i += 1) {
        text += node.text[i];
        posAt.push(pos + i);
      }
      return false;
    }
    if (node.isBlock && text.length > 0 && !text.endsWith('\n')) {
      text += '\n';
      posAt.push(pos);
    }
    return true;
  });

  return { text, posAt };
}

export function locateAnchorInPmDoc(doc: PmNode, anchor: TextAnchor): { from: number; to: number } | null {
  if (!anchor.quote) return null;
  const map = buildFlatTextMap(doc);
  if (!map.text) return null;

  const queries = [anchor.quote, stripInlineMarkdown(anchor.quote)].filter((q) => q.length > 0);

  for (const query of queries) {
    const matches: Array<{ start: number; end: number }> = [];
    let fromIdx = 0;
    while (fromIdx <= map.text.length) {
      const idx = map.text.indexOf(query, fromIdx);
      if (idx === -1) break;
      matches.push({ start: idx, end: idx + query.length });
      fromIdx = idx + 1;
    }
    if (matches.length === 0) continue;

    let chosen = matches[0]!;
    if (matches.length > 1 && (anchor.before || anchor.after)) {
      const before = anchor.before ? stripInlineMarkdown(anchor.before) : '';
      const after = anchor.after ? stripInlineMarkdown(anchor.after) : '';
      const filtered = matches.filter((m) => {
        const bOk = !before || map.text.slice(Math.max(0, m.start - before.length - 12), m.start).includes(before);
        const aOk = !after || map.text.slice(m.end, Math.min(map.text.length, m.end + after.length + 12)).includes(after);
        return bOk && aOk;
      });
      if (filtered.length > 0) chosen = filtered[0]!;
    }

    const pmFrom = map.posAt[chosen.start];
    const pmLast = map.posAt[chosen.end - 1];
    if (pmFrom !== undefined && pmLast !== undefined) {
      return { from: pmFrom, to: pmLast + 1 };
    }
  }

  return null;
}

export function isAnchorFoundInPmDoc(doc: PmNode, anchor: TextAnchor): boolean {
  if (!anchor.quote) return true;
  return locateAnchorInPmDoc(doc, anchor) !== null;
}

export function findAllMatchesInPmDoc(doc: PmNode, query: string): Array<{ from: number; to: number }> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const map = buildFlatTextMap(doc);
  if (!map.text) return [];
  const lower = map.text.toLowerCase();
  const out: Array<{ from: number; to: number }> = [];
  let idx = 0;
  while (idx <= lower.length) {
    const found = lower.indexOf(needle, idx);
    if (found === -1) break;
    const pmFrom = map.posAt[found];
    const pmLast = map.posAt[found + needle.length - 1];
    if (pmFrom !== undefined && pmLast !== undefined) {
      out.push({ from: pmFrom, to: pmLast + 1 });
    }
    idx = found + Math.max(1, needle.length);
  }
  return out;
}

export interface OverlayState {
  locale: Locale;
  comments: DocComment[];
  suggestions: DocSuggestion[];
  activeCommentId: string | null;
  activeSuggestionId: string | null;
  findQuery: string;
  activeFindIndex: number;
}

export interface OverlayCallbacks {
  onSelectComment: (commentId: string) => void;
  onSelectSuggestion: (suggestionId: string) => void;
  onResolveSuggestion: (suggestionId: string, decision: 'accept' | 'reject') => void;
}

export const OVERLAY_PLUGIN_KEY = new PluginKey<OverlayState>('piDocsOverlay');

function buildDecorations(doc: PmNode, state: OverlayState, callbacks: OverlayCallbacks): DecorationSet {
  const decorations: Decoration[] = [];
  const t = getCopy(state.locale);

  if (state.findQuery.trim()) {
    const matches = findAllMatchesInPmDoc(doc, state.findQuery);
    matches.forEach((m, idx) => {
      decorations.push(
        Decoration.inline(m.from, m.to, {
          class: idx === state.activeFindIndex ? 'pi-find-match pi-find-match-active' : 'pi-find-match',
        }),
      );
    });
  }

  for (const comment of state.comments) {
    if (comment.status !== 'open') continue;
    const range = locateAnchorInPmDoc(doc, comment.anchor);
    if (!range) continue;
    const isActive = comment.id === state.activeCommentId;
    decorations.push(
      Decoration.inline(range.from, range.to, {
        class: isActive ? 'pi-comment-mark pi-comment-mark-active' : 'pi-comment-mark',
        'data-comment-id': comment.id,
      }),
    );
  }

  for (const sug of state.suggestions) {
    if (sug.status !== 'pending') continue;
    const isActive = sug.id === state.activeSuggestionId;
    const range = locateAnchorInPmDoc(doc, sug.anchor);
    const isLongOrMultiline = sug.proposedText.length > 120 || sug.proposedText.includes('\n');

    const makeActionWidget = (pos: number, side: number, showInsertedText: boolean) =>
      Decoration.widget(
        pos,
        () => {
          const wrap = document.createElement('span');
          wrap.className = isActive ? 'pi-sug-inline pi-sug-inline-active' : 'pi-sug-inline';
          wrap.dataset.suggestionId = sug.id;
          wrap.contentEditable = 'false';

          if (showInsertedText && sug.proposedText) {
            const ins = document.createElement('span');
            ins.className = isLongOrMultiline ? 'pi-sug-ins pi-sug-ins-compact' : 'pi-sug-ins';
            ins.textContent = isLongOrMultiline ? t.inlineSuggestionBadge : sug.proposedText;
            ins.title = sug.reason || sug.proposedText;
            ins.addEventListener('click', (e) => {
              e.stopPropagation();
              callbacks.onSelectSuggestion(sug.id);
            });
            wrap.appendChild(ins);
          }

          const acceptBtn = document.createElement('button');
          acceptBtn.type = 'button';
          acceptBtn.className = 'pi-sug-chip pi-sug-chip-accept';
          acceptBtn.textContent = '✓';
          acceptBtn.title = t.acceptTooltip;
          acceptBtn.addEventListener('mousedown', (e) => e.preventDefault());
          acceptBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            callbacks.onResolveSuggestion(sug.id, 'accept');
          });

          const rejectBtn = document.createElement('button');
          rejectBtn.type = 'button';
          rejectBtn.className = 'pi-sug-chip pi-sug-chip-reject';
          rejectBtn.textContent = '✕';
          rejectBtn.title = t.rejectTooltip;
          rejectBtn.addEventListener('mousedown', (e) => e.preventDefault());
          rejectBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            callbacks.onResolveSuggestion(sug.id, 'reject');
          });

          wrap.appendChild(acceptBtn);
          wrap.appendChild(rejectBtn);
          return wrap;
        },
        { side, key: `sug-${sug.id}-${state.locale}` },
      );

    if (range) {
      if (sug.op === 'replace' || sug.op === 'delete') {
        decorations.push(
          Decoration.inline(range.from, range.to, {
            class: isActive ? 'pi-sug-del pi-sug-del-active' : 'pi-sug-del',
            'data-suggestion-id': sug.id,
          }),
        );
        decorations.push(makeActionWidget(range.to, 1, sug.op === 'replace'));
      } else if (sug.op === 'insert_before') {
        decorations.push(makeActionWidget(range.from, -1, true));
      } else {
        decorations.push(makeActionWidget(range.to, 1, true));
      }
    } else if (sug.op === 'append') {
      const endPos = Math.max(1, doc.content.size - 1);
      decorations.push(makeActionWidget(endPos, 1, true));
    }
  }

  return DecorationSet.create(doc, decorations);
}

export function createCollaborationOverlayExtension(callbacks: OverlayCallbacks) {
  return Extension.create({
    name: 'piDocsCollaborationOverlay',

    addProseMirrorPlugins() {
      return [
        new Plugin<OverlayState>({
          key: OVERLAY_PLUGIN_KEY,
          state: {
            init: () => ({
              locale: 'zh',
              comments: [],
              suggestions: [],
              activeCommentId: null,
              activeSuggestionId: null,
              findQuery: '',
              activeFindIndex: 0,
            }),
            apply(tr, prev) {
              const meta = tr.getMeta(OVERLAY_PLUGIN_KEY) as Partial<OverlayState> | undefined;
              return meta ? { ...prev, ...meta } : prev;
            },
          },
          props: {
            decorations(editorState) {
              const overlay = OVERLAY_PLUGIN_KEY.getState(editorState);
              if (!overlay) return DecorationSet.empty;
              return buildDecorations(editorState.doc, overlay, callbacks);
            },
            handleClick(_view, _pos, event) {
              const target = event.target as HTMLElement | null;
              const commentEl = target?.closest?.('[data-comment-id]') as HTMLElement | null;
              if (commentEl?.dataset.commentId) {
                callbacks.onSelectComment(commentEl.dataset.commentId);
                return false;
              }
              const sugEl = target?.closest?.('[data-suggestion-id]') as HTMLElement | null;
              if (sugEl?.dataset.suggestionId) {
                callbacks.onSelectSuggestion(sugEl.dataset.suggestionId);
                return false;
              }
              return false;
            },
          },
        }),
      ];
    },
  });
}
