/**
 * Anchor-based Markdown patching, CJK+Latin word diffing, and Feishu-style Suggestion engine.
 * Ensures Agent patches produce inspectable red/green diff hunks and NEVER silently overwrite human edits.
 */
import { randomUUID } from 'node:crypto';
import { diffArrays } from 'diff';
import type { DiffSegment, DocPatchOp, DocSuggestion, TextAnchor } from '../contract/types.ts';
import { normalizeMarkdown, parseSections } from './markdown.ts';

export interface TextRange {
  start: number;
  end: number;
}

/**
 * Tokenize text into CJK characters, Latin/numeric words, punctuation, and whitespace
 * so diffing works naturally for both Chinese and English prose.
 */
export function tokenizeForDiff(text: string): string[] {
  if (!text) return [];
  return text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]|[A-Za-z0-9_'-]+|\s+|[^\sA-Za-z0-9_\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) ?? [text];
}

export function computeWordDiff(originalText: string, proposedText: string): DiffSegment[] {
  if (originalText === proposedText) {
    return originalText ? [{ kind: 'equal', text: originalText }] : [];
  }
  if (!originalText) return [{ kind: 'insert', text: proposedText }];
  if (!proposedText) return [{ kind: 'delete', text: originalText }];

  const parts = diffArrays(tokenizeForDiff(originalText), tokenizeForDiff(proposedText));
  const merged: DiffSegment[] = [];
  for (const part of parts) {
    const kind: DiffSegment['kind'] = part.added ? 'insert' : part.removed ? 'delete' : 'equal';
    const text = part.value.join('');
    if (!text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += text;
    } else {
      merged.push({ kind, text });
    }
  }
  return merged;
}

function getSectionCharBounds(markdown: string, sectionId: string): TextRange | null {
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
    offset = lineEnd + 1; // +\n
  }
  return { start, end };
}

/**
 * Locate an anchor inside `source` using exact quote + optional before/after context + optional sectionId.
 * Returns null if not found or ambiguous.
 */
export function findAnchorRange(
  source: string,
  anchor: TextAnchor,
): { range: TextRange } | { error: 'not_found' | 'ambiguous' | 'section_not_found'; matches?: number } {
  let scopeStart = 0;
  let scopeEnd = source.length;

  if (anchor.sectionId) {
    const bounds = getSectionCharBounds(source, anchor.sectionId);
    if (!bounds) return { error: 'section_not_found' };
    scopeStart = bounds.start;
    scopeEnd = bounds.end;
  }

  const quote = anchor.quote;
  if (!quote) {
    // Pure append anchor targets the end of scope
    return { range: { start: scopeEnd, end: scopeEnd } };
  }

  const slice = source.slice(scopeStart, scopeEnd);
  const candidates: TextRange[] = [];
  let searchFrom = 0;
  while (searchFrom <= slice.length) {
    const idx = slice.indexOf(quote, searchFrom);
    if (idx === -1) break;
    candidates.push({ start: scopeStart + idx, end: scopeStart + idx + quote.length });
    searchFrom = idx + 1;
  }

  if (candidates.length === 0) return { error: 'not_found' };
  if (candidates.length === 1) return { range: candidates[0]! };

  // Disambiguate using before/after context
  const before = anchor.before ?? '';
  const after = anchor.after ?? '';
  if (before || after) {
    const filtered = candidates.filter((cand) => {
      const beforeOk = !before || source.slice(Math.max(0, cand.start - before.length - 8), cand.start).includes(before);
      const afterOk = !after || source.slice(cand.end, Math.min(source.length, cand.end + after.length + 8)).includes(after);
      return beforeOk && afterOk;
    });
    if (filtered.length === 1) return { range: filtered[0]! };
    if (filtered.length > 1) return { error: 'ambiguous', matches: filtered.length };
  }

  return { error: 'ambiguous', matches: candidates.length };
}

function extractContext(source: string, start: number, end: number): { before?: string; after?: string } {
  const before = source.slice(Math.max(0, start - 32), start).replace(/\n/g, ' ').trim();
  const after = source.slice(end, Math.min(source.length, end + 32)).replace(/\n/g, ' ').trim();
  return {
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
  };
}

export class PatchAnchorError extends Error {
  reason: string;
  opIndex: number;

  constructor(message: string, reason: string, opIndex: number) {
    super(message);
    this.name = 'PatchAnchorError';
    this.reason = reason;
    this.opIndex = opIndex;
  }
}

/**
 * Validate patch ops against the current Markdown and build reviewable DocSuggestion objects.
 * Does NOT mutate the document Markdown.
 */
export function buildSuggestionsFromOps(
  markdown: string,
  baseRev: number,
  ops: DocPatchOp[],
  summary?: string,
): DocSuggestion[] {
  const source = normalizeMarkdown(markdown);
  const now = Date.now();
  const created: DocSuggestion[] = [];

  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i]!;
    if (op.op === 'append') {
      const content = normalizeMarkdown(op.content ?? '');
      if (op.sectionId) {
        const bounds = getSectionCharBounds(source, op.sectionId);
        if (!bounds) {
          throw new PatchAnchorError(`Section "${op.sectionId}" not found for append`, 'section_not_found', i);
        }
        const tailQuote = source.slice(Math.max(bounds.start, bounds.end - 48), bounds.end).trim();
        created.push({
          id: `sug-${randomUUID().slice(0, 8)}`,
          baseRev,
          op: 'append',
          anchor: {
            quote: tailQuote,
            sectionId: op.sectionId,
          },
          originalText: '',
          proposedText: content,
          segments: computeWordDiff('', content),
          reason: op.reason,
          summary,
          commentId: op.commentId,
          status: 'pending',
          createdAt: now,
        });
      } else {
        created.push({
          id: `sug-${randomUUID().slice(0, 8)}`,
          baseRev,
          op: 'append',
          anchor: { quote: '' },
          originalText: '',
          proposedText: content,
          segments: computeWordDiff('', content),
          reason: op.reason,
          summary,
          commentId: op.commentId,
          status: 'pending',
          createdAt: now,
        });
      }
      continue;
    }

    const target = normalizeMarkdown(op.target ?? '');
    const anchorQuery: TextAnchor = {
      quote: target,
      ...(op.before ? { before: op.before } : {}),
      ...(op.after ? { after: op.after } : {}),
      ...(op.sectionId ? { sectionId: op.sectionId } : {}),
    };
    const found = findAnchorRange(source, anchorQuery);
    if ('error' in found) {
      if (found.error === 'section_not_found') {
        throw new PatchAnchorError(`ops[${i}]: section "${op.sectionId}" not found`, 'section_not_found', i);
      }
      if (found.error === 'ambiguous') {
        throw new PatchAnchorError(
          `ops[${i}]: target matched ${found.matches} places; provide "before"/"after" context or "sectionId" to disambiguate`,
          'ambiguous_anchor',
          i,
        );
      }
      throw new PatchAnchorError(
        `ops[${i}]: target text not found in current document (rev ${baseRev}); call doc_read to get latest text`,
        'anchor_not_found',
        i,
      );
    }

    const ctx = extractContext(source, found.range.start, found.range.end);
    const storedAnchor: TextAnchor = {
      quote: target,
      ...(ctx.before ? { before: ctx.before } : {}),
      ...(ctx.after ? { after: ctx.after } : {}),
      ...(op.sectionId ? { sectionId: op.sectionId } : {}),
    };

    const nextContent = op.content !== undefined ? normalizeMarkdown(op.content) : '';
    let originalText = '';
    let proposedText = '';

    if (op.op === 'replace') {
      originalText = target;
      proposedText = nextContent;
    } else if (op.op === 'delete') {
      originalText = target;
      proposedText = '';
    } else if (op.op === 'insert_after') {
      originalText = '';
      proposedText = nextContent;
    } else if (op.op === 'insert_before') {
      originalText = '';
      proposedText = nextContent;
    }

    created.push({
      id: `sug-${randomUUID().slice(0, 8)}`,
      baseRev,
      op: op.op,
      anchor: storedAnchor,
      originalText,
      proposedText,
      segments: computeWordDiff(originalText, proposedText),
      reason: op.reason,
      summary,
      commentId: op.commentId,
      status: 'pending',
      createdAt: now,
    });
  }

  return created;
}

/**
 * Apply one accepted suggestion onto the current document Markdown using its stored anchor.
 */
export function applySuggestionToMarkdown(
  markdown: string,
  suggestion: DocSuggestion,
): { ok: true; markdown: string } | { ok: false; reason: string; message: string } {
  const source = normalizeMarkdown(markdown);

  if (suggestion.op === 'append') {
    if (suggestion.anchor.sectionId) {
      const bounds = getSectionCharBounds(source, suggestion.anchor.sectionId);
      if (!bounds) {
        return { ok: false, reason: 'section_not_found', message: `Section "${suggestion.anchor.sectionId}" no longer exists` };
      }
      const prefix = source.slice(0, bounds.end);
      const suffix = source.slice(bounds.end);
      const sep = prefix.endsWith('\n') || !prefix ? '\n' : '\n\n';
      const next = normalizeMarkdown(`${prefix}${sep}${suggestion.proposedText}${suffix ? `\n\n${suffix.replace(/^\n+/, '')}` : ''}`);
      return { ok: true, markdown: next };
    }
    const next = normalizeMarkdown(source ? `${source}\n\n${suggestion.proposedText}` : suggestion.proposedText);
    return { ok: true, markdown: next };
  }

  const found = findAnchorRange(source, suggestion.anchor);
  if ('error' in found) {
    return {
      ok: false,
      reason: found.error,
      message:
        found.error === 'ambiguous'
          ? 'Suggestion anchor now matches multiple passages after manual edits'
          : 'Suggestion anchor text was modified or removed; please reject this suggestion or ask the agent to re-propose',
    };
  }

  const { start, end } = found.range;
  let next: string;

  if (suggestion.op === 'replace') {
    next = `${source.slice(0, start)}${suggestion.proposedText}${source.slice(end)}`;
  } else if (suggestion.op === 'delete') {
    next = `${source.slice(0, start)}${source.slice(end)}`;
  } else if (suggestion.op === 'insert_after') {
    const isBlock = suggestion.proposedText.includes('\n') || /^(#|>|- |\d+\. |```|\|)/.test(suggestion.proposedText);
    const glue = isBlock ? '\n\n' : '';
    next = `${source.slice(0, end)}${glue}${suggestion.proposedText}${source.slice(end)}`;
  } else {
    // insert_before
    const isBlock = suggestion.proposedText.includes('\n') || /^(#|>|- |\d+\. |```|\|)/.test(suggestion.proposedText);
    const glue = isBlock ? '\n\n' : '';
    next = `${source.slice(0, start)}${suggestion.proposedText}${glue}${source.slice(start)}`;
  }

  return { ok: true, markdown: normalizeMarkdown(next) };
}
