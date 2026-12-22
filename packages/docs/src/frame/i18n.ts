/**
 * Bilingual (zh / en) human-friendly UI copy & localized Agent prompt builders for @chengzhiyi/pi-docs.
 */
import type { DocRevisionSnapshot, TextAnchor } from '../contract/types.ts';

export type Locale = 'zh' | 'en';

export interface AiPresetAction {
  id: string;
  label: string;
  instruction: string;
}

const ZH_AI_PRESETS: readonly AiPresetAction[] = [
  { id: 'tighten', label: '精简', instruction: '精简这段表达，保留核心信息，去掉冗余词句' },
  { id: 'polish', label: '润色', instruction: '润色这段文字，让表达更清晰自然、有专业质感' },
  { id: 'expand', label: '扩写', instruction: '补充具体细节和论据，把这段内容写得更完整' },
  { id: 'translate', label: '翻译', instruction: '将这段内容自然流畅地翻译为英文（若原本为英文则翻译为中文）' },
  { id: 'bullets', label: '整理为列表', instruction: '将这段内容提炼整理为结构清晰的要点列表' },
];

const EN_AI_PRESETS: readonly AiPresetAction[] = [
  { id: 'tighten', label: 'Tighten', instruction: 'Tighten this passage to be concise while keeping every key point' },
  { id: 'polish', label: 'Polish', instruction: 'Polish the wording so it reads clearly and naturally' },
  { id: 'expand', label: 'Expand', instruction: 'Expand with concrete details and supporting points' },
  { id: 'translate', label: 'Translate', instruction: 'Translate this passage naturally into Chinese (or into English if already Chinese)' },
  { id: 'bullets', label: 'To bullets', instruction: 'Restructure this passage into a clear bulleted list' },
];

const ZH = {
  appName: '文档',
  outline: '大纲',
  documents: '最近文档',
  filesTab: '文件',
  noHeadings: '输入 # 添加标题后将自动生成大纲',
  newDoc: '新建文档',
  openMd: '打开工作区 .md',
  workspaceFiles: '工作区文档',
  filterWorkspaceFiles: '搜索文档或输入工作区路径（如 docs/spec.md）…',
  noWorkspaceFiles: '当前工作区还没有 Markdown 文档',
  noMatchingFiles: '没有找到匹配的文档',
  workspaceFilesTruncated: '仅显示前 500 项，可输入关键词筛选',
  refreshFiles: '刷新工作区文件',
  openPathPlaceholder: '例如 docs/spec.md',
  openBtn: '打开',
  saveBtn: '保存',
  saveToWorkspace: '保存到工作区',
  saveAsWorkspace: '另存为工作区文件…',
  saving: '保存中…',
  saved: '已保存',
  unsaved: '待保存',
  syncing: '保存中…',
  synced: '已保存',
  diskConflictShort: '磁盘有更新',
  diskConflictMsg: (path: string) => `工作区文件 ${path} 已被外部修改`,
  reloadFromDisk: '加载磁盘最新版本',
  overwriteDisk: '覆盖磁盘文件',
  saveAsNewFile: '另存为…',
  reloadedDisk: '已加载磁盘最新版本（原内容已备份到历史版本）',
  overwroteDisk: '已用当前内容覆盖磁盘文件',
  richMode: '可视化编辑',
  sourceMode: 'Markdown 源码',
  copyFeishu: '复制为飞书 / Notion 格式',
  copiedFeishu: '已复制富文本，可直接粘贴到飞书或 Notion',
  exportMd: '导出 .md',
  exportHtml: '导出 .html',
  moreActions: '更多操作',
  historyTitle: '版本历史',
  historyEmpty: '暂无历史快照',
  historyRestore: '恢复到此版本',
  historyCurrent: '当前版本',
  historySelectHint: '点击左侧任意版本预览变动对比',
  historyKindCreate: '创建文档',
  historyKindHuman: '手动编辑',
  historyKindAgentAccept: '采纳 AI 修订',
  historyKindImport: '从磁盘加载',
  historyKindRevert: '恢复版本',
  revert: '版本历史',
  reverted: '已恢复到所选版本',
  findInDoc: '文内查找',
  findPlaceholder: '查找文档内容…',
  findNoMatches: '无匹配',
  findPrev: '上一处',
  findNext: '下一处',
  removeFromList: '从列表移除文档',
  removedDocTitle: '文档已从列表移除',
  removedDocDesc: '本地工作区中的 .md 文件未被删除，你随时可以重新打开或新建文档。',
  removedDocToast: '已从文档列表移除',
  suggestions: 'AI 修订',
  comments: '划词批注',
  accept: '采纳',
  reject: '拒绝',
  acceptAll: '全部采纳',
  rejectAll: '全部拒绝',
  acceptTooltip: '采纳这条修改建议',
  rejectTooltip: '忽略这条修改建议',
  inlineSuggestionBadge: '✨ AI 建议修改',
  allSuggestionsResolved: '已处理完所有 AI 修订建议',
  noSuggestions: '暂无待审阅的 AI 修订',
  noSuggestionsHint: '选中正文点击「AI 改写」，或按 ⌘J 直接告诉 AI 修改意见，建议会以红绿对比呈现在这里。',
  noComments: '暂无划词批注',
  noCommentsHint: '在正文中选中任意文字添加批注，再一键交给 AI 精准修改。',
  dispatchAllToAi: '全部交给 AI 处理',
  dispatchSingleToAi: '交给 AI',
  dispatchSuccess: '已发送给 AI，等待审阅建议返回',
  commentAction: '批注',
  askAiAction: 'AI 改写',
  commentPlaceholder: '写下批注或修改要求…',
  askAiPlaceholder: '或直接输入具体要求（Enter 发送）…',
  submitComment: '添加批注',
  sendToAi: '发送给 AI',
  cancel: '取消',
  replyPlaceholder: '回复批注…',
  replyBtn: '回复',
  resolve: '标记已解决',
  reopen: '重新打开',
  delete: '删除',
  resolved: '已解决',
  openStatus: '待处理',
  linkedCommentTag: '关联批注',
  staleAnchorBadge: '原文已变更',
  staleAnchorRepropose: '让 AI 重新提议',
  staleAnchorDismiss: '忽略',
  humanAuthor: '你',
  agentAuthor: 'AI',
  wordsUnit: '字',
  minRead: '分钟阅读',
  untitled: '无标题文档',
  editorPlaceholder: '开始写作，或输入 / 插入标题、列表、提示块与表格…',
  welcomeTitle: '文档',
  welcomeSubtitle: '专注于写作本身，随时划词或按 ⌘J 让 AI 协同打磨。',
  tplBlank: '空白文档',
  tplBlankDesc: '从纯净纸面开始写作',
  tplRfc: '技术方案',
  tplRfcDesc: '背景、核心设计与里程碑',
  tplPrd: '产品需求',
  tplPrdDesc: '目标、用户流程与验收清单',
  tplMeeting: '会议纪要',
  tplMeetingDesc: '议题、决议与待办清单',
  opReplace: '替换',
  opInsertAfter: '后插',
  opInsertBefore: '前插',
  opDelete: '删除',
  opAppend: '追加',
  savePathPrompt: '保存到工作区路径（例如 docs/plan.md）',
  loading: '正在打开文档…',
  slashEmpty: '无匹配命令',
  showResolved: '显示已解决',
  hideResolved: '隐藏已解决',
  pendingCount: (n: number) => `${n} 条待审修订`,
  openCommentsCount: (n: number) => `${n} 条批注`,
  reviewPillSummary: (sugs: number, cmts: number) => {
    if (sugs > 0 && cmts > 0) return `${sugs} 修订 · ${cmts} 批注`;
    if (sugs > 0) return `${sugs} 条待审修订`;
    return `${cmts} 条待处理批注`;
  },
  productionLinks: '制作联动',
  shotsLabel: (n: number) => `${n} 镜`,
  linesLabel: (n: number) => `${n} 台词`,
  impactLabel: (lines: number, shots: number, scenes: number) => `改动 ${lines} 句 → 影响 ${shots} 镜 / ${scenes} 场景`,
  lockedSkippedLabel: (n: number) => `已保护 ${n} 锁定项`,
  sendImpactToAi: '增量更新下游 ↗',
  calloutGroup: '提示块',
  calloutNoteTitle: '提示块 · 说明',
  calloutNoteSubtext: '蓝色说明高亮框',
  calloutTipTitle: '提示块 · 技巧',
  calloutTipSubtext: '绿色建议高亮框',
  calloutWarningTitle: '提示块 · 注意',
  calloutWarningSubtext: '琥珀色警告高亮框',
  calloutImportantTitle: '提示块 · 重要',
  calloutImportantSubtext: '紫色重点高亮框',
  aiPresets: ZH_AI_PRESETS,
};

const EN: typeof ZH = {
  appName: 'Docs',
  outline: 'Outline',
  documents: 'Recent Docs',
  filesTab: 'Files',
  noHeadings: 'Type # to add headings for an automatic outline',
  newDoc: 'New Doc',
  openMd: 'Open workspace .md',
  workspaceFiles: 'Workspace Files',
  filterWorkspaceFiles: 'Search docs or enter a path (e.g. docs/spec.md)…',
  noWorkspaceFiles: 'No Markdown files in this workspace yet',
  noMatchingFiles: 'No matching documents',
  workspaceFilesTruncated: 'Showing first 500 entries; filter to narrow down',
  refreshFiles: 'Refresh workspace files',
  openPathPlaceholder: 'e.g. docs/spec.md',
  openBtn: 'Open',
  saveBtn: 'Save',
  saveToWorkspace: 'Save to workspace',
  saveAsWorkspace: 'Save to workspace path…',
  saving: 'Saving…',
  saved: 'Saved',
  unsaved: 'Unsaved',
  syncing: 'Saving…',
  synced: 'Saved',
  diskConflictShort: 'File changed on disk',
  diskConflictMsg: (path: string) => `${path} was modified outside Docs`,
  reloadFromDisk: 'Load latest from disk',
  overwriteDisk: 'Overwrite disk file',
  saveAsNewFile: 'Save as…',
  reloadedDisk: 'Loaded latest file from disk (your draft is backed up in Version History)',
  overwroteDisk: 'Overwrote workspace file with current content',
  richMode: 'Visual Editor',
  sourceMode: 'Markdown Source',
  copyFeishu: 'Copy for Feishu / Notion',
  copiedFeishu: 'Copied rich HTML (ready to paste into Feishu or Notion)',
  exportMd: 'Export .md',
  exportHtml: 'Export .html',
  moreActions: 'More actions',
  historyTitle: 'Version History',
  historyEmpty: 'No snapshots yet',
  historyRestore: 'Restore this version',
  historyCurrent: 'Current',
  historySelectHint: 'Select a snapshot to preview changes',
  historyKindCreate: 'Created',
  historyKindHuman: 'Edited',
  historyKindAgentAccept: 'Accepted AI edit',
  historyKindImport: 'Loaded from disk',
  historyKindRevert: 'Restored',
  revert: 'Version History',
  reverted: 'Restored selected version',
  findInDoc: 'Find in document',
  findPlaceholder: 'Find in document…',
  findNoMatches: 'No matches',
  findPrev: 'Previous match',
  findNext: 'Next match',
  removeFromList: 'Remove from Docs list',
  removedDocTitle: 'Removed from Docs list',
  removedDocDesc: 'Your workspace .md file on disk was not deleted. You can reopen it anytime or start a new doc.',
  removedDocToast: 'Removed from Docs list',
  suggestions: 'Suggestions',
  comments: 'Comments',
  accept: 'Accept',
  reject: 'Reject',
  acceptAll: 'Accept All',
  rejectAll: 'Reject All',
  acceptTooltip: 'Accept this suggestion',
  rejectTooltip: 'Reject this suggestion',
  inlineSuggestionBadge: '✨ AI suggestion',
  allSuggestionsResolved: 'All AI suggestions reviewed',
  noSuggestions: 'No pending AI suggestions',
  noSuggestionsHint: 'Select any passage and click Ask AI, or press ⌘J to ask your agent for revisions shown as red/green diffs.',
  noComments: 'No inline comments yet',
  noCommentsHint: 'Select any passage to add a review comment, then send it to your agent in one click.',
  dispatchAllToAi: 'Send All to AI',
  dispatchSingleToAi: 'Send to AI',
  dispatchSuccess: 'Sent to your agent',
  commentAction: 'Comment',
  askAiAction: 'Ask AI',
  commentPlaceholder: 'Leave a review comment or request…',
  askAiPlaceholder: 'Or type a custom instruction (Enter to send)…',
  submitComment: 'Add Comment',
  sendToAi: 'Send to AI',
  cancel: 'Cancel',
  replyPlaceholder: 'Write a reply…',
  replyBtn: 'Reply',
  resolve: 'Resolve',
  reopen: 'Reopen',
  delete: 'Delete',
  resolved: 'Resolved',
  openStatus: 'Open',
  linkedCommentTag: 'Linked comment',
  staleAnchorBadge: 'Source text changed',
  staleAnchorRepropose: 'Ask AI to re-propose',
  staleAnchorDismiss: 'Dismiss',
  humanAuthor: 'You',
  agentAuthor: 'AI',
  wordsUnit: 'words',
  minRead: 'min read',
  untitled: 'Untitled Document',
  editorPlaceholder: 'Start writing, or type / to insert headings, lists, callouts, and tables…',
  welcomeTitle: 'Docs',
  welcomeSubtitle: 'Focus on your writing. Select any text or press ⌘J to co-edit with your agent.',
  tplBlank: 'Blank Doc',
  tplBlankDesc: 'Start from a clean page',
  tplRfc: 'Technical Design',
  tplRfcDesc: 'Context, architecture & milestones',
  tplPrd: 'Product Spec',
  tplPrdDesc: 'Goals, user flows & acceptance',
  tplMeeting: 'Meeting Notes',
  tplMeetingDesc: 'Agenda, decisions & action items',
  opReplace: 'Replace',
  opInsertAfter: 'Insert after',
  opInsertBefore: 'Insert before',
  opDelete: 'Delete',
  opAppend: 'Append',
  savePathPrompt: 'Save to workspace path (e.g. docs/plan.md)',
  loading: 'Opening document…',
  slashEmpty: 'No matching commands',
  showResolved: 'Show resolved',
  hideResolved: 'Hide resolved',
  pendingCount: (n: number) => `${n} pending suggestion${n === 1 ? '' : 's'}`,
  openCommentsCount: (n: number) => `${n} comment${n === 1 ? '' : 's'}`,
  reviewPillSummary: (sugs: number, cmts: number) => {
    if (sugs > 0 && cmts > 0) return `${sugs} edits · ${cmts} comments`;
    if (sugs > 0) return `${sugs} suggestion${sugs === 1 ? '' : 's'}`;
    return `${cmts} comment${cmts === 1 ? '' : 's'}`;
  },
  productionLinks: 'Production Links',
  shotsLabel: (n: number) => `${n} shot${n === 1 ? '' : 's'}`,
  linesLabel: (n: number) => `${n} line${n === 1 ? '' : 's'}`,
  impactLabel: (lines: number, shots: number, scenes: number) =>
    `${lines} line${lines === 1 ? '' : 's'} changed → ${shots} shot${shots === 1 ? '' : 's'} · ${scenes} scene${scenes === 1 ? '' : 's'}`,
  lockedSkippedLabel: (n: number) => `${n} locked protected`,
  sendImpactToAi: 'Incremental Update ↗',
  calloutGroup: 'Callouts',
  calloutNoteTitle: 'Callout · Note',
  calloutNoteSubtext: 'Blue informational callout',
  calloutTipTitle: 'Callout · Tip',
  calloutTipSubtext: 'Green helpful tip callout',
  calloutWarningTitle: 'Callout · Warning',
  calloutWarningSubtext: 'Amber caution callout',
  calloutImportantTitle: 'Callout · Important',
  calloutImportantSubtext: 'Purple highlight callout',
  aiPresets: EN_AI_PRESETS,
};

export function getCopy(locale: Locale): typeof ZH {
  return locale === 'en' ? EN : ZH;
}

export function historyKindLabel(kind: DocRevisionSnapshot['kind'], locale: Locale): string {
  const t = getCopy(locale);
  switch (kind) {
    case 'create':
      return t.historyKindCreate;
    case 'human':
      return t.historyKindHuman;
    case 'agent_accept':
      return t.historyKindAgentAccept;
    case 'import':
      return t.historyKindImport;
    case 'revert':
      return t.historyKindRevert;
  }
}

export function formatRelativeTime(timestamp: number, locale: Locale, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (diffSec < 45) return locale === 'en' ? 'Just now' : '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return locale === 'en' ? `${diffMin}m ago` : `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return locale === 'en' ? `${diffHour}h ago` : `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return locale === 'en' ? `${diffDay}d ago` : `${diffDay} 天前`;
  const d = new Date(timestamp);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

export function buildAskAiPrompt(
  locale: Locale,
  doc: { title: string; docId: string; rev: number },
  anchor: TextAnchor,
  instruction: string,
): string {
  if (locale === 'en') {
    return [
      `Please propose targeted revisions for the selected passage in "${doc.title}" (docId: \`${doc.docId}\`, rev: ${doc.rev}) using \`doc_patch\` (do not rewrite the entire document):`,
      '',
      `> ${anchor.quote}`,
      '',
      `Request: ${instruction}`,
    ].join('\n');
  }
  return [
    `请针对文档「${doc.title}」(docId: \`${doc.docId}\`, rev: ${doc.rev}) 中的以下选中内容提出修订建议（请使用 \`doc_patch\` 提交红绿修订，不要整篇重写）：`,
    '',
    `> ${anchor.quote}`,
    '',
    `修改要求：${instruction}`,
  ].join('\n');
}

export function buildSingleCommentPrompt(
  locale: Locale,
  doc: { title: string; docId: string; rev: number },
  comment: { id: string; anchor: TextAnchor; text: string },
): string {
  if (locale === 'en') {
    return [
      `Please review and address this inline comment in "${doc.title}" (docId: \`${doc.docId}\`, rev: ${doc.rev}).`,
      'Read the latest text with `doc_read`, submit a targeted `doc_patch` linked with `commentId`, and reply via `doc_comment_reply`:',
      '',
      `- [commentId: \`${comment.id}\`] Passage: "${comment.anchor.quote.slice(0, 140)}"`,
      `  Comment: ${comment.text}`,
    ].join('\n');
  }
  return [
    `请审阅并处理文档「${doc.title}」(docId: \`${doc.docId}\`, rev: ${doc.rev}) 中的这条划词批注。`,
    '请先用 `doc_read` 读取最新内容，再用 `doc_patch` 提交精准的红绿修订建议（在 op 中带上对应的 `commentId`），并用 `doc_comment_reply` 回复说明修改点：',
    '',
    `- [commentId: \`${comment.id}\`] 划词原文：「${comment.anchor.quote.slice(0, 140)}」`,
    `  批注要求：${comment.text}`,
  ].join('\n');
}

export function buildAllCommentsPrompt(
  locale: Locale,
  doc: { title: string; docId: string; rev: number },
  openComments: Array<{ id: string; anchor: TextAnchor; text: string }>,
): string {
  if (locale === 'en') {
    return [
      `Please review and address all ${openComments.length} open inline comment(s) in "${doc.title}" (docId: \`${doc.docId}\`, rev: ${doc.rev}).`,
      'Read the latest text with `doc_read`, submit targeted `doc_patch` suggestions linked with each `commentId`, and reply via `doc_comment_reply`:',
      '',
      ...openComments.map(
        (c, i) =>
          `${i + 1}. [commentId: \`${c.id}\`] Passage: "${c.anchor.quote.slice(0, 140)}"\n   Comment: ${c.text}`,
      ),
    ].join('\n');
  }
  return [
    `请审阅并处理文档「${doc.title}」(docId: \`${doc.docId}\`, rev: ${doc.rev}) 中的全部 ${openComments.length} 条划词批注。`,
    '请先用 `doc_read` 读取最新内容，再用 `doc_patch` 为每条批注提交精准的红绿修订建议（在 op 中带上对应的 `commentId`），并用 `doc_comment_reply` 回复说明修改点：',
    '',
    ...openComments.map(
      (c, i) =>
        `${i + 1}. [commentId: \`${c.id}\`] 划词原文：「${c.anchor.quote.slice(0, 140)}」\n   批注要求：${c.text}`,
    ),
  ].join('\n');
}
