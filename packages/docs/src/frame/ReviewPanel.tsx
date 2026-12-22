/**
 * Progressive-disclosure right Review Drawer for @chengzhiyi/pi-docs:
 * - Tab 1: Red/Green AI Suggestions (word-level diff, linked comment badge, stale-anchor clarity, Accept/Reject)
 * - Tab 2: Inline Comment threads (per-comment "Send to AI", batch "Send All to AI", replies, resolve/reopen, delete)
 */
import { AlertCircle, Check, GitPullRequest, Link2, MessageSquare, Sparkles, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { DocComment, DocPatchOpKind, DocSuggestion, TextAnchor } from '../contract/types.ts';
import { type Locale, formatRelativeTime, getCopy } from './i18n.ts';

export type ReviewTab = 'suggestions' | 'comments';

interface ReviewPanelProps {
  tab: ReviewTab;
  onTabChange: (tab: ReviewTab) => void;
  locale: Locale;
  suggestions: DocSuggestion[];
  comments: DocComment[];
  activeSuggestionId: string | null;
  activeCommentId: string | null;
  staleSuggestionIds?: Set<string>;
  staleCommentIds?: Set<string>;
  busy: boolean;
  onClose?: () => void;
  onSelectSuggestion: (id: string, anchor: TextAnchor) => void;
  onResolveSuggestion: (decision: 'accept' | 'reject' | 'accept_all' | 'reject_all', id?: string) => Promise<void>;
  onReproposeSuggestion?: (sug: DocSuggestion) => Promise<void>;
  onSelectComment: (id: string, anchor: TextAnchor) => void;
  onReplyComment: (commentId: string, text: string) => Promise<void>;
  onToggleResolveComment: (commentId: string) => Promise<void>;
  onDeleteComment: (commentId: string) => Promise<void>;
  onDispatchSingleCommentToAi?: (comment: DocComment) => Promise<void>;
  onDispatchAllCommentsToAi: () => Promise<void>;
}

function opLabel(op: DocPatchOpKind, t: ReturnType<typeof getCopy>): string {
  switch (op) {
    case 'replace':
      return t.opReplace;
    case 'insert_after':
      return t.opInsertAfter;
    case 'insert_before':
      return t.opInsertBefore;
    case 'delete':
      return t.opDelete;
    case 'append':
      return t.opAppend;
  }
}

export function ReviewPanel({
  tab,
  onTabChange,
  locale,
  suggestions,
  comments,
  activeSuggestionId,
  activeCommentId,
  staleSuggestionIds,
  staleCommentIds,
  busy,
  onClose,
  onSelectSuggestion,
  onResolveSuggestion,
  onReproposeSuggestion,
  onSelectComment,
  onReplyComment,
  onToggleResolveComment,
  onDeleteComment,
  onDispatchSingleCommentToAi,
  onDispatchAllCommentsToAi,
}: ReviewPanelProps) {
  const t = getCopy(locale);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [showResolved, setShowResolved] = useState(false);

  const pendingSuggestions = suggestions.filter((s) => s.status === 'pending');
  const openComments = comments.filter((c) => c.status === 'open');
  const visibleComments = showResolved ? comments : openComments;
  const commentById = useMemo(() => new Map(comments.map((c) => [c.id, c])), [comments]);

  const submitReply = async (commentId: string) => {
    const text = (replyDrafts[commentId] ?? '').trim();
    if (!text) return;
    await onReplyComment(commentId, text);
    setReplyDrafts((prev) => ({ ...prev, [commentId]: '' }));
  };

  return (
    <aside className="pi-review-panel" aria-label="Review panel" data-testid="review-drawer">
      <div className="pi-review-tabs">
        <button
          type="button"
          className={tab === 'suggestions' ? 'pi-review-tab pi-review-tab-active' : 'pi-review-tab'}
          data-testid="tab-suggestions"
          onClick={() => onTabChange('suggestions')}
        >
          <GitPullRequest size={14} />
          <span>{t.suggestions}</span>
          {pendingSuggestions.length > 0 && <span className="pi-badge pi-badge-green">{pendingSuggestions.length}</span>}
        </button>
        <button
          type="button"
          className={tab === 'comments' ? 'pi-review-tab pi-review-tab-active' : 'pi-review-tab'}
          data-testid="tab-comments"
          onClick={() => onTabChange('comments')}
        >
          <MessageSquare size={14} />
          <span>{t.comments}</span>
          {openComments.length > 0 && <span className="pi-badge pi-badge-amber">{openComments.length}</span>}
        </button>
        {onClose && (
          <button
            type="button"
            className="pi-icon-btn pi-icon-btn-xs pi-review-close"
            title={t.cancel}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        )}
      </div>

      {tab === 'suggestions' ? (
        <div className="pi-review-body">
          {pendingSuggestions.length > 0 && (
            <div className="pi-review-batch-bar">
              <button
                type="button"
                className="pi-btn pi-btn-accept pi-btn-sm"
                data-testid="accept-all-suggestions"
                disabled={busy}
                onClick={() => void onResolveSuggestion('accept_all')}
              >
                <Check size={13} />
                <span>
                  {t.acceptAll} ({pendingSuggestions.length})
                </span>
              </button>
              <button
                type="button"
                className="pi-btn pi-btn-ghost pi-btn-sm"
                data-testid="reject-all-suggestions"
                disabled={busy}
                onClick={() => void onResolveSuggestion('reject_all')}
              >
                <X size={13} />
                <span>{t.rejectAll}</span>
              </button>
            </div>
          )}

          {pendingSuggestions.length === 0 ? (
            <div className="pi-review-empty">
              <div className="pi-review-empty-icon">
                <GitPullRequest size={20} />
              </div>
              <div className="pi-review-empty-title">{t.noSuggestions}</div>
              <p className="pi-review-empty-hint">{t.noSuggestionsHint}</p>
            </div>
          ) : (
            <div className="pi-review-list">
              {pendingSuggestions.map((sug) => {
                const isActive = sug.id === activeSuggestionId;
                const isStale = staleSuggestionIds?.has(sug.id) ?? false;
                const linkedComment = sug.commentId ? commentById.get(sug.commentId) : undefined;
                return (
                  <div
                    key={sug.id}
                    className={isActive ? 'pi-sug-card pi-card-active' : 'pi-sug-card'}
                    data-testid={`suggestion-card-${sug.id}`}
                    onClick={() => onSelectSuggestion(sug.id, sug.anchor)}
                  >
                    <div className="pi-sug-card-head">
                      <div className="pi-sug-head-left">
                        <span className="pi-op-tag">{opLabel(sug.op, t)}</span>
                        {linkedComment && (
                          <span className="pi-linked-tag" title={linkedComment.text}>
                            <Link2 size={10} />
                            <span>{t.linkedCommentTag}</span>
                          </span>
                        )}
                      </div>
                      <span className="pi-sug-time">{formatRelativeTime(sug.createdAt, locale)}</span>
                    </div>
                    {isStale && (
                      <div className="pi-stale-badge" data-testid={`stale-sug-${sug.id}`}>
                        <AlertCircle size={12} />
                        <span>{t.staleAnchorBadge}</span>
                      </div>
                    )}
                    {sug.reason && <div className="pi-sug-reason">{sug.reason}</div>}
                    <div className="pi-diff-box">
                      {sug.segments.map((seg, idx) => (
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
                      ))}
                    </div>
                    <div className="pi-sug-card-actions">
                      {isStale && onReproposeSuggestion ? (
                        <>
                          <button
                            type="button"
                            className="pi-btn pi-btn-primary pi-btn-sm"
                            disabled={busy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void onReproposeSuggestion(sug);
                            }}
                          >
                            <Sparkles size={12} />
                            <span>{t.staleAnchorRepropose}</span>
                          </button>
                          <button
                            type="button"
                            className="pi-btn pi-btn-ghost pi-btn-sm"
                            data-testid={`reject-sug-${sug.id}`}
                            disabled={busy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void onResolveSuggestion('reject', sug.id);
                            }}
                          >
                            <span>{t.staleAnchorDismiss}</span>
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="pi-btn pi-btn-accept pi-btn-sm"
                            data-testid={`accept-sug-${sug.id}`}
                            disabled={busy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void onResolveSuggestion('accept', sug.id);
                            }}
                          >
                            <Check size={13} />
                            <span>{t.accept}</span>
                          </button>
                          <button
                            type="button"
                            className="pi-btn pi-btn-ghost pi-btn-sm"
                            data-testid={`reject-sug-${sug.id}`}
                            disabled={busy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void onResolveSuggestion('reject', sug.id);
                            }}
                          >
                            <X size={13} />
                            <span>{t.reject}</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="pi-review-body">
          <div className="pi-review-batch-bar">
            {openComments.length > 0 && (
              <button
                type="button"
                className="pi-btn pi-btn-primary pi-btn-sm"
                data-testid="dispatch-all-comments"
                disabled={busy}
                onClick={() => void onDispatchAllCommentsToAi()}
              >
                <Sparkles size={13} />
                <span>
                  {t.dispatchAllToAi} ({openComments.length})
                </span>
              </button>
            )}
            {comments.length > openComments.length && (
              <button
                type="button"
                className="pi-btn pi-btn-ghost pi-btn-sm"
                onClick={() => setShowResolved((v) => !v)}
              >
                {showResolved ? t.hideResolved : `${t.showResolved} (${comments.length - openComments.length})`}
              </button>
            )}
          </div>

          {visibleComments.length === 0 ? (
            <div className="pi-review-empty">
              <div className="pi-review-empty-icon">
                <MessageSquare size={20} />
              </div>
              <div className="pi-review-empty-title">{t.noComments}</div>
              <p className="pi-review-empty-hint">{t.noCommentsHint}</p>
            </div>
          ) : (
            <div className="pi-review-list">
              {visibleComments.map((comment) => {
                const isActive = comment.id === activeCommentId;
                const isStale = comment.status === 'open' && (staleCommentIds?.has(comment.id) ?? false);
                return (
                  <div
                    key={comment.id}
                    className={
                      isActive
                        ? 'pi-cmt-card pi-card-active'
                        : comment.status === 'resolved'
                          ? 'pi-cmt-card pi-cmt-resolved'
                          : 'pi-cmt-card'
                    }
                    data-testid={`comment-card-${comment.id}`}
                    onClick={() => onSelectComment(comment.id, comment.anchor)}
                  >
                    <div className="pi-cmt-quote">
                      “{comment.anchor.quote.slice(0, 100)}
                      {comment.anchor.quote.length > 100 ? '…' : ''}”
                    </div>
                    {isStale && (
                      <div className="pi-stale-badge">
                        <AlertCircle size={12} />
                        <span>{t.staleAnchorBadge}</span>
                      </div>
                    )}
                    <div className="pi-cmt-entry">
                      <span className={comment.author === 'agent' ? 'pi-author-badge pi-author-ai' : 'pi-author-badge'}>
                        {comment.author === 'agent' ? t.agentAuthor : t.humanAuthor}
                      </span>
                      <span className="pi-cmt-text">{comment.text}</span>
                    </div>

                    {comment.replies.length > 0 && (
                      <div className="pi-cmt-replies">
                        {comment.replies.map((rep) => (
                          <div key={rep.id} className="pi-cmt-reply">
                            <span className={rep.author === 'agent' ? 'pi-author-badge pi-author-ai' : 'pi-author-badge'}>
                              {rep.author === 'agent' ? t.agentAuthor : t.humanAuthor}
                            </span>
                            <span className="pi-cmt-text">{rep.text}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="pi-cmt-reply-form" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="text"
                        className="pi-input pi-input-sm"
                        placeholder={t.replyPlaceholder}
                        value={replyDrafts[comment.id] ?? ''}
                        onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [comment.id]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void submitReply(comment.id);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="pi-btn pi-btn-ghost pi-btn-sm"
                        disabled={!(replyDrafts[comment.id] ?? '').trim()}
                        onClick={() => void submitReply(comment.id)}
                      >
                        {t.replyBtn}
                      </button>
                    </div>

                    <div className="pi-cmt-footer" onClick={(e) => e.stopPropagation()}>
                      {comment.status === 'open' && onDispatchSingleCommentToAi && (
                        <button
                          type="button"
                          className="pi-link-btn pi-link-inline pi-cmt-ai-btn"
                          data-testid={`dispatch-comment-${comment.id}`}
                          disabled={busy}
                          onClick={() => void onDispatchSingleCommentToAi(comment)}
                        >
                          <Sparkles size={11} />
                          <span>{t.dispatchSingleToAi}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="pi-link-btn"
                        onClick={() => void onToggleResolveComment(comment.id)}
                      >
                        {comment.status === 'open' ? t.resolve : t.reopen}
                      </button>
                      <button
                        type="button"
                        className="pi-link-btn pi-link-danger"
                        onClick={() => void onDeleteComment(comment.id)}
                      >
                        {t.delete}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
