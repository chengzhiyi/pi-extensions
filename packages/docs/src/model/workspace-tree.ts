/**
 * Pure tree builder for workspace Markdown/PiDoc directory browsing in `@chengzhiyi/pi-docs`.
 */
import type { WorkspaceFileEntry } from '../contract/types.ts';

export interface WorkspaceTreeNode {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  children: WorkspaceTreeNode[];
}

const DOC_EXT_RE = /\.(md|markdown|pidoc)$/i;

function sortTree(nodes: WorkspaceTreeNode[]): WorkspaceTreeNode[] {
  nodes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  for (const node of nodes) {
    if (node.kind === 'dir') sortTree(node.children);
  }
  return nodes;
}

export function buildWorkspaceFileTree(entries: readonly WorkspaceFileEntry[], query = ''): WorkspaceTreeNode[] {
  const needle = query.trim().toLowerCase();
  const root: WorkspaceTreeNode[] = [];
  const dirMap = new Map<string, WorkspaceTreeNode>();
  const seenFiles = new Set<string>();

  const ensureDir = (dirPath: string): WorkspaceTreeNode => {
    const existing = dirMap.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split('/');
    const name = parts[parts.length - 1] || dirPath;
    const node: WorkspaceTreeNode = { name, path: dirPath, kind: 'dir', children: [] };
    dirMap.set(dirPath, node);
    if (parts.length === 1) {
      root.push(node);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join('/'));
      parent.children.push(node);
    }
    return node;
  };

  for (const entry of entries) {
    if (entry.kind !== 'file') continue;
    const cleanPath = entry.path.trim().replaceAll('\\', '/').replace(/^\.?\/+/, '');
    if (!cleanPath || !DOC_EXT_RE.test(cleanPath) || seenFiles.has(cleanPath)) continue;
    if (needle && !cleanPath.toLowerCase().includes(needle) && !entry.name.toLowerCase().includes(needle)) {
      continue;
    }
    seenFiles.add(cleanPath);
    const parts = cleanPath.split('/');
    const fileName = parts[parts.length - 1] || entry.name || cleanPath;
    const fileNode: WorkspaceTreeNode = { name: fileName, path: cleanPath, kind: 'file', children: [] };
    if (parts.length === 1) {
      root.push(fileNode);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join('/'));
      parent.children.push(fileNode);
    }
  }

  return sortTree(root);
}
