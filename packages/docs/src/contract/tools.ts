/**
 * Hosted v2 Agent tool descriptors & input validation for @chengzhiyi/pi-docs.
 */
import type { HostedToolDescriptor } from '@chengzhiyi/pi-web-protocol';
import type { DocPatchOp, DocPatchOpKind } from './types.ts';

export const DOC_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const VALID_OPS = new Set<DocPatchOpKind>(['replace', 'insert_after', 'insert_before', 'delete', 'append']);
const MAX_PATCH_OPS = 25;

/** Strip optional `doc:` panelAlias prefix before calling runtime actions. */
export function stripDocAliasPrefix(raw: string): string {
  return raw.trim().replace(/^doc:/, '');
}

export function docTools(): HostedToolDescriptor[] {
  return [
    {
      name: 'doc_guide',
      label: 'Docs workflow guide',
      tier: 'extended',
      summary: 'Read pi-docs best practices for outline reading, anchor patching, and suggestions.',
      keywords: ['docs', 'markdown', 'guide', '文档指南'],
      description:
        'Read concise best practices for collaborating on Feishu-style Markdown documents in pi-docs (outline reading, anchor patching, red/green suggestion review, and inline comments).',
      action: 'guide',
      readonly: true,
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'doc_read',
      label: 'Read collaborative document',
      tier: 'core',
      summary: 'List workspace docs or read metadata, TOC outline, comments, and Markdown content.',
      keywords: ['docs', 'document', 'markdown', 'md', 'pidoc', '文档'],
      description:
        'Inspect a document: returns title, revision, outline TOC, open inline comments, pending AI suggestions, and either the full Markdown or a specific section by sectionId to save context tokens. Omit docId to list all documents in the workspace.',
      action: 'read',
      readonly: true,
      parameters: {
        type: 'object',
        properties: {
          docId: {
            type: 'string',
            description: 'Document ID to read. Omit to list existing documents.',
          },
          sectionId: {
            type: 'string',
            description: 'Optional outline section ID (e.g. "sec-2-architecture") to read only that section.',
          },
          outlineOnly: {
            type: 'boolean',
            description: 'When true, returns metadata, TOC outline, comments, and pending suggestions without the body text.',
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'doc_create',
      label: 'Create collaborative document',
      tier: 'core',
      summary: 'Create a collaborative Markdown document or import a workspace .md file.',
      keywords: ['docs', 'document', 'markdown', 'md', '写文档', '文档'],
      description:
        'Create a new collaborative Markdown document (or import an existing workspace .md file) and surface a clickable doc:<id> artifact card in chat.',
      action: 'create_tool',
      readonly: false,
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Document title (displayed in the Feishu-style header banner).',
          },
          markdown: {
            type: 'string',
            description: 'Initial GFM Markdown content. Supports headings, tables, checklists, code blocks, and callouts (> [!NOTE], > [!TIP], > [!WARNING], > [!IMPORTANT]).',
          },
          path: {
            type: 'string',
            description: 'Optional workspace-relative .md path to import from disk or bind for saving (e.g. "docs/rfc.md").',
          },
          saveToWorkspace: {
            type: 'boolean',
            description: 'When true and path is provided (or auto-generated under docs/), immediately commit the .md file to the workspace.',
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'doc_patch',
      label: 'Edit or propose document revisions',
      tier: 'core',
      summary: 'Apply anchored edits directly to a document (auto-versioned with 1-click undo) or queue suggestions.',
      keywords: ['docs', 'edit', 'patch', 'suggestion', '改文档', '文档'],
      description:
        'Apply targeted edits to a collaborative document using exact text anchors or sectionId. By default (mode="direct"), edits apply immediately and are recorded in unified version history so the user can undo or restore any revision in one click. Pass mode="suggest" when explicit red/green review suggestions are requested.',
      action: 'patch',
      readonly: false,
      parameters: {
        type: 'object',
        required: ['docId', 'ops'],
        properties: {
          docId: {
            type: 'string',
            description: 'Target document ID.',
          },
          mode: {
            type: 'string',
            enum: ['direct', 'suggest'],
            description: 'Edit mode: "direct" (default) applies immediately with unified undo; "suggest" queues red/green review suggestions.',
          },
          baseRev: {
            type: 'integer',
            description: 'Optional revision number observed from doc_read for optimistic concurrency hints.',
          },
          summary: {
            type: 'string',
            description: 'Short human-readable summary of this revision batch.',
          },
          ops: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_PATCH_OPS,
            description: 'Ordered list of targeted edit operations.',
            items: {
              type: 'object',
              required: ['op'],
              properties: {
                op: {
                  type: 'string',
                  enum: ['replace', 'insert_after', 'insert_before', 'delete', 'append'],
                },
                target: {
                  type: 'string',
                  description: 'Exact existing Markdown snippet to match (required for replace, insert_after, insert_before, delete).',
                },
                content: {
                  type: 'string',
                  description: 'New Markdown content (required for replace, insert_after, insert_before, append).',
                },
                before: {
                  type: 'string',
                  description: 'Optional short text immediately preceding target to disambiguate duplicate matches.',
                },
                after: {
                  type: 'string',
                  description: 'Optional short text immediately following target to disambiguate duplicate matches.',
                },
                sectionId: {
                  type: 'string',
                  description: 'Optional outline sectionId to scope matching or append at the end of that section.',
                },
                reason: {
                  type: 'string',
                  description: 'Short rationale shown alongside the suggestion card.',
                },
                commentId: {
                  type: 'string',
                  description: 'Optional inline comment ID that this suggestion addresses.',
                },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'doc_comment_reply',
      label: 'Reply to inline comment',
      tier: 'extended',
      summary: 'Reply to an inline comment thread and optionally resolve it.',
      keywords: ['comment', 'reply', 'resolve', '批注', '评论'],
      description:
        'Reply to a user inline comment thread in a collaborative document, and optionally mark it resolved.',
      action: 'comment_reply',
      readonly: false,
      parameters: {
        type: 'object',
        required: ['docId', 'commentId', 'text'],
        properties: {
          docId: {
            type: 'string',
            description: 'Target document ID.',
          },
          commentId: {
            type: 'string',
            description: 'Inline comment ID from doc_read.',
          },
          text: {
            type: 'string',
            description: 'Reply message explaining what was changed or answering the user question.',
          },
          resolve: {
            type: 'boolean',
            description: 'When true, also marks the comment thread as resolved.',
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'doc_save',
      label: 'Save document to workspace',
      tier: 'extended',
      summary: 'Commit a document to a workspace .md file with SHA-256 conflict checking.',
      keywords: ['save', 'markdown', 'md', 'export', '保存文档'],
      description:
        'Commit the document Markdown to a workspace-relative .md file (defaulting to docs/<title>.md) with SHA-256 conflict checking.',
      action: 'save_tool',
      readonly: false,
      parameters: {
        type: 'object',
        required: ['docId'],
        properties: {
          docId: {
            type: 'string',
            description: 'Target document ID.',
          },
          path: {
            type: 'string',
            description: 'Optional workspace-relative .md path (e.g. "docs/design-spec.md").',
          },
        },
        additionalProperties: false,
      },
    },
  ];
}

export function validatePatchOps(raw: unknown): DocPatchOp[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PATCH_OPS) {
    throw new Error(`ops must be an array with 1 to ${MAX_PATCH_OPS} operations`);
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`ops[${idx}] must be an object`);
    }
    const o = item as Record<string, unknown>;
    const op = o.op as DocPatchOpKind;
    if (!VALID_OPS.has(op)) {
      throw new Error(`ops[${idx}].op must be one of replace, insert_after, insert_before, delete, append`);
    }
    const target = typeof o.target === 'string' ? o.target : undefined;
    const content = typeof o.content === 'string' ? o.content : undefined;
    if (op !== 'append' && (!target || !target.length)) {
      throw new Error(`ops[${idx}].target is required for ${op}`);
    }
    if (op !== 'delete' && (content === undefined || (op !== 'replace' && !content.length))) {
      throw new Error(`ops[${idx}].content is required for ${op}`);
    }
    return {
      op,
      ...(target !== undefined ? { target } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(typeof o.before === 'string' && o.before ? { before: o.before } : {}),
      ...(typeof o.after === 'string' && o.after ? { after: o.after } : {}),
      ...(typeof o.sectionId === 'string' && o.sectionId ? { sectionId: o.sectionId } : {}),
      ...(typeof o.reason === 'string' && o.reason.trim() ? { reason: o.reason.trim().slice(0, 300) } : {}),
      ...(typeof o.commentId === 'string' && o.commentId.trim() ? { commentId: o.commentId.trim() } : {}),
    };
  });
}
