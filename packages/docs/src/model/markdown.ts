/**
 * Markdown outline parsing, statistics, safe HTML rendering (editor & Feishu clipboard),
 * and deterministic ProseMirror JSON -> GFM Markdown serialization.
 */
import { marked } from 'marked';
import type { CalloutKind, DocOutlineItem, DocSection, DocStats, TextAnchor } from '../contract/types.ts';

const CALLOUT_LABELS: Record<CalloutKind, { label: string; bg: string; border: string; accent: string }> = {
  note: { label: 'NOTE', bg: '#eff6ff', border: '#93c5fd', accent: '#1d4ed8' },
  tip: { label: 'TIP', bg: '#ecfdf5', border: '#6ee7b7', accent: '#047857' },
  warning: { label: 'WARNING', bg: '#fffbeb', border: '#fcd34d', accent: '#b45309' },
  important: { label: 'IMPORTANT', bg: '#faf5ff', border: '#d8b4fe', accent: '#7e22ce' },
};

export function normalizeMarkdown(md: string): string {
  return md.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trimEnd();
}

export interface DocumentParts {
  frontmatter: string | null;
  leadingH1: string | null;
  body: string;
}

/**
 * Split a Markdown document into optional leading YAML frontmatter (`--- ... ---`),
 * optional leading `# H1` title, and remaining body Markdown without touching
 * horizontal rules or headings inside the body.
 */
export function extractDocumentParts(markdown: string): DocumentParts {
  const normalized = normalizeMarkdown(markdown);
  if (!normalized) {
    return { frontmatter: null, leadingH1: null, body: '' };
  }

  const lines = normalized.split('\n');
  let frontmatter: string | null = null;
  let bodyStart = 0;

  if ((lines[0] ?? '').trim() === '---') {
    let closeIdx = -1;
    let hasYamlEntry = false;
    for (let i = 1; i < Math.min(lines.length, 80); i += 1) {
      const trimmed = (lines[i] ?? '').trim();
      if (trimmed === '---') {
        closeIdx = i;
        break;
      }
      if (/^[a-zA-Z0-9_-]+\s*:/.test(trimmed)) {
        hasYamlEntry = true;
      }
    }
    if (closeIdx > 1 && hasYamlEntry) {
      frontmatter = lines.slice(0, closeIdx + 1).join('\n');
      bodyStart = closeIdx + 1;
    }
  }

  while (bodyStart < lines.length && (lines[bodyStart] ?? '').trim() === '') {
    bodyStart += 1;
  }

  let leadingH1: string | null = null;
  const firstLine = lines[bodyStart] ?? '';
  const h1Match = /^#\s+(.+?)\s*#*\s*$/.exec(firstLine);
  if (h1Match) {
    leadingH1 = h1Match[1]!.trim();
    bodyStart += 1;
    while (bodyStart < lines.length && (lines[bodyStart] ?? '').trim() === '') {
      bodyStart += 1;
    }
  }

  const body = normalizeMarkdown(lines.slice(bodyStart).join('\n'));
  return { frontmatter, leadingH1, body };
}

/**
 * Reassemble canonical Markdown from frontmatter, optional unified leading `# H1`, and body.
 */
export function assembleDocumentMarkdown(parts: {
  frontmatter: string | null;
  title: string;
  hasLeadingH1: boolean;
  body: string;
}): string {
  const segments: string[] = [];
  const fm = parts.frontmatter?.trim();
  if (fm) segments.push(fm);
  const title = parts.title.trim();
  if (parts.hasLeadingH1 && title) {
    segments.push(`# ${title}`);
  }
  const body = normalizeMarkdown(parts.body).replace(/^\n+/, '');
  if (body) segments.push(body);
  return normalizeMarkdown(segments.join('\n\n'));
}

/**
 * Encode GitHub/Feishu callout blockquotes (`> [!NOTE|TIP|WARNING|IMPORTANT]`)
 * into deterministic sentinel blockquotes so BlockNote parses and preserves them
 * without altering fenced code blocks or plain blockquotes.
 */
export function encodeCalloutsForBlockNote(markdown: string): string {
  const normalized = normalizeMarkdown(markdown);
  if (!normalized) return '';
  const lines = normalized.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }

    const headerMatch = /^>\s*\[!(NOTE|TIP|WARNING|IMPORTANT)\]\s*(.*)$/i.exec(line);
    if (!headerMatch) {
      out.push(line);
      continue;
    }

    const kind = headerMatch[1]!.toUpperCase();
    const inlineRest = headerMatch[2]!.trim();
    const bodyLines: string[] = [];
    if (inlineRest) bodyLines.push(inlineRest);

    while (i + 1 < lines.length && /^>/.test(lines[i + 1] ?? '')) {
      i += 1;
      bodyLines.push((lines[i] ?? '').replace(/^>\s?/, ''));
    }

    if (bodyLines.length === 0) {
      out.push(`> PI_CALLOUT_${kind}::`);
    } else {
      out.push(`> PI_CALLOUT_${kind}:: ${bodyLines[0]!}`);
      for (let j = 1; j < bodyLines.length; j += 1) {
        out.push(bodyLines[j] ? `> ${bodyLines[j]}` : '>');
      }
    }
  }

  return normalizeMarkdown(out.join('\n'));
}

/**
 * Decode BlockNote sentinel callouts back into canonical `> [!NOTE|TIP|WARNING|IMPORTANT]` Markdown
 * while leaving fenced code blocks untouched.
 */
export function decodeCalloutsFromBlockNote(markdown: string): string {
  const normalized = normalizeMarkdown(markdown);
  if (!normalized) return '';
  const lines = normalized.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }

    const sentinelMatch = /^>\s*PI\\?_CALLOUT\\?_(NOTE|TIP|WARNING|IMPORTANT)::\s?(.*)$/i.exec(line);
    if (!sentinelMatch) {
      out.push(line);
      continue;
    }

    const kind = sentinelMatch[1]!.toUpperCase();
    const firstBody = sentinelMatch[2]!;
    out.push(`> [!${kind}]`);
    if (firstBody) {
      out.push(`> ${firstBody}`);
    }
    while (i + 1 < lines.length && /^>/.test(lines[i + 1] ?? '')) {
      i += 1;
      out.push(lines[i]!);
    }
  }

  return normalizeMarkdown(out.join('\n'));
}

export function slugifyHeading(text: string): string {
  const cleaned = text
    .toLowerCase()
    .replace(/[`*_~[\]()#]/g, '')
    .replace(/[^\w\u4e00-\u9fff\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 48);
  return cleaned || 'section';
}

/** Parse H1-H4 headings while skipping fenced code blocks. */
export function parseSections(markdown: string): DocSection[] {
  const lines = normalizeMarkdown(markdown).split('\n');
  const rawHeadings: Array<{ level: 1 | 2 | 3 | 4; title: string; startLine: number }> = [];

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;

    const headingMatch = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length as 1 | 2 | 3 | 4;
      const title = headingMatch[2]!.trim();
      if (title) {
        rawHeadings.push({ level, title, startLine: i });
      }
    }
  }

  return rawHeadings.map((h, idx) => {
    let endLine = lines.length - 1;
    for (let j = idx + 1; j < rawHeadings.length; j += 1) {
      if (rawHeadings[j]!.level <= h.level) {
        endLine = rawHeadings[j]!.startLine - 1;
        break;
      }
    }
    const id = `sec-${idx + 1}-${slugifyHeading(h.title)}`;
    return {
      id,
      level: h.level,
      title: h.title,
      startLine: h.startLine,
      endLine: Math.max(h.startLine, endLine),
      markdown: lines.slice(h.startLine, Math.max(h.startLine, endLine) + 1).join('\n'),
    };
  });
}

export function parseOutline(markdown: string): DocOutlineItem[] {
  return parseSections(markdown).map(({ id, level, title, startLine, endLine }) => ({
    id,
    level,
    title,
    startLine,
    endLine,
  }));
}

export interface MarkdownTextRange {
  start: number;
  end: number;
}

function getSectionBoundsInMarkdown(markdown: string, sectionId: string): MarkdownTextRange | null {
  const sections = parseSections(markdown);
  const sec = sections.find((s) => s.id === sectionId);
  if (!sec) return null;
  const lines = markdown.split('\n');
  let offset = 0;
  let start = 0;
  let end = markdown.length;
  for (let i = 0; i < lines.length; i += 1) {
    if (i === sec.startLine) start = offset;
    const lineEnd = offset + lines[i]!.length;
    if (i === sec.endLine) {
      end = lineEnd;
      break;
    }
    offset = lineEnd + 1;
  }
  return { start, end };
}

/**
 * Browser-safe canonical Markdown anchor locator shared by runtime patching and UI stale-anchor detection.
 */
export function findAnchorRangeInMarkdown(
  source: string,
  anchor: TextAnchor,
): { range: MarkdownTextRange } | { error: 'not_found' | 'ambiguous' | 'section_not_found'; matches?: number } {
  const normalized = normalizeMarkdown(source);
  let scopeStart = 0;
  let scopeEnd = normalized.length;

  if (anchor.sectionId) {
    const bounds = getSectionBoundsInMarkdown(normalized, anchor.sectionId);
    if (!bounds) return { error: 'section_not_found' };
    scopeStart = bounds.start;
    scopeEnd = bounds.end;
  }

  const quote = normalizeMarkdown(anchor.quote ?? '');
  if (!quote) {
    return { range: { start: scopeEnd, end: scopeEnd } };
  }

  const slice = normalized.slice(scopeStart, scopeEnd);
  const candidates: MarkdownTextRange[] = [];
  let searchFrom = 0;
  while (searchFrom <= slice.length) {
    const idx = slice.indexOf(quote, searchFrom);
    if (idx === -1) break;
    candidates.push({ start: scopeStart + idx, end: scopeStart + idx + quote.length });
    searchFrom = idx + 1;
  }

  if (candidates.length === 0) return { error: 'not_found' };
  if (candidates.length === 1) return { range: candidates[0]! };

  const before = anchor.before ?? '';
  const after = anchor.after ?? '';
  if (before || after) {
    const filtered = candidates.filter((cand) => {
      const beforeOk = !before || normalized.slice(Math.max(0, cand.start - before.length - 8), cand.start).includes(before);
      const afterOk = !after || normalized.slice(cand.end, Math.min(normalized.length, cand.end + after.length + 8)).includes(after);
      return beforeOk && afterOk;
    });
    if (filtered.length === 1) return { range: filtered[0]! };
    if (filtered.length > 1) return { error: 'ambiguous', matches: filtered.length };
  }

  return { error: 'ambiguous', matches: candidates.length };
}

export function computeDocStats(markdown: string): DocStats {
  const normalized = normalizeMarkdown(markdown);
  if (!normalized) return { words: 0, characters: 0, lines: 0, readMinutes: 0 };
  const stripped = normalized
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`~|-]/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  const cjkCount = (stripped.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  const latinWords = stripped
    .replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  const words = cjkCount + latinWords;
  const characters = normalized.replace(/\s/g, '').length;
  const lines = normalized.split('\n').length;
  const readMinutes = words === 0 ? 0 : Math.max(1, Math.ceil(words / 280));
  return { words, characters, lines, readMinutes };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sanitizeHref(href: string): string {
  const trimmed = href.trim();
  if (/^(https?:|mailto:|#)/i.test(trimmed)) return trimmed;
  return '';
}

/**
 * Convert GFM Markdown into clean HTML that Tiptap parses faithfully
 * (including callout blocks and Tiptap task lists).
 */
export function markdownToEditorHtml(markdown: string): string {
  const normalized = normalizeMarkdown(markdown);
  if (!normalized) return '<p></p>';

  // Render via marked with GFM enabled
  const rawHtml = marked.parse(normalized, {
    gfm: true,
    breaks: false,
    async: false,
  }) as string;

  // Strip potentially unsafe tags/handlers (defense in depth alongside CSP)
  let html = rawHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/href\s*=\s*"([^"]*)"/gi, (_m, url: string) => {
      const safe = sanitizeHref(url);
      return safe ? `href="${escapeHtml(safe)}"` : 'href="#"';
    });

  // Transform GitHub/Feishu-style callout blockquotes:
  // <blockquote><p>[!NOTE]\nContent</p></blockquote> -> <div data-callout="note"><p>Content</p></div>
  html = html.replace(
    /<blockquote>\s*<p>\[!(NOTE|TIP|WARNING|IMPORTANT)\](?:\s*<br\s*\/?>|\s*\n|\s+)?([\s\S]*?)<\/blockquote>/gi,
    (_m, rawKind: string, rest: string) => {
      const kind = rawKind.toLowerCase() as CalloutKind;
      const body = rest.trimStart();
      const inner = body.startsWith('</p>') ? body.slice(4) : `<p>${body}`;
      return `<div data-callout="${kind}" class="pi-callout pi-callout-${kind}">${inner || '<p></p>'}</div>`;
    },
  );

  // Transform marked GFM task list HTML into Tiptap's TaskList/TaskItem structure
  html = html.replace(/<ul>(\s*<li>\s*<input\b[^>]*type="checkbox"[^>]*>[\s\S]*?)<\/ul>/gi, (_m, inner: string) => {
    const items = inner.replace(
      /<li>\s*<input\b([^>]*)type="checkbox"([^>]*)>\s*([\s\S]*?)<\/li>/gi,
      (_li, pre: string, post: string, content: string) => {
        const checked = /\bchecked\b/i.test(`${pre} ${post}`);
        const body = content.trim().startsWith('<p>') ? content.trim() : `<p>${content.trim()}</p>`;
        return `<li data-type="taskItem" data-checked="${checked ? 'true' : 'false'}">${body}</li>`;
      },
    );
    return `<ul data-type="taskList">${items}</ul>`;
  });

  return html;
}

/**
 * Convert Markdown to clean inline-styled HTML suitable for pasting directly into Feishu Docs / Notion.
 */
export function markdownToFeishuHtml(markdown: string, title?: string): string {
  const editorHtml = markdownToEditorHtml(markdown);
  const styled = editorHtml
    .replace(
      /<div data-callout="(note|tip|warning|important)"[^>]*>([\s\S]*?)<\/div>/gi,
      (_m, kind: string, inner: string) => {
        const cfg = CALLOUT_LABELS[(kind.toLowerCase() as CalloutKind)] ?? CALLOUT_LABELS.note;
        return `<div style="background:${cfg.bg};border-left:4px solid ${cfg.border};padding:10px 14px;border-radius:6px;margin:12px 0;"><strong style="color:${cfg.accent};font-size:12px;letter-spacing:0.04em;">${cfg.label}</strong>${inner}</div>`;
      },
    )
    .replace(
      /<table>/gi,
      '<table style="border-collapse:collapse;width:100%;margin:12px 0;font-size:14px;">',
    )
    .replace(
      /<th>/gi,
      '<th style="border:1px solid #d0d7de;background:#f6f8fa;padding:8px 12px;text-align:left;font-weight:600;">',
    )
    .replace(
      /<td>/gi,
      '<td style="border:1px solid #d0d7de;padding:8px 12px;text-align:left;">',
    )
    .replace(
      /<pre><code[^>]*>/gi,
      '<pre style="background:#f6f8fa;padding:12px 14px;border-radius:6px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;overflow-x:auto;"><code>',
    )
    .replace(
      /<blockquote>/gi,
      '<blockquote style="border-left:3px solid #d0d7de;margin:12px 0;padding:4px 14px;color:#57606a;">',
    );

  const heading = title ? `<h1 style="font-size:24px;font-weight:700;margin:0 0 16px;">${escapeHtml(title)}</h1>` : '';
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;font-size:15px;line-height:1.7;color:#1f2329;">${heading}${styled}</div>`;
}

/** Minimal ProseMirror JSON node shape for deterministic Markdown serialization. */
export interface PmJsonMark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface PmJsonNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: PmJsonNode[];
  marks?: PmJsonMark[];
  text?: string;
}

function serializeInline(nodes: PmJsonNode[] | undefined): string {
  if (!nodes?.length) return '';
  return nodes
    .map((node) => {
      if (node.type === 'hardBreak') return '  \n';
      if (node.type !== 'text') return serializeInline(node.content);
      let text = node.text ?? '';
      const marks = node.marks ?? [];
      const hasCode = marks.some((m) => m.type === 'code');
      if (hasCode) {
        const ticks = text.includes('`') ? '``' : '`';
        text = `${ticks}${text}${ticks}`;
      }
      for (const mark of marks) {
        if (mark.type === 'code') continue;
        if (mark.type === 'bold') text = `**${text}**`;
        else if (mark.type === 'italic') text = `*${text}*`;
        else if (mark.type === 'strike') text = `~~${text}~~`;
        else if (mark.type === 'highlight') text = `==${text}==`;
        else if (mark.type === 'underline') text = `<u>${text}</u>`;
        else if (mark.type === 'link') {
          const href = typeof mark.attrs?.href === 'string' ? sanitizeHref(mark.attrs.href) : '';
          if (href) text = `[${text}](${href})`;
        }
      }
      return text;
    })
    .join('');
}

function serializeTable(node: PmJsonNode): string {
  const rows = (node.content ?? []).filter((r) => r.type === 'tableRow');
  if (!rows.length) return '';
  const matrix = rows.map((row) =>
    (row.content ?? []).map((cell) =>
      (cell.content ?? [])
        .map((child) => serializeInline(child.content))
        .join(' ')
        .replace(/\|/g, '\\|')
        .replace(/\n+/g, ' ')
        .trim(),
    ),
  );
  const colCount = Math.max(1, ...matrix.map((r) => r.length));
  const padRow = (cells: string[]) => {
    const padded = Array.from({ length: colCount }, (_, i) => cells[i] ?? '');
    return `| ${padded.join(' | ')} |`;
  };
  const header = padRow(matrix[0] ?? []);
  const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  const body = matrix.slice(1).map(padRow);
  return [header, sep, ...body].join('\n');
}

function indentLines(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((line) => (line ? `${prefix}${line}` : prefix.trimEnd()))
    .join('\n');
}

function serializeListItem(item: PmJsonNode, bullet: string, depth: number): string {
  const blocks = item.content ?? [];
  if (!blocks.length) return `${'  '.repeat(depth)}${bullet}`;
  const indent = '  '.repeat(depth);
  const parts: string[] = [];
  blocks.forEach((child, idx) => {
    if (idx === 0 && child.type === 'paragraph') {
      parts.push(`${indent}${bullet}${serializeInline(child.content)}`);
    } else if (child.type === 'bulletList' || child.type === 'orderedList' || child.type === 'taskList') {
      parts.push(serializeBlock(child, depth + 1));
    } else {
      const rendered = serializeBlock(child, depth + 1);
      parts.push(idx === 0 ? `${indent}${bullet}${rendered.trimStart()}` : indentLines(rendered, `${indent}  `));
    }
  });
  return parts.join('\n');
}

function serializeBlock(node: PmJsonNode, depth = 0): string {
  switch (node.type) {
    case 'paragraph':
      return serializeInline(node.content);
    case 'heading': {
      const level = Math.min(4, Math.max(1, Number(node.attrs?.level ?? 1)));
      return `${'#'.repeat(level)} ${serializeInline(node.content)}`;
    }
    case 'blockquote': {
      const inner = (node.content ?? []).map((c) => serializeBlock(c, depth)).join('\n\n');
      return inner
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n');
    }
    case 'callout': {
      const kind = String(node.attrs?.kind ?? 'note').toUpperCase();
      const inner = (node.content ?? []).map((c) => serializeBlock(c, depth)).join('\n\n');
      const bodyLines = inner ? inner.split('\n').map((line) => (line ? `> ${line}` : '>')) : [];
      return [`> [!${kind}]`, ...bodyLines].join('\n');
    }
    case 'codeBlock': {
      const lang = typeof node.attrs?.language === 'string' ? node.attrs.language.trim() : '';
      const code = (node.content ?? []).map((c) => c.text ?? '').join('');
      const fence = code.includes('```') ? '~~~~' : '```';
      return `${fence}${lang}\n${code}\n${fence}`;
    }
    case 'horizontalRule':
      return '---';
    case 'bulletList':
      return (node.content ?? []).map((item) => serializeListItem(item, '- ', depth)).join('\n');
    case 'orderedList': {
      const start = Number(node.attrs?.start ?? 1);
      return (node.content ?? [])
        .map((item, idx) => serializeListItem(item, `${start + idx}. `, depth))
        .join('\n');
    }
    case 'taskList':
      return (node.content ?? [])
        .map((item) => {
          const checked = Boolean(item.attrs?.checked);
          return serializeListItem(item, checked ? '- [x] ' : '- [ ] ', depth);
        })
        .join('\n');
    case 'table':
      return serializeTable(node);
    default:
      return (node.content ?? []).map((c) => serializeBlock(c, depth)).filter(Boolean).join('\n\n');
  }
}

/** Deterministically serialize a Tiptap/ProseMirror JSON document into clean GFM Markdown. */
export function proseMirrorJsonToMarkdown(doc: PmJsonNode): string {
  if (!doc || !Array.isArray(doc.content)) return '';
  const blocks = doc.content.map((node) => serializeBlock(node, 0));
  return normalizeMarkdown(blocks.join('\n\n'));
}
