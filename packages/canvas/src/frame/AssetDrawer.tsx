import React, { useMemo, useState } from 'react';
import type { WorkspaceAssetSnapshot, WorkspaceAssetView } from '@chengzhiyi/pi-web-protocol';

export const ASSET_DRAG_MIME = 'application/x-pi-workspace-asset';

export interface AssetDrawerProps {
  assets: WorkspaceAssetView[];
  snapshots: WorkspaceAssetSnapshot[];
  loading: boolean;
  locale: 'zh' | 'en';
  workspaceAssetBase?: string;
  onRefresh: () => void;
  onInsertAssetRef: (asset: WorkspaceAssetView, pinMode: 'latest' | 'pinned') => void;
  onCreateSnapshot: (note: string) => void;
  onRollbackSnapshot: (snapshotId: string) => void;
  onClose: () => void;
}

function posterUrlOf(base: string | undefined, rel: string | undefined): string | null {
  if (!base || !rel) return null;
  const cleanBase = base.replace(/\/+$/, '');
  const encoded = rel.split('/').map((s) => encodeURIComponent(s)).join('/');
  return `${cleanBase}/${encoded}`;
}

export const AssetDrawer: React.FC<AssetDrawerProps> = ({
  assets,
  snapshots,
  loading,
  locale,
  workspaceAssetBase,
  onRefresh,
  onInsertAssetRef,
  onCreateSnapshot,
  onRollbackSnapshot,
  onClose,
}) => {
  const zh = locale === 'zh';
  const [category, setCategory] = useState('all');
  const [query, setQuery] = useState('');
  const [snapNote, setSnapNote] = useState('');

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
    <aside className="pc-asset-drawer" data-testid="workspace-asset-drawer">
      <div className="pc-drawer-head">
        <span>{zh ? '工作区资产库' : 'Workspace Assets'}</span>
        <div style={{ display: 'flex', gap: 4 }}>
          <button type="button" className="pc-btn" onClick={onRefresh} title={zh ? '刷新索引' : 'Refresh index'}>
            ↻
          </button>
          <button type="button" className="pc-btn" onClick={onClose}>
            ✕
          </button>
        </div>
      </div>

      <div className="pc-asset-controls">
        <input
          type="text"
          className="pc-input"
          placeholder={zh ? '搜索资产路径或名称…' : 'Filter assets…'}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="pc-asset-cats">
          {categories.map((cat) => (
            <button
              key={cat}
              type="button"
              className={`pc-pill pc-pill-btn ${category === cat ? 'is-active' : ''}`}
              onClick={() => setCategory(cat)}
            >
              {cat}
            </button>
          ))}
        </div>
      </div>

      <div className="pc-asset-list">
        {loading && <div className="pc-md-empty">{zh ? '索引中…' : 'Indexing…'}</div>}
        {!loading && filtered.length === 0 && (
          <div className="pc-md-empty">{zh ? '暂无匹配的工作区资产' : 'No matching workspace assets'}</div>
        )}
        {filtered.map((asset) => {
          const poster = posterUrlOf(workspaceAssetBase, asset.proxyPosterUrl);
          return (
            <div
              key={asset.assetId}
              className="pc-asset-item"
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(ASSET_DRAG_MIME, JSON.stringify(asset));
                e.dataTransfer.effectAllowed = 'copy';
              }}
            >
              <div className="pc-asset-thumb">
                {poster ? <img src={poster} alt={asset.title} draggable={false} /> : <span>{asset.category.slice(0, 3).toUpperCase()}</span>}
              </div>
              <div className="pc-asset-meta">
                <div className="pc-asset-title" title={asset.path}>{asset.title}</div>
                <div className="pc-asset-sub">
                  <span>{asset.sha256.slice(0, 8)}</span>
                  {asset.origin.kind === 'remote' && <span className="pc-pill">{asset.origin.ownerNode}</span>}
                </div>
                <div className="pc-asset-actions">
                  <button type="button" className="pc-mini-btn" onClick={() => onInsertAssetRef(asset, 'latest')}>
                    {zh ? '＋引用(最新)' : '+ Ref (Latest)'}
                  </button>
                  <button type="button" className="pc-mini-btn" onClick={() => onInsertAssetRef(asset, 'pinned')}>
                    {zh ? '📌锁定版本' : '📌 Pin'}
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <div className="pc-asset-snapshots">
        <div className="pc-asset-snap-title">{zh ? '无 Git 轻量快照' : 'Snapshots (No Git)'}</div>
        <div style={{ display: 'flex', gap: 4 }}>
          <input
            type="text"
            className="pc-input"
            placeholder={zh ? '快照备注…' : 'Snapshot note…'}
            value={snapNote}
            onChange={(e) => setSnapNote(e.target.value)}
          />
          <button
            type="button"
            className="pc-btn pc-btn-primary"
            disabled={!snapNote.trim()}
            onClick={() => {
              const note = snapNote.trim();
              if (!note) return;
              setSnapNote('');
              onCreateSnapshot(note);
            }}
          >
            {zh ? '快照' : 'Snap'}
          </button>
        </div>
        {snapshots.length > 0 && (
          <div className="pc-snap-list">
            {[...snapshots].reverse().slice(0, 6).map((snap) => (
              <div key={snap.snapshotId} className="pc-snap-row">
                <span className="pc-snap-note" title={snap.note}>{snap.note}</span>
                <button type="button" className="pc-mini-btn" onClick={() => onRollbackSnapshot(snap.snapshotId)}>
                  {zh ? '回滚' : 'Restore'}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
};
