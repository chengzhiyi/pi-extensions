/**
 * Slide-over Version History drawer with word-level diff preview and one-click restore.
 * Uses browser-safe `diffArrays` directly so it stays 100% free of Node builtins.
 */
import { diffArrays } from 'diff';
import { History, RotateCcw, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { DiffSegment, DocRevisionSnapshot } from '../contract/types.ts';
import { type Locale, formatRelativeTime, getCopy, historyKindLabel } from './i18n.ts';

interface HistoryDrawerProps {
  locale: Locale;
  history: DocRevisionSnapshot[];
  currentMarkdown: string;
  currentRev: number;
  busy: boolean;
  onRestore: (targetRev: number) => Promise<void>;
  onClose: () => void;
}

function computeBrowserDiff(before: string, after: string): DiffSegment[] {
  if (before === after) return before ? [{ kind: 'equal', text: before }] : [];
  if (!before) return [{ kind: 'insert', text: after }];
  if (!after) return [{ kind: 'delete', text: before }];
  const tokenize = (text: string) =>
    text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]|[A-Za-z0-9_'-]+|\s+|[^\sA-Za-z0-9_\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) ?? [text];
  const parts = diffArrays(tokenize(before), tokenize(after));
  const merged: DiffSegment[] = [];
  for (const part of parts) {
    const kind: DiffSegment['kind'] = part.added ? 'insert' : part.removed ? 'delete' : 'equal';
    const text = part.value.join('');
    if (!text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.kind === kind) prev.text += text;
    else merged.push({ kind, text });
  }
  return merged;
}

export function HistoryDrawer({
  locale,
  history,
  currentMarkdown,
  currentRev,
  busy,
  onRestore,
  onClose,
}: HistoryDrawerProps) {
  const t = getCopy(locale);
  const reversed = useMemo(() => [...history].reverse(), [history]);
  const [selectedRev, setSelectedRev] = useState<number | null>(() => {
    const previous = reversed.find((h) => h.rev !== currentRev);
    return previous?.rev ?? reversed[0]?.rev ?? null;
  });

  const selected = useMemo(
    () => reversed.find((h) => h.rev === selectedRev) ?? reversed[0] ?? null,
    [reversed, selectedRev],
  );

  const diffSegments = useMemo(() => {
    if (!selected) return [];
    return computeBrowserDiff(currentMarkdown, selected.markdown);
  }, [currentMarkdown, selected]);

  return (
    <aside className="pi-review-panel pi-history-drawer" aria-label={t.historyTitle} data-testid="history-drawer">
      <div className="pi-drawer-head">
        <div className="pi-drawer-title">
          <History size={15} />
          <span>{t.historyTitle}</span>
        </div>
        <button type="button" className="pi-icon-btn pi-icon-btn-xs" onClick={onClose} title={t.cancel}>
          <X size={14} />
        </button>
      </div>

      {reversed.length === 0 ? (
        <div className="pi-review-empty">
          <div className="pi-review-empty-title">{t.historyEmpty}</div>
        </div>
      ) : (
        <div className="pi-history-body">
          <div className="pi-history-list">
            {reversed.map((snap) => {
              const isCurrent = snap.rev === currentRev;
              const isSelected = selected?.rev === snap.rev;
              return (
                <button
                  key={snap.rev}
                  type="button"
                  className={isSelected ? 'pi-history-item pi-history-item-active' : 'pi-history-item'}
                  onClick={() => setSelectedRev(snap.rev)}
                >
                  <div className="pi-history-item-top">
                    <span className="pi-history-kind">{historyKindLabel(snap.kind, locale)}</span>
                    <span className="pi-history-time">
                      {isCurrent ? t.historyCurrent : formatRelativeTime(snap.timestamp, locale)}
                    </span>
                  </div>
                  {snap.summary && <div className="pi-history-summary">{snap.summary}</div>}
                </button>
              );
            })}
          </div>

          {selected && (
            <div className="pi-history-preview">
              <div className="pi-history-preview-head">
                <span>{formatRelativeTime(selected.timestamp, locale)}</span>
                {selected.rev !== currentRev && (
                  <button
                    type="button"
                    className="pi-btn pi-btn-primary pi-btn-sm"
                    data-testid="revert-to-rev"
                    disabled={busy}
                    onClick={() => void onRestore(selected.rev)}
                  >
                    <RotateCcw size={12} />
                    <span>{t.historyRestore}</span>
                  </button>
                )}
              </div>
              <div className="pi-diff-box pi-history-diff">
                {diffSegments.length === 0 ? (
                  <span className="pi-rail-empty">{t.historySelectHint}</span>
                ) : (
                  diffSegments.map((seg, idx) => (
                    <span
                      key={idx}
                      className={
                        seg.kind === 'delete'
                          ? 'pi-diff-del'
                          : seg.kind === 'insert'
                            ? 'pi-diff-ins'
                            : 'pi-diff-eq'
                      }
                    >
                      {seg.text}
                    </span>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
