/**
 * Distraction-free BlockNote 0.58 collaborative document editor for @chengzhiyi/pi-docs.
 * Provides:
 *  - Custom Callout block (`> [!NOTE|TIP|WARNING|IMPORTANT]`) with lossless Markdown roundtrip & `/` slash items
 *  - Native `+` & `⋮⋮` block handles, drag-and-drop, interactive tables, Shiki code blocks, offline DataURL images
 *  - IME & slash-menu active typing guards (`isBusyTyping()`) so background sync never interrupts typing
 *  - Native FormattingToolbar extended with "Comment" & "Ask AI" (with 1-click preset chips)
 *  - Selection context reporting for pi-webapp's floating `π` composer orb
 *  - ProseMirror CollaborationOverlay for amber comment highlights, red/green AI suggestions, and in-doc Find matches
 */
import '@blocknote/mantine/style.css';
import { syntaxHighlighter } from '@blocknote/code-block';
import {
  BlockNoteSchema,
  defaultBlockSpecs,
  filterSuggestionItems,
  insertOrUpdateBlockForSlashMenu,
} from '@blocknote/core';
import { en, zh } from '@blocknote/core/locales';
import { BlockNoteView } from '@blocknote/mantine';
import {
  FormattingToolbar,
  FormattingToolbarController,
  SuggestionMenuController,
  createReactBlockSpec,
  getDefaultReactSlashMenuItems,
  getFormattingToolbarItems,
  useComponentsContext,
  useCreateBlockNote,
  type DefaultReactSuggestionItem,
} from '@blocknote/react';
import { MantineProvider } from '@mantine/core';
import {
  AlertTriangle,
  Info,
  Lightbulb,
  MessageSquarePlus,
  Sparkles,
  Zap,
} from 'lucide-react';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { CalloutKind, DocComment, DocOutlineItem, DocSuggestion, TextAnchor } from '../contract/types.ts';
import {
  decodeCalloutsFromBlockNote,
  encodeCalloutsForBlockNote,
  normalizeMarkdown,
} from '../model/markdown.ts';
import { type Locale, getCopy } from './i18n.ts';
import {
  OVERLAY_PLUGIN_KEY,
  createCollaborationOverlayExtension,
  findAllMatchesInPmDoc,
  isAnchorFoundInPmDoc,
  locateAnchorInPmDoc,
} from './tiptap-extensions.ts';

const CALLOUT_ORDER: readonly CalloutKind[] = ['note', 'tip', 'warning', 'important'];

const CALLOUT_META: Record<CalloutKind, { label: string; Icon: typeof Info }> = {
  note: { label: 'NOTE', Icon: Info },
  tip: { label: 'TIP', Icon: Lightbulb },
  warning: { label: 'WARNING', Icon: AlertTriangle },
  important: { label: 'IMPORTANT', Icon: Zap },
};

const createCalloutBlock = createReactBlockSpec(
  {
    type: 'callout',
    propSchema: {
      kind: {
        default: 'note' as const,
        values: ['note', 'tip', 'warning', 'important'] as const,
      },
    },
    content: 'inline',
  },
  {
    render: ({ block, editor, contentRef }) => {
      const kind = (CALLOUT_ORDER.includes(block.props.kind as CalloutKind)
        ? block.props.kind
        : 'note') as CalloutKind;
      const { label, Icon } = CALLOUT_META[kind];
      const cycleKind = () => {
        const nextKind = CALLOUT_ORDER[(CALLOUT_ORDER.indexOf(kind) + 1) % CALLOUT_ORDER.length]!;
        editor.updateBlock(block, { props: { kind: nextKind } });
      };
      return (
        <div className={`pi-callout pi-callout-${kind}`} data-callout={kind}>
          <button
            type="button"
            className="pi-callout-badge"
            contentEditable={false}
            title={label}
            onMouseDown={(e) => e.preventDefault()}
            onClick={cycleKind}
          >
            <Icon size={13} />
            <span>{label}</span>
          </button>
          <div className="pi-callout-content" ref={contentRef} />
        </div>
      );
    },
    toExternalHTML: ({ block, contentRef }) => {
      const kind = String(block.props.kind || 'note').toUpperCase();
      return (
        <blockquote>
          <p>
            {`PI_CALLOUT_${kind}:: `}
            <span ref={contentRef} />
          </p>
        </blockquote>
      );
    },
  },
);

const DOCS_SCHEMA = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    callout: createCalloutBlock(),
  },
});

const CALLOUT_SENTINEL_RE = /^PI\\?_CALLOUT\\?_(NOTE|TIP|WARNING|IMPORTANT)::\s*/i;

type AnyBlock = Record<string, unknown>;

function upgradeSentinelQuotesToCallouts(blocks: unknown[]): AnyBlock[] {
  return blocks.map((raw) => {
    const block = { ...(raw as AnyBlock) };
    if (Array.isArray(block.children) && block.children.length > 0) {
      block.children = upgradeSentinelQuotesToCallouts(block.children);
    }
    if (block.type !== 'quote') return block;

    const content = block.content;
    if (typeof content === 'string') {
      const match = CALLOUT_SENTINEL_RE.exec(content);
      if (match) {
        return {
          ...block,
          type: 'callout',
          props: { kind: match[1]!.toLowerCase() as CalloutKind },
          content: content.slice(match[0].length),
        };
      }
      return block;
    }

    if (Array.isArray(content) && content.length > 0) {
      const first = content[0] as { type?: string; text?: string; styles?: Record<string, unknown> } | undefined;
      if (first?.type === 'text' && typeof first.text === 'string') {
        const match = CALLOUT_SENTINEL_RE.exec(first.text);
        if (match) {
          const restFirst = first.text.slice(match[0].length);
          const nextContent = restFirst
            ? [{ ...first, text: restFirst }, ...content.slice(1)]
            : content.slice(1);
          return {
            ...block,
            type: 'callout',
            props: { kind: match[1]!.toLowerCase() as CalloutKind },
            content: nextContent,
          };
        }
      }
    }

    return block;
  });
}

export interface BlockNoteDocEditorHandle {
  loadMarkdown: (markdown: string) => void;
  scrollToHeading: (item: DocOutlineItem, occurrenceIndex?: number) => void;
  scrollToAnchor: (anchor: TextAnchor) => boolean;
  scrollToFindMatch: (index: number) => void;
  isAnchorPresent: (anchor: TextAnchor) => boolean;
  isBusyTyping: () => boolean;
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
  findQuery?: string;
  activeFindIndex?: number;
  onFindCountChange?: (count: number) => void;
  onSelectionChange?: (anchor: TextAnchor | null) => void;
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
const BOTTOM_ORB_CLEARANCE = 104;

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
      findQuery = '',
      activeFindIndex = 0,
      onFindCountChange,
      onSelectionChange,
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
    const loadedDocKeyRef = useRef<string | null>(null);
    const latestBodyMarkdownRef = useRef<string>(initialMarkdown);
    const isComposingRef = useRef(false);
    const lastSelectionAnchorRef = useRef<TextAnchor | null>(null);
    const [popover, setPopover] = useState<InlineActionPopover | null>(null);
    const [draft, setDraft] = useState('');
    const [submitting, setSubmitting] = useState(false);

    const callbacksRef = useRef({
      onSelectComment,
      onSelectSuggestion,
      onResolveSuggestion,
      onSelectionChange,
      onFindCountChange,
    });
    callbacksRef.current = {
      onSelectComment,
      onSelectSuggestion,
      onResolveSuggestion,
      onSelectionChange,
      onFindCountChange,
    };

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
        schema: DOCS_SCHEMA,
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

    const getSlashMenuItems = useCallback(
      async (query: string): Promise<DefaultReactSuggestionItem[]> => {
        const defaults = getDefaultReactSlashMenuItems(editor);
        const calloutItems: DefaultReactSuggestionItem[] = [
          {
            title: t.calloutNoteTitle,
            subtext: t.calloutNoteSubtext,
            group: t.calloutGroup,
            aliases: ['callout', 'note', 'info', 'tishi', '提示', '说明'],
            icon: <Info size={16} />,
            onItemClick: () => {
              insertOrUpdateBlockForSlashMenu(editor, { type: 'callout', props: { kind: 'note' } });
            },
          },
          {
            title: t.calloutTipTitle,
            subtext: t.calloutTipSubtext,
            group: t.calloutGroup,
            aliases: ['tip', 'callout', 'jianyi', '技巧', '建议'],
            icon: <Lightbulb size={16} />,
            onItemClick: () => {
              insertOrUpdateBlockForSlashMenu(editor, { type: 'callout', props: { kind: 'tip' } });
            },
          },
          {
            title: t.calloutWarningTitle,
            subtext: t.calloutWarningSubtext,
            group: t.calloutGroup,
            aliases: ['warning', 'warn', 'callout', 'jinggao', '注意', '警告'],
            icon: <AlertTriangle size={16} />,
            onItemClick: () => {
              insertOrUpdateBlockForSlashMenu(editor, { type: 'callout', props: { kind: 'warning' } });
            },
          },
          {
            title: t.calloutImportantTitle,
            subtext: t.calloutImportantSubtext,
            group: t.calloutGroup,
            aliases: ['important', 'callout', 'zhongyao', '重要'],
            icon: <Zap size={16} />,
            onItemClick: () => {
              insertOrUpdateBlockForSlashMenu(editor, { type: 'callout', props: { kind: 'important' } });
            },
          },
        ];
        return filterSuggestionItems([...defaults, ...calloutItems], query);
      },
      [editor, t],
    );

    const loadMarkdownIntoEditor = useCallback(
      (markdown: string) => {
        suppressChangeRef.current = true;
        try {
          const normalized = normalizeMarkdown(markdown);
          latestBodyMarkdownRef.current = normalized;
          const encoded = normalized ? encodeCalloutsForBlockNote(normalized) : '';
          const parsed = encoded ? editor.tryParseMarkdownToBlocks(encoded) : [];
          const blocks = upgradeSentinelQuotesToCallouts(parsed as unknown[]);
          if (blocks.length > 0) {
            editor.replaceBlocks(editor.document, blocks as Parameters<typeof editor.replaceBlocks>[1]);
          } else {
            editor.replaceBlocks(editor.document, [{ type: 'paragraph', content: '' }]);
          }
        } finally {
          queueMicrotask(() => {
            suppressChangeRef.current = false;
          });
        }
      },
      [editor],
    );

    // Load initial Markdown on docKey switch; preserve live edits across locale-only editor recreation
    useEffect(() => {
      const token = `${docKey}:${locale}`;
      if (initializedKeyRef.current === token) return;
      const sameDoc = loadedDocKeyRef.current === docKey;
      initializedKeyRef.current = token;
      loadedDocKeyRef.current = docKey;
      loadMarkdownIntoEditor(sameDoc ? latestBodyMarkdownRef.current : initialMarkdown);
    }, [docKey, locale, initialMarkdown, loadMarkdownIntoEditor]);

    // Track IME composition and emit debounced selection anchors for pi-webapp reportContext
    useEffect(() => {
      const tiptap = editor._tiptapEditor;
      if (!tiptap || tiptap.isDestroyed) return;
      const dom = tiptap.view?.dom;
      const onCompStart = () => {
        isComposingRef.current = true;
      };
      const onCompEnd = () => {
        isComposingRef.current = false;
      };
      dom?.addEventListener('compositionstart', onCompStart);
      dom?.addEventListener('compositionend', onCompEnd);

      let selTimer: ReturnType<typeof setTimeout> | null = null;
      const onSelectionUpdate = () => {
        if (selTimer) clearTimeout(selTimer);
        selTimer = setTimeout(() => {
          if (tiptap.isDestroyed) return;
          const { from, to, empty } = tiptap.state.selection;
          if (empty || to <= from) {
            callbacksRef.current.onSelectionChange?.(null);
            return;
          }
          const quote = tiptap.state.doc.textBetween(from, to, ' ').trim();
          if (!quote) {
            callbacksRef.current.onSelectionChange?.(null);
            return;
          }
          const before = tiptap.state.doc.textBetween(Math.max(0, from - 32), from, ' ').trim();
          const after = tiptap.state.doc.textBetween(to, Math.min(tiptap.state.doc.content.size, to + 32), ' ').trim();
          const anchor: TextAnchor = {
            quote: quote.slice(0, 800),
            ...(before ? { before } : {}),
            ...(after ? { after } : {}),
          };
          lastSelectionAnchorRef.current = anchor;
          callbacksRef.current.onSelectionChange?.(anchor);
        }, 200);
      };
      tiptap.on('selectionUpdate', onSelectionUpdate);

      return () => {
        dom?.removeEventListener('compositionstart', onCompStart);
        dom?.removeEventListener('compositionend', onCompEnd);
        tiptap.off('selectionUpdate', onSelectionUpdate);
        if (selTimer) clearTimeout(selTimer);
      };
    }, [editor]);

    // Push CollaborationOverlay + Find decorations onto BlockNote's underlying ProseMirror view
    useEffect(() => {
      const tiptap = editor._tiptapEditor;
      if (!tiptap || tiptap.isDestroyed) return;
      const tr = tiptap.state.tr.setMeta(OVERLAY_PLUGIN_KEY, {
        locale,
        comments,
        suggestions,
        activeCommentId,
        activeSuggestionId,
        findQuery,
        activeFindIndex,
      });
      tiptap.view.dispatch(tr);
      const count = findQuery.trim() ? findAllMatchesInPmDoc(tiptap.state.doc, findQuery).length : 0;
      callbacksRef.current.onFindCountChange?.(count);
    }, [editor, locale, comments, suggestions, activeCommentId, activeSuggestionId, findQuery, activeFindIndex]);

    useImperativeHandle(
      ref,
      () => ({
        loadMarkdown: (markdown: string) => {
          loadMarkdownIntoEditor(markdown);
        },
        scrollToHeading: (item: DocOutlineItem, occurrenceIndex = 0) => {
          const dom = editor._tiptapEditor?.view?.dom;
          if (!dom) return;
          const headings = dom.querySelectorAll('[data-content-type="heading"]');
          const matches: Element[] = [];
          for (const el of headings) {
            if ((el.textContent ?? '').trim() === item.title.trim()) {
              matches.push(el);
            }
          }
          const target = matches[occurrenceIndex] ?? matches[0];
          target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        },
        scrollToAnchor: (anchor: TextAnchor) => {
          const tiptap = editor._tiptapEditor;
          if (!tiptap || tiptap.isDestroyed) return false;
          const range = locateAnchorInPmDoc(tiptap.state.doc, anchor);
          if (!range) return false;
          try {
            const dom = tiptap.view.domAtPos(range.from).node;
            const el = dom.nodeType === 1 ? (dom as HTMLElement) : dom.parentElement;
            el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            return true;
          } catch {
            return false;
          }
        },
        scrollToFindMatch: (index: number) => {
          const tiptap = editor._tiptapEditor;
          if (!tiptap || tiptap.isDestroyed || !findQuery.trim()) return;
          const matches = findAllMatchesInPmDoc(tiptap.state.doc, findQuery);
          const target = matches[index];
          if (!target) return;
          try {
            const dom = tiptap.view.domAtPos(target.from).node;
            const el = dom.nodeType === 1 ? (dom as HTMLElement) : dom.parentElement;
            el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          } catch {
            // Ignore fallback scroll error
          }
        },
        isAnchorPresent: (anchor: TextAnchor) => {
          const tiptap = editor._tiptapEditor;
          if (!tiptap || tiptap.isDestroyed) return true;
          return isAnchorFoundInPmDoc(tiptap.state.doc, anchor);
        },
        isBusyTyping: () => {
          if (isComposingRef.current) return true;
          return Boolean(document.querySelector('.bn-suggestion-menu'));
        },
        getRichHtml: () => editor.blocksToFullHTML(editor.document),
      }),
      [editor, findQuery, loadMarkdownIntoEditor],
    );

    const closePopoverAndRestoreFocus = useCallback(() => {
      setPopover(null);
      editor._tiptapEditor?.view?.focus();
    }, [editor]);

    useEffect(() => {
      if (!popover) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          closePopoverAndRestoreFocus();
        }
      };
      window.addEventListener('keydown', onKeyDown, true);
      return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [popover, closePopoverAndRestoreFocus]);

    const toolbarCtxRef = useRef({ locale, onTrigger: (_mode: 'comment' | 'ai') => {} });
    toolbarCtxRef.current.locale = locale;

    const handleTriggerInlineAction = useCallback(
      (mode: 'comment' | 'ai') => {
        const tiptap = editor._tiptapEditor;
        if (!tiptap || tiptap.isDestroyed) return;
        const { from, to, empty } = tiptap.state.selection;
        let anchor: TextAnchor | null = null;
        if (!empty && to > from) {
          const quote = tiptap.state.doc.textBetween(from, to, ' ').trim();
          if (quote) {
            const before = tiptap.state.doc.textBetween(Math.max(0, from - 32), from, ' ').trim();
            const after = tiptap.state.doc.textBetween(to, Math.min(tiptap.state.doc.content.size, to + 32), ' ').trim();
            anchor = { quote, ...(before ? { before } : {}), ...(after ? { after } : {}) };
            lastSelectionAnchorRef.current = anchor;
          }
        } else if (lastSelectionAnchorRef.current) {
          anchor = lastSelectionAnchorRef.current;
        }
        if (!anchor) return;

        const popHeight = mode === 'ai' ? 236 : 186;
        let top = 120;
        let left = 240;
        try {
          const startCoords = tiptap.view.coordsAtPos(from);
          const endCoords = tiptap.view.coordsAtPos(to);
          const midX = (startCoords.left + endCoords.left) / 2;
          left = Math.min(window.innerWidth - 376, Math.max(16, midX - 180));
          const maxTop = Math.max(56, window.innerHeight - popHeight - BOTTOM_ORB_CLEARANCE);
          const preferredTop = endCoords.bottom + 10;
          top = preferredTop <= maxTop ? preferredTop : Math.max(56, startCoords.top - popHeight - 10);
        } catch {
          // Use safe fallback coords
        }

        setDraft('');
        setPopover({
          mode,
          anchor,
          top,
          left,
        });
      },
      [editor],
    );

    toolbarCtxRef.current.onTrigger = handleTriggerInlineAction;

    const StableFormattingToolbar = useMemo(
      () =>
        function StableFormattingToolbar() {
          return (
            <FormattingToolbar>
              <AiToolbarButtons
                locale={toolbarCtxRef.current.locale}
                onTrigger={(mode) => toolbarCtxRef.current.onTrigger(mode)}
              />
              {getFormattingToolbarItems()}
            </FormattingToolbar>
          );
        },
      [],
    );

    const submitInstruction = async (instructionText: string) => {
      if (!popover || !instructionText.trim() || submitting) return;
      setSubmitting(true);
      try {
        if (popover.mode === 'comment') {
          await onAddComment(popover.anchor, instructionText.trim());
        } else {
          await onAskAi(popover.anchor, instructionText.trim());
        }
        setPopover(null);
        setDraft('');
      } finally {
        setSubmitting(false);
      }
    };

    const handleChange = useCallback(() => {
      if (suppressChangeRef.current) return;
      const raw = normalizeMarkdown(editor.blocksToMarkdownLossy(editor.document));
      const md = decodeCalloutsFromBlockNote(raw);
      latestBodyMarkdownRef.current = md;
      onMarkdownChange(md);
    }, [editor, onMarkdownChange]);

    return (
      <div className="pi-bn-host" data-testid="docs-editor">
        <MantineProvider withCssVariables={false} withGlobalClasses={false} forceColorScheme={theme}>
          <BlockNoteView
            editor={editor}
            theme={theme}
            formattingToolbar={false}
            slashMenu={false}
            onChange={handleChange}
          >
            <FormattingToolbarController formattingToolbar={StableFormattingToolbar} />
            <SuggestionMenuController triggerCharacter="/" getItems={getSlashMenuItems} />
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
              {popover.mode === 'ai' && (
                <div className="pi-ai-presets" data-testid="ai-preset-chips">
                  {t.aiPresets.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className="pi-preset-chip"
                      data-testid={`ai-preset-${preset.id}`}
                      disabled={submitting}
                      onClick={() => void submitInstruction(preset.instruction)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              )}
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
                    void submitInstruction(draft);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    closePopoverAndRestoreFocus();
                  }
                }}
              />
              <div className="pi-bubble-actions">
                <button
                  type="button"
                  className="pi-btn pi-btn-ghost pi-btn-sm"
                  onClick={closePopoverAndRestoreFocus}
                >
                  {t.cancel}
                </button>
                <button
                  type="button"
                  className="pi-btn pi-btn-primary pi-btn-sm"
                  data-testid={popover.mode === 'comment' ? 'submit-comment-btn' : 'submit-ai-btn'}
                  disabled={!draft.trim() || submitting}
                  onClick={() => void submitInstruction(draft)}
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
