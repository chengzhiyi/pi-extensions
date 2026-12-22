/**
 * Calm, spacious `Docs` Home (`mount.kind === 'workspace'`) for @chengzhiyi/pi-docs.
 * Replaces the old 3-column welcome screen: zero sidebars, unified search/open,
 * lightweight template creation, Recent Docs (filtering untouched blanks), and collapsible Workspace `.md` tree.
 */
import {
  Blocks,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  FilePlus2,
  FileText,
  Folder,
  MessageSquare,
  RefreshCw,
  Search,
  Target,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { DocSummary, WorkspaceFileEntry } from '../contract/types.ts';
import { buildWorkspaceFileTree, type WorkspaceTreeNode } from '../model/workspace-tree.ts';
import { type Locale, formatRelativeTime, getCopy } from './i18n.ts';

export type DocTemplateKind = 'blank' | 'rfc' | 'prd' | 'meeting';

interface DocsHomeProps {
  locale: Locale;
  docs: DocSummary[];
  wsFilesSupported: boolean;
  wsFiles: WorkspaceFileEntry[];
  wsFilesTruncated: boolean;
  wsFilesLoading: boolean;
  busy: boolean;
  onCreateDoc: (template: DocTemplateKind) => Promise<void>;
  onOpenDoc: (doc: DocSummary) => Promise<void>;
  onOpenWorkspacePath: (path: string) => Promise<void>;
  onDeleteDoc: (docId: string) => Promise<void>;
  onRefreshWorkspaceFiles: () => Promise<void>;
}

const DOC_PATH_RE = /\.(md|markdown|pidoc)$/i;

export function DocsHome({
  locale,
  docs,
  wsFilesSupported,
  wsFiles,
  wsFilesTruncated,
  wsFilesLoading,
  busy,
  onCreateDoc,
  onOpenDoc,
  onOpenWorkspacePath,
  onDeleteDoc,
  onRefreshWorkspaceFiles,
}: DocsHomeProps) {
  const t = getCopy(locale);
  const [query, setQuery] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [menuOpen]);

  const trimmedQuery = query.trim();
  const needle = trimmedQuery.toLowerCase();

  const visibleRecentDocs = useMemo(
    () =>
      docs
        .filter((d) => !d.isBlankDraft)
        .filter((d) => {
          if (!needle) return true;
          return d.title.toLowerCase().includes(needle) || (d.path?.toLowerCase().includes(needle) ?? false);
        }),
    [docs, needle],
  );

  const wsFileCount = useMemo(() => wsFiles.filter((e) => e.kind === 'file').length, [wsFiles]);
  const wsTree = useMemo(() => buildWorkspaceFileTree(wsFiles, trimmedQuery), [wsFiles, trimmedQuery]);

  const canOpenDirectPath = trimmedQuery.length > 0 && (DOC_PATH_RE.test(trimmedQuery) || trimmedQuery.includes('/'));

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && trimmedQuery) {
      e.preventDefault();
      if (canOpenDirectPath) {
        void onOpenWorkspacePath(trimmedQuery);
      } else if (visibleRecentDocs.length === 1) {
        void onOpenDoc(visibleRecentDocs[0]!);
      } else {
        const firstFile = wsFiles.find((f) => f.kind === 'file' && f.path.toLowerCase().includes(needle));
        if (firstFile) void onOpenWorkspacePath(firstFile.path);
      }
    } else if (e.key === 'Escape') {
      setQuery('');
    }
  };

  const renderTree = (nodes: WorkspaceTreeNode[], depth = 0) =>
    nodes.map((node) => {
      if (node.kind === 'dir') {
        const isCollapsed = !trimmedQuery && !!collapsedFolders[node.path];
        return (
          <div key={`dir:${node.path}`} className="pi-ws-group">
            <button
              type="button"
              className="pi-ws-folder-row"
              data-testid="ws-folder-row"
              data-path={node.path}
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() =>
                setCollapsedFolders((prev) => ({
                  ...prev,
                  [node.path]: !prev[node.path],
                }))
              }
            >
              {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              <Folder size={13} className="pi-ws-folder-icon" />
              <span className="pi-ws-name">{node.name}</span>
            </button>
            {!isCollapsed && node.children.length > 0 && (
              <div className="pi-ws-children">{renderTree(node.children, depth + 1)}</div>
            )}
          </div>
        );
      }
      return (
        <button
          key={`file:${node.path}`}
          type="button"
          className="pi-ws-file-row"
          data-testid="ws-file-item"
          data-path={node.path}
          title={node.path}
          disabled={busy}
          style={{ paddingLeft: 22 + depth * 14 }}
          onClick={() => void onOpenWorkspacePath(node.path)}
        >
          <FileText size={13} className="pi-ws-file-icon" />
          <span className="pi-ws-name">{node.name}</span>
          <span className="pi-home-file-path">{node.path}</span>
        </button>
      );
    });

  return (
    <div className="pi-home-scroll" data-testid="docs-welcome">
      <div className="pi-home">
        <header className="pi-home-header">
          <div>
            <h1 className="pi-home-title">{t.welcomeTitle}</h1>
            <p className="pi-home-sub">{t.welcomeSubtitle}</p>
          </div>
          <div className="pi-home-create-wrap" ref={menuRef}>
            <button
              type="button"
              className="pi-btn pi-btn-primary"
              data-testid="new-doc-btn"
              disabled={busy}
              onClick={() => void onCreateDoc('blank')}
            >
              <FilePlus2 size={14} />
              <span>{t.newDoc}</span>
            </button>
            <button
              type="button"
              className="pi-btn pi-btn-ghost pi-btn-icon-only"
              data-testid="new-doc-templates-btn"
              title={t.newDoc}
              disabled={busy}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <ChevronDown size={14} />
            </button>
            {menuOpen && (
              <div className="pi-dropdown pi-dropdown-right">
                <button
                  type="button"
                  className="pi-dropdown-item"
                  data-testid="tpl-blank"
                  onClick={() => {
                    setMenuOpen(false);
                    void onCreateDoc('blank');
                  }}
                >
                  <FileText size={14} />
                  <span>{t.tplBlank}</span>
                </button>
                <button
                  type="button"
                  className="pi-dropdown-item"
                  data-testid="tpl-rfc"
                  onClick={() => {
                    setMenuOpen(false);
                    void onCreateDoc('rfc');
                  }}
                >
                  <Blocks size={14} />
                  <span>{t.tplRfc}</span>
                </button>
                <button
                  type="button"
                  className="pi-dropdown-item"
                  data-testid="tpl-prd"
                  onClick={() => {
                    setMenuOpen(false);
                    void onCreateDoc('prd');
                  }}
                >
                  <Target size={14} />
                  <span>{t.tplPrd}</span>
                </button>
                <button
                  type="button"
                  className="pi-dropdown-item"
                  data-testid="tpl-meeting"
                  onClick={() => {
                    setMenuOpen(false);
                    void onCreateDoc('meeting');
                  }}
                >
                  <ClipboardList size={14} />
                  <span>{t.tplMeeting}</span>
                </button>
              </div>
            )}
          </div>
        </header>

        <div className="pi-home-search">
          <Search size={15} className="pi-home-search-icon" />
          <input
            type="text"
            className="pi-home-search-input"
            data-testid="workspace-files-filter"
            placeholder={t.filterWorkspaceFiles}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
          {canOpenDirectPath && (
            <button
              type="button"
              className="pi-btn pi-btn-subtle pi-btn-sm"
              disabled={busy}
              onClick={() => void onOpenWorkspacePath(trimmedQuery)}
            >
              {t.openBtn}
            </button>
          )}
        </div>

        {/* Quick-start templates strip when no search query and few recent docs */}
        {!trimmedQuery && visibleRecentDocs.length === 0 && (
          <section className="pi-home-section">
            <div className="pi-tpl-grid">
              <button
                type="button"
                className="pi-tpl-card"
                data-testid="tpl-blank"
                disabled={busy}
                onClick={() => void onCreateDoc('blank')}
              >
                <span className="pi-tpl-icon-wrap pi-tpl-blue">
                  <FileText size={17} />
                </span>
                <span className="pi-tpl-title">{t.tplBlank}</span>
                <span className="pi-tpl-desc">{t.tplBlankDesc}</span>
              </button>
              <button
                type="button"
                className="pi-tpl-card"
                data-testid="tpl-rfc"
                disabled={busy}
                onClick={() => void onCreateDoc('rfc')}
              >
                <span className="pi-tpl-icon-wrap pi-tpl-purple">
                  <Blocks size={17} />
                </span>
                <span className="pi-tpl-title">{t.tplRfc}</span>
                <span className="pi-tpl-desc">{t.tplRfcDesc}</span>
              </button>
              <button
                type="button"
                className="pi-tpl-card"
                data-testid="tpl-prd"
                disabled={busy}
                onClick={() => void onCreateDoc('prd')}
              >
                <span className="pi-tpl-icon-wrap pi-tpl-green">
                  <Target size={17} />
                </span>
                <span className="pi-tpl-title">{t.tplPrd}</span>
                <span className="pi-tpl-desc">{t.tplPrdDesc}</span>
              </button>
              <button
                type="button"
                className="pi-tpl-card"
                data-testid="tpl-meeting"
                disabled={busy}
                onClick={() => void onCreateDoc('meeting')}
              >
                <span className="pi-tpl-icon-wrap pi-tpl-amber">
                  <ClipboardList size={17} />
                </span>
                <span className="pi-tpl-title">{t.tplMeeting}</span>
                <span className="pi-tpl-desc">{t.tplMeetingDesc}</span>
              </button>
            </div>
          </section>
        )}

        {/* Recent Docs */}
        {visibleRecentDocs.length > 0 && (
          <section className="pi-home-section" data-testid="recent-docs-section">
            <div className="pi-home-section-head">
              <span className="pi-rail-heading">{t.documents}</span>
              <span className="pi-ws-count">{visibleRecentDocs.length}</span>
            </div>
            <div className="pi-recent-list">
              {visibleRecentDocs.map((item) => (
                <div
                  key={item.docId}
                  className="pi-recent-row"
                  data-testid={`recent-doc-${item.docId}`}
                  onClick={() => void onOpenDoc(item)}
                >
                  <FileText size={15} className="pi-recent-icon" />
                  <div className="pi-recent-main">
                    <div className="pi-recent-title">{item.title}</div>
                    <div className="pi-recent-meta">
                      <span>{formatRelativeTime(item.updatedAt, locale)}</span>
                      {item.path && (
                        <>
                          <span>·</span>
                          <span className="pi-meta-path">{item.path}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="pi-recent-right">
                    {item.pendingSuggestionCount > 0 && (
                      <span className="pi-mini-tag pi-mini-green">+{item.pendingSuggestionCount}</span>
                    )}
                    {item.openCommentCount > 0 && (
                      <span className="pi-mini-tag pi-mini-amber">
                        <MessageSquare size={10} /> {item.openCommentCount}
                      </span>
                    )}
                    <button
                      type="button"
                      className="pi-icon-btn pi-icon-btn-xs pi-recent-del"
                      data-testid={`delete-doc-${item.docId}`}
                      title={t.removeFromList}
                      onClick={(e) => {
                        e.stopPropagation();
                        void onDeleteDoc(item.docId);
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Workspace .md Files */}
        {wsFilesSupported && (
          <section className="pi-home-section" data-testid="workspace-files-section">
            <div className="pi-home-section-head">
              <span className="pi-rail-heading">{t.workspaceFiles}</span>
              {wsFileCount > 0 && <span className="pi-ws-count">{wsFileCount}</span>}
              <button
                type="button"
                className="pi-icon-btn pi-icon-btn-xs pi-home-refresh"
                data-testid="refresh-workspace-files-btn"
                title={t.refreshFiles}
                disabled={wsFilesLoading}
                onClick={() => void onRefreshWorkspaceFiles()}
              >
                <RefreshCw size={12} />
              </button>
            </div>
            <div className="pi-home-ws-tree" data-testid="workspace-files-tree">
              {wsTree.length === 0 ? (
                <div className="pi-rail-empty">{trimmedQuery ? t.noMatchingFiles : t.noWorkspaceFiles}</div>
              ) : (
                renderTree(wsTree)
              )}
            </div>
            {wsFilesTruncated && <div className="pi-ws-truncated">{t.workspaceFilesTruncated}</div>}
          </section>
        )}
      </div>
    </div>
  );
}
