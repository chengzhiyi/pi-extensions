import React, { useMemo, useState } from 'react';
import type { WorkspaceAssetSnapshot, WorkspaceAssetView } from '@chengzhiyi/pi-web-protocol';
import { IconClose, IconPin } from './icons.tsx';

export const ASSET_DRAG_MIME = 'application/x-pi-workspace-asset';

export interface AssetDrawerProps {
  assets: WorkspaceAssetView[];
  loading: boolean;
  locale: 'zh' | 'en';
  workspaceAssetBase?: string;
  onRefresh: () => void;
  onInsertAssetRef: (asset: WorkspaceAssetView, pinMode: 'latest' | 'pinned') => void;
  onClose: () => void;
}

export interface SnapshotsPopoverProps {
  snapshots: WorkspaceAssetSnapshot[];
  locale: 'zh' | 'en';
  onCreateSnapshot: (note: string) => void;
  onRollbackSnapshot: (snapshotId: string) => void;
  onClose: () => void;
}

function assetImageUrl(base: string | undefined, asset: WorkspaceAssetView): string | null {
  if (!base) return null;
  const cleanBase = base.replace(/\/+$/, '');
  const rel = asset.proxyPosterUrl || (asset.category === 'image' ? asset.path : undefined);
  if (!rel) return null;
  const encoded = rel.split('/').map((s) => encodeURIComponent(s)).join('/');
  return `${cleanBase}/${encoded}`;
}

const CAT_LABELS_ZH: Record<string, string> = {
  all: '全部',
  image: '图片',
  video: '视频',
  scene: '3D',
  storyboard: '分镜',
  document: '文档',
  sheet: '表格',
  workflow: '画布',
  audio: '音频',
  model: '模型',
  asset: '其他',
};

function CategoryTileGlyph({ category }: { category: string }) {
  switch (category) {
    case 'storyboard':
      return (
        <svg width="26" height="22" viewBox="0 0 36 28" fill="none" aria-hidden="true">
          <rect x="3" y="5" width="12" height="10" rx="2.5" stroke="currentColor" strokeWidth="1.5" />
          <rect x="21" y="13" width="12" height="10" rx="2.5" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2 2" />
          <path d="M15 10C18 10 18 18 21 18" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
    case 'scene':
    case 'model':
      return (
        <svg width="24" height="24" viewBox="0 0 28 28" fill="none" aria-hidden="true">
          <path d="M14 3L24 8.5V19.5L14 25L4 19.5V8.5L14 3Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          <path d="M14 14L24 8.5M14 14L4 8.5M14 14V25" stroke="currentColor" strokeWidth="1.3" strokeOpacity="0.6" />
        </svg>
      );
    case 'sheet':
      return (
        <svg width="24" height="20" viewBox="0 0 28 24" fill="none" aria-hidden="true">
          <rect x="3" y="3" width="22" height="18" rx="3" stroke="currentColor" strokeWidth="1.5" />
          <path d="M3 9H25M3 15H25M11 3V21" stroke="currentColor" strokeWidth="1.2" strokeOpacity="0.6" />
        </svg>
      );
    case 'workflow':
      return (
        <svg width="24" height="22" viewBox="0 0 28 24" fill="none" aria-hidden="true">
          <rect x="3" y="4" width="9" height="7" rx="2" stroke="currentColor" strokeWidth="1.5" />
          <rect x="16" y="13" width="9" height="7" rx="2" stroke="currentColor" strokeWidth="1.5" />
          <path d="M12 7.5H14V16.5H16" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    default:
      return (
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="3" width="16" height="18" rx="3" stroke="currentColor" strokeWidth="1.5" />
          <path d="M8 9H16M8 13H14M8 17H12" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeOpacity="0.65" />
        </svg>
      );
  }
}

/** TapNow / LibTV style floating 2-column visual Asset Gallery popover. */
export const AssetDrawer: React.FC<AssetDrawerProps> = ({
  assets,
  loading,
  locale,
  workspaceAssetBase,
  onRefresh,
  onInsertAssetRef,
  onClose,
}) => {
  const zh = locale === 'zh';
  const [category, setCategory] = useState('all');
  const [query, setQuery] = useState('');

  const categories = useMemo(() => {
    const set = new Set<string>(['all']);
    for (const a of assets) set.add(a.category || 'asset');
    return [...set];
  }, [assets]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return assets.filter((a) => {
      if (category !== 'all' && a.category !== category) return false;
      if (q && !a.title.toLowerCase().includes(q) && !a.path.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [assets, category, query]);

  return (
    <aside className="pc-float-panel pc-asset-gallery" data-testid="workspace-asset-drawer">
      <div className="pc-float-head">
        <span className="pc-float-title">{zh ? '素材与资产' : 'Workspace Assets'}</span>
        <div className="pc-float-head-actions">
          <button type="button" className="pc-icon-btn" onClick={onRefresh} title={zh ? '刷新工作区资产' : 'Refresh assets'}>
            ↻
          </button>
          <button type="button" className="pc-icon-btn" onClick={onClose} title={zh ? '关闭' : 'Close'}>
            <IconClose size={14} />
          </button>
        </div>
      </div>

      <div className="pc-gallery-search">
        <input
          type="text"
          className="pc-studio-input"
          placeholder={zh ? '搜索文件、分镜或 3D 场景…' : 'Search assets…'}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="pc-seg-tabs" role="tablist">
          {categories.map((cat) => (
            <button
              key={cat}
              type="button"
              role="tab"
              aria-selected={category === cat}
              className={`pc-seg-tab ${category === cat ? 'is-active' : ''}`}
              onClick={() => setCategory(cat)}
            >
              {zh ? (CAT_LABELS_ZH[cat] ?? cat) : cat}
            </button>
          ))}
        </div>
      </div>

      <div className="pc-gallery-grid">
        {loading && <div className="pc-md-empty pc-gallery-empty">{zh ? '正在索引工作区…' : 'Indexing…'}</div>}
        {!loading && filtered.length === 0 && (
          <div className="pc-md-empty pc-gallery-empty">{zh ? '暂无匹配资产' : 'No matching assets'}</div>
        )}
        {filtered.map((asset) => {
          const thumb = assetImageUrl(workspaceAssetBase, asset);
          return (
            <div
              key={asset.assetId}
              className="pc-asset-tile"
              draggable
              title={`${asset.path} (${asset.sha256.slice(0, 8)})`}
              onDragStart={(e) => {
                e.dataTransfer.setData(ASSET_DRAG_MIME, JSON.stringify(asset));
                e.dataTransfer.effectAllowed = 'copy';
              }}
              onDoubleClick={() => onInsertAssetRef(asset, 'latest')}
            >
              <div className="pc-tile-preview">
                {thumb ? (
                  <img src={thumb} alt={asset.title} draggable={false} />
                ) : (
                  <div className="pc-tile-glyph">
                    <CategoryTileGlyph category={asset.category} />
                  </div>
                )}
                {asset.origin.kind === 'remote' && (
                  <span className="pc-tile-remote" title={asset.origin.ownerNode}>{asset.origin.ownerNode}</span>
                )}
                <div className="pc-tile-overlay">
                  <button
                    type="button"
                    className="pc-tile-action is-primary"
                    onClick={(e) => {
                      e.stopPropagation();
                      onInsertAssetRef(asset, 'latest');
                    }}
                  >
                    {zh ? '+ 插入' : '+ Add'}
                  </button>
                  <button
                    type="button"
                    className="pc-tile-action"
                    title={zh ? '按当前 sha256 锁定版本插入' : 'Pin exact sha256'}
                    onClick={(e) => {
                      e.stopPropagation();
                      onInsertAssetRef(asset, 'pinned');
                    }}
                  >
                    <IconPin size={12} />
                  </button>
                </div>
              </div>
              <div className="pc-tile-caption">{asset.title}</div>
            </div>
          );
        })}
      </div>
    </aside>
  );
};

/** Separate lightweight Snapshots (No-Git CAS) popover triggered from the left studio rail. */
export const SnapshotsPopover: React.FC<SnapshotsPopoverProps> = ({
  snapshots,
  locale,
  onCreateSnapshot,
  onRollbackSnapshot,
  onClose,
}) => {
  const zh = locale === 'zh';
  const [snapNote, setSnapNote] = useState('');

  return (
    <aside className="pc-float-panel pc-snap-popover" data-testid="workspace-snapshots-popover">
      <div className="pc-float-head">
        <span className="pc-float-title">{zh ? '历史快照' : 'Snapshots'}</span>
        <button type="button" className="pc-icon-btn" onClick={onClose}><IconClose size={14} /></button>
      </div>
      <div className="pc-snap-body">
        <div className="pc-snap-form">
          <input
            type="text"
            className="pc-studio-input"
            placeholder={zh ? '输入节点或阶段备注…' : 'Milestone note…'}
            value={snapNote}
            onChange={(e) => setSnapNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && snapNote.trim()) {
                onCreateSnapshot(snapNote.trim());
                setSnapNote('');
              }
            }}
          />
          <button
            type="button"
            className="pc-studio-btn is-primary"
            disabled={!snapNote.trim()}
            onClick={() => {
              const note = snapNote.trim();
              if (!note) return;
              setSnapNote('');
              onCreateSnapshot(note);
            }}
          >
            {zh ? '保存' : 'Save'}
          </button>
        </div>

        <div className="pc-snap-list">
          {snapshots.length === 0 ? (
            <div className="pc-md-empty">{zh ? '暂无快照；无需 Git 即可随时留存并回滚工作区资产' : 'No snapshots yet; save and restore assets without Git.'}</div>
          ) : (
            [...snapshots].reverse().slice(0, 12).map((snap) => (
              <div key={snap.snapshotId} className="pc-snap-row">
                <div className="pc-snap-meta">
                  <span className="pc-snap-note" title={snap.note}>{snap.note}</span>
                  <span className="pc-snap-time">{new Date(snap.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                </div>
                <button type="button" className="pc-studio-btn" onClick={() => onRollbackSnapshot(snap.snapshotId)}>
                  {zh ? '回滚' : 'Restore'}
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </aside>
  );
};
