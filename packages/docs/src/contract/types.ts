/**
 * Shared contract types for @chengzhiyi/pi-docs (Hosted v2 collaborative document plugin).
 */

export type CalloutKind = 'note' | 'tip' | 'warning' | 'important';

export interface DocOutlineItem {
  id: string;
  level: 1 | 2 | 3 | 4;
  title: string;
  startLine: number;
  endLine: number;
}

export interface DocSection extends DocOutlineItem {
  markdown: string;
}

export interface TextAnchor {
  /** Exact quoted passage in plain text / Markdown. Empty only for pure append ops. */
  quote: string;
  /** Short text immediately preceding the quote for disambiguation. */
  before?: string;
  /** Short text immediately following the quote for disambiguation. */
  after?: string;
  /** Optional heading section ID narrowing the search range. */
  sectionId?: string;
}

export interface DocCommentReply {
  id: string;
  author: 'human' | 'agent';
  text: string;
  createdAt: number;
}

export interface DocComment {
  id: string;
  anchor: TextAnchor;
  author: 'human' | 'agent';
  text: string;
  status: 'open' | 'resolved';
  createdAt: number;
  updatedAt: number;
  replies: DocCommentReply[];
}

export type DocPatchOpKind = 'replace' | 'insert_after' | 'insert_before' | 'delete' | 'append';

export interface DocPatchOp {
  op: DocPatchOpKind;
  /** Target text anchor in Markdown (required for replace, insert_after, insert_before, delete). */
  target?: string;
  /** New Markdown text (required for replace, insert_after, insert_before, append). */
  content?: string;
  /** Short preceding context for disambiguation when target appears multiple times. */
  before?: string;
  /** Short following context for disambiguation when target appears multiple times. */
  after?: string;
  /** Optional outline section ID to scope matching or append target. */
  sectionId?: string;
  /** Brief explanation shown to the human reviewer. */
  reason?: string;
  /** Optional open comment ID that this edit resolves or addresses. */
  commentId?: string;
}

export interface DiffSegment {
  kind: 'equal' | 'delete' | 'insert';
  text: string;
}

export interface DocSuggestion {
  id: string;
  baseRev: number;
  op: DocPatchOpKind;
  anchor: TextAnchor;
  originalText: string;
  proposedText: string;
  segments: DiffSegment[];
  reason?: string;
  summary?: string;
  commentId?: string;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: number;
  resolvedAt?: number;
}

export interface DocRevisionSnapshot {
  rev: number;
  kind: 'create' | 'human' | 'agent_accept' | 'import' | 'revert';
  summary: string;
  markdown: string;
  timestamp: number;
}

export interface DocStats {
  words: number;
  characters: number;
  lines: number;
  readMinutes: number;
}

export interface DocRecord {
  schema: number;
  docId: string;
  title: string;
  rev: number;
  markdown: string;
  comments: DocComment[];
  suggestions: DocSuggestion[];
  history: DocRevisionSnapshot[];
  path: string | null;
  diskHash: string | null;
  savedRev: number | null;
  updatedAt: number;
}

export interface DocSummary {
  docId: string;
  title: string;
  rev: number;
  path: string | null;
  savedRev: number | null;
  unsaved: boolean;
  openCommentCount: number;
  pendingSuggestionCount: number;
  isBlankDraft: boolean;
  stats: DocStats;
  updatedAt: number;
}

export interface DocReadPayload {
  doc: DocRecord;
  outline: DocOutlineItem[];
  stats: DocStats;
}

export interface WorkspaceFileEntry {
  path: string;
  name: string;
  kind: 'file' | 'dir';
  bytes?: number;
  mtimeMs?: number;
}

export interface WorkspaceFilesResult {
  supported: boolean;
  entries: WorkspaceFileEntry[];
  truncated: boolean;
}
