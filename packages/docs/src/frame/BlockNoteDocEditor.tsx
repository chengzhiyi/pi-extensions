/**
 * Feishu/Notion-grade BlockNote 0.58 collaborative document editor for @chengzhiyi/pi-docs.
 * Provides:
 *  - Native `+` & `⋮⋮` block drag handles, block type conversion, block drag-and-drop
 *  - Rich iconized `/` slash menu with native zh/en localization
 *  - Interactive tables (hover `+` add/remove rows & cols, cell merge/split, header & cell colors)
 *  - Shiki syntax-highlighted code blocks with language dropdown
 *  - Offline image paste/drop upload (DataURL) with resize handles
 *  - Native FormattingToolbar extended with "Comment" & "Ask AI" collaborative actions
 *  - Grafted ProseMirror CollaborationOverlay for amber comment highlights & red/green AI suggestions
 */
import '@blocknote/mantine/style.css';
import { syntaxHighlighter } from '@blocknote/code-block';
import { en, zh } from '@blocknote/core/locales';
import { BlockNoteView } from '@blocknote/mantine';
import { MantineProvider } from '@mantine/core';
import {
  FormattingToolbar,
  FormattingToolbarController,
  getFormattingToolbarItems,
  useComponentsContext,
  useCreateBlockNote,
} from '@blocknote/react';
import { MessageSquarePlus, Sparkles } from 'lucide-react';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { DocComment, DocOutlineItem, DocSuggestion, TextAnchor } from '../contract/types.ts';
import { normalizeMarkdown } from '../model/markdown.ts';
import { type Locale, getCopy } from './i18n.ts';
import {
  OVERLAY_PLUGIN_KEY,
  createCollaborationOverlayExtension,
  locateAnchorInPmDoc,
} from './tiptap-extensions.ts';

export interface BlockNoteDocEditorHandle {
  loadMarkdown: (markdown: string) => void;
  scrollToHeading: (item: DocOutlineItem) => void;
  scrollToAnchor: (anchor: TextAnchor) => void;
  getRichHtml: () => string;
}

interface BlockNoteDocEditorProps {
  docKey: string;
  initialMarkdown: string;
  locale: Locale;
  theme: 'light' | 'dark';
  comments: DocComment[];
  suggestions: DocSuggestion[];
  activeCommentId: string | null;
  activeSuggestionId: string | null;
  onMarkdownChange: (markdown: string) => void;
  onAddComment: (anchor: TextAnchor, text: string) => Promise<void>;
  onAskAi: (anchor: TextAnchor, instruction: string) => Promise<void>;
  onSelectComment: (commentId: string) => void;
  onSelectSuggestion: (suggestionId: string) => void;
  onResolveSuggestion: (suggestionId: string, decision: 'accept' | 'reject') => void;
}

interface InlineActionPopover {
  mode: 'comment' | 'ai';
  anchor: TextAnchor;
  top: number;
  left: number;
}

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

function readFileAsDataUrl(file: File): Promise<string> {
  if (file.size > MAX_IMAGE_BYTES) {
    return Promise.reject(new Error('Image exceeds 4 MiB local embed limit'));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.readAsDataURL(file);
  });
}

function AiToolbarButtons({
  locale,
  onTrigger,
}: {
  locale: Locale;
  onTrigger: (mode: 'comment' | 'ai') => void;
}) {
  const Components = useComponentsContext();
  const t = getCopy(locale);
  if (!Components) return null;

  return (
    <>
      <Components.FormattingToolbar.Button
        key="pi-comment-btn"
        className="pi-bn-tb-comment"
        mainTooltip={t.commentAction}
        data-testid="bubble-comment-btn"
        onClick={() => onTrigger('comment')}
      >
        <span className="pi-bn-tb-inner">
          <MessageSquarePlus size={14} />
          <span>{t.commentAction}</span>
        </span>
      </Components.FormattingToolbar.Button>
      <Components.FormattingToolbar.Button
        key="pi-ai-btn"
        className="pi-bn-tb-ai"
        mainTooltip={t.askAiAction}
        data-testid="bubble-ai-btn"
        onClick={() => onTrigger('ai')}
      >
        <span className="pi-bn-tb-inner">
          <Sparkles size={14} />
          <span>{t.askAiAction}</span>
        </span>
      </Components.FormattingToolbar.Button>
    </>
  );
}

export const BlockNoteDocEditor = forwardRef<BlockNoteDocEditorHandle, BlockNoteDocEditorProps>(
  function BlockNoteDocEditor(
    {
      docKey,
      initialMarkdown,
      locale,
      theme,
      comments,
      suggestions,
      activeCommentId,
      activeSuggestionId,
      onMarkdownChange,
      onAddComment,
      onAskAi,
      onSelectComment,
      onSelectSuggestion,
      onResolveSuggestion,
    },
    ref,
  ) {
    const t = getCopy(locale);
    const suppressChangeRef = useRef(false);
    const initializedKeyRef = useRef<string | null>(null);
    const [popover, setPopover] = useState<InlineActionPopover | null>(null);
    const [draft, setDraft] = useState('');
    const [submitting, setSubmitting] = useState(false);

    const callbacksRef = useRef({
      onSelectComment,
      onSelectSuggestion,
      onResolveSuggestion,
    });
    callbacksRef.current = { onSelectComment, onSelectSuggestion, onResolveSuggestion };

    const overlayExtension = useMemo(
      () =>
        createCollaborationOverlayExtension({
          onSelectComment: (id) => callbacksRef.current.onSelectComment(id),
          onSelectSuggestion: (id) => callbacksRef.current.onSelectSuggestion(id),
          onResolveSuggestion: (id, decision) => callbacksRef.current.onResolveSuggestion(id, decision),
        }),
      [],
    );

    const editor = useCreateBlockNote(
      {
        dictionary: locale === 'en' ? en : zh,
        extensions: [syntaxHighlighter],
        tables: {
          splitCells: true,
          cellBackgroundColor: true,
          cellTextColor: true,
          headers: true,
        },
        uploadFile: readFileAsDataUrl,
        _tiptapOptions: {
          injectCSS: false,
          extensions: [overlayExtension],
        },
      },
      [locale],
    );

    const loadMarkdownIntoEditor = useCallback(
      (markdown: string) => {
        suppressChangeRef.current = true;
        try {
          const normalized = normalizeMarkdown(markdown);
          const blocks = normalized ? editor.tryParseMarkdownToBlocks(normalized) : [];
          if (blocks.length > 0) {
            editor.replaceBlocks(editor.document, blocks);
          } else {
            editor.replaceBlocks(editor.document, [{ type: 'paragraph', content: '' }]);
          }
        } finally {
          // Defer clearing suppression past ProseMirror's synchronous transaction emit
          queueMicrotask(() => {
            suppressChangeRef.current = false;
          });
        }
      },
      [editor],
    );

    // Load initial Markdown whenever docKey or editor instance changes
    useEffect(() => {
      const token = `${docKey}:${locale}`;
      if (initializedKeyRef.current === token) return;
      initializedKeyRef.current = token;
      loadMarkdownIntoEditor(initialMarkdown);
    }, [docKey, locale, initialMarkdown, loadMarkdownIntoEditor]);

    // Push CollaborationOverlay decorations onto BlockNote's underlying ProseMirror view
    useEffect(() => {
      const tiptap = editor._tiptapEditor;
      if (!tiptap || tiptap.isDestroyed) return;
      const tr = tiptap.state.tr.setMeta(OVERLAY_PLUGIN_KEY, {
        comments,
        suggestions,
        activeCommentId,
        activeSuggestionId,
      });
      tiptap.view.dispatch(tr);
    }, [editor, comments, suggestions, activeCommentId, activeSuggestionId]);

    useImperativeHandle(
      ref,
      () => ({
        loadMarkdown: (markdown: string) => {
          loadMarkdownIntoEditor(markdown);
        },
        scrollToHeading: (item: DocOutlineItem) => {
          const dom = editor._tiptapEditor?.view?.dom;
          if (!dom) return;
          const headings = dom.querySelectorAll('h1, h2, h3, h4, [data-content-type="heading"]');
          for (const el of headings) {
            if ((el.textContent ?? '').trim() === item.title.trim()) {
              el.scrollIntoView({ behavior: 'smooth', block: 'start' });
              return;
            }
          }
        },
        scrollToAnchor: (anchor: TextAnchor) => {
          const tiptap = editor._tiptapEditor;
          if (!tiptap || tiptap.isDestroyed) return;
          const range = locateAnchorInPmDoc(tiptap.state.doc, anchor);
          if (!range) return;
          try {
            const dom = tiptap.view.domAtPos(range.from).node;
            const el = dom.nodeType === 1 ? (dom as HTMLElement) : dom.parentElement;
            el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          } catch {
            // Ignore scroll fallback errors
          }
        },
        getRichHtml: () => editor.blocksToFullHTML(editor.document),
      }),
      [editor, loadMarkdownIntoEditor],
    );

    const handleTriggerInlineAction = useCallback(
      (mode: 'comment' | 'ai') => {
        const tiptap = editor._tiptapEditor;
        if (!tiptap || tiptap.isDestroyed) return;
        const { from, to, empty } = tiptap.state.selection;
        if (empty || to <= from) return;
        const quote = tiptap.state.doc.textBetween(from, to, ' ').trim();
        if (!quote) return;
        const before = tiptap.state.doc.textBetween(Math.max(0, from - 32), from, ' ').trim();
        const after = tiptap.state.doc.textBetween(to, Math.min(tiptap.state.doc.content.size, to + 32), ' ').trim();

        let top = 120;
        let left = 240;
        try {
          const startCoords = tiptap.view.coordsAtPos(from);
          const endCoords = tiptap.view.coordsAtPos(to);
          const midX = (startCoords.left + endCoords.left) / 2;
          left = Math.min(window.innerWidth - 360, Math.max(16, midX - 165));
          top = Math.min(window.innerHeight - 190, Math.max(60, endCoords.bottom + 10));
        } catch {
          // Use safe fallback coords
        }

        setDraft('');
        setPopover({
          mode,
          anchor: { quote, ...(before ? { before } : {}), ...(after ? { after } : {}) },
          top,
          left,
        });
      },
      [editor],
    );

    const handleSubmitPopover = async () => {
      if (!popover || !draft.trim() || submitting) return;
      setSubmitting(true);
      try {
        if (popover.mode === 'comment') {
          await onAddComment(popover.anchor, draft.trim());
        } else {
          await onAskAi(popover.anchor, draft.trim());
        }
        setPopover(null);
        setDraft('');
      } finally {
        setSubmitting(false);
      }
    };

    const handleChange = useCallback(() => {
      if (suppressChangeRef.current) return;
      const md = normalizeMarkdown(editor.blocksToMarkdownLossy(editor.document));
      onMarkdownChange(md);
    }, [editor, onMarkdownChange]);

    return (
      <div className="pi-bn-host" data-testid="docs-editor">
        <MantineProvider withCssVariables={false} withGlobalClasses={false} forceColorScheme={theme}>
          <BlockNoteView
            editor={editor}
            theme={theme}
            formattingToolbar={false}
            onChange={handleChange}
          >
            <FormattingToolbarController
              formattingToolbar={() => (
                <FormattingToolbar>
                  <AiToolbarButtons locale={locale} onTrigger={handleTriggerInlineAction} />
                  {getFormattingToolbarItems()}
                </FormattingToolbar>
              )}
            />
          </BlockNoteView>
        </MantineProvider>

        {popover && (
          <div
            className="pi-inline-popover"
            style={{ top: `${popover.top}px`, left: `${popover.left}px` }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="pi-bubble-composer">
              <div className="pi-bubble-quote">
                “{popover.anchor.quote.slice(0, 90)}
                {popover.anchor.quote.length > 90 ? '…' : ''}”
              </div>
              <textarea
                className="pi-bubble-input"
                rows={2}
                autoFocus
                data-testid={popover.mode === 'comment' ? 'comment-composer-input' : 'ai-composer-input'}
                placeholder={popover.mode === 'comment' ? t.commentPlaceholder : t.askAiPlaceholder}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || !e.shiftKey)) {
                    e.preventDefault();
                    void handleSubmitPopover();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setPopover(null);
                  }
                }}
              />
              <div className="pi-bubble-actions">
                <button
                  type="button"
                  className="pi-btn pi-btn-ghost pi-btn-sm"
                  onClick={() => setPopover(null)}
                >
                  {t.cancel}
                </button>
                <button
                  type="button"
                  className="pi-btn pi-btn-primary pi-btn-sm"
                  data-testid={popover.mode === 'comment' ? 'submit-comment-btn' : 'submit-ai-btn'}
                  disabled={!draft.trim() || submitting}
                  onClick={() => void handleSubmitPopover()}
                >
                  {popover.mode === 'comment' ? t.submitComment : t.sendToAi}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  },
);
