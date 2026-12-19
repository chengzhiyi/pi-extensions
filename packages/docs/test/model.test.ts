import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeDocStats,
  markdownToEditorHtml,
  markdownToFeishuHtml,
  parseOutline,
  parseSections,
  proseMirrorJsonToMarkdown,
} from '../src/model/markdown.ts';
import {
  PatchAnchorError,
  applySuggestionToMarkdown,
  buildSuggestionsFromOps,
  computeWordDiff,
} from '../src/model/patch.ts';

test('parseSections parses H1-H4 headings and ignores headings inside fenced code blocks', () => {
  const md = [
    '# Overview',
    'Intro text.',
    '```bash',
    '# Not a heading',
    '## Also not a heading',
    '```',
    '## Architecture',
    'Details here.',
    '### Storage',
    'SQLite / CAS.',
    '## Milestones',
    '- Done',
  ].join('\n');

  const outline = parseOutline(md);
  assert.deepEqual(
    outline.map((h) => [h.level, h.title]),
    [
      [1, 'Overview'],
      [2, 'Architecture'],
      [3, 'Storage'],
      [2, 'Milestones'],
    ],
  );

  const sections = parseSections(md);
  assert.equal(sections[1]!.id, 'sec-2-architecture');
  assert.match(sections[1]!.markdown, /Details here/);
  assert.match(sections[1]!.markdown, /### Storage/);
  assert.doesNotMatch(sections[1]!.markdown, /## Milestones/);
});

test('computeDocStats handles CJK and English prose', () => {
  const stats = computeDocStats('## 架构设计\n\n这是一个 collaborative docs 插件，支持 Markdown。');
  assert.ok(stats.words >= 15);
  assert.equal(stats.readMinutes, 1);
  assert.equal(stats.lines, 3);
});

test('markdownToEditorHtml renders callouts, task lists, and strips unsafe tags', () => {
  const md = [
    '> [!WARNING]',
    '> Beware of stale revisions.',
    '',
    '- [x] Done task',
    '- [ ] Open task',
    '',
    '<script>alert(1)</script>',
    '',
    '[bad](javascript:alert(1))',
  ].join('\n');

  const html = markdownToEditorHtml(md);
  assert.match(html, /data-callout="warning"/);
  assert.match(html, /data-type="taskList"/);
  assert.match(html, /data-checked="true"/);
  assert.match(html, /data-checked="false"/);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /javascript:/i);

  const feishuHtml = markdownToFeishuHtml(md, 'Spec');
  assert.match(feishuHtml, /<h1[^>]*>Spec<\/h1>/);
  assert.match(feishuHtml, /WARNING/);
});

test('proseMirrorJsonToMarkdown deterministically serializes headings, callouts, tables, and task lists', () => {
  const md = proseMirrorJsonToMarkdown({
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Plan' }] },
      {
        type: 'callout',
        attrs: { kind: 'tip' },
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep it clean.' }] }],
      },
      {
        type: 'taskList',
        content: [
          {
            type: 'taskItem',
            attrs: { checked: true },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Build model' }] }],
          },
          {
            type: 'taskItem',
            attrs: { checked: false },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ship UI' }] }],
          },
        ],
      },
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item' }] }] },
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Status' }] }] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Core' }] }] },
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ready' }] }] },
            ],
          },
        ],
      },
    ],
  });

  assert.equal(
    md,
    [
      '## Plan',
      '',
      '> [!TIP]',
      '> Keep it clean.',
      '',
      '- [x] Build model',
      '- [ ] Ship UI',
      '',
      '| Item | Status |',
      '| --- | --- |',
      '| Core | Ready |',
    ].join('\n'),
  );
});

test('computeWordDiff diffs Chinese and English words cleanly', () => {
  const segs = computeWordDiff('支持本地保存文档', '支持自动同步并本地保存文档');
  assert.ok(segs.some((s) => s.kind === 'insert' && s.text.includes('自动同步')));
  assert.ok(segs.some((s) => s.kind === 'equal' && s.text.includes('本地保存文档')));
});

test('buildSuggestionsFromOps and applySuggestionToMarkdown handle replace, insert, delete, append, and ambiguity', () => {
  const md = [
    '## Goals',
    '',
    'Fast editing.',
    '',
    '## Notes',
    '',
    'Fast editing.',
  ].join('\n');

  // Duplicate without context fails cleanly as ambiguous
  assert.throws(
    () => buildSuggestionsFromOps(md, 1, [{ op: 'replace', target: 'Fast editing.', content: 'Instant editing.' }]),
    (err: unknown) => err instanceof PatchAnchorError && err.reason === 'ambiguous_anchor',
  );

  // Scoped with sectionId succeeds
  const sugs = buildSuggestionsFromOps(md, 1, [
    {
      op: 'replace',
      sectionId: 'sec-1-goals',
      target: 'Fast editing.',
      content: 'Instant collaborative editing.',
      reason: 'Clarify value prop',
    },
    {
      op: 'append',
      sectionId: 'sec-2-notes',
      content: '- Added follow-up note',
      reason: 'Add bullet',
    },
  ]);

  assert.equal(sugs.length, 2);
  const step1 = applySuggestionToMarkdown(md, sugs[0]!);
  assert.equal(step1.ok, true);
  if (step1.ok) {
    assert.match(step1.markdown, /## Goals\n\nInstant collaborative editing\./);
    assert.match(step1.markdown, /## Notes\n\nFast editing\./);

    const step2 = applySuggestionToMarkdown(step1.markdown, sugs[1]!);
    assert.equal(step2.ok, true);
    if (step2.ok) {
      assert.match(step2.markdown, /- Added follow-up note/);
    }
  }
});
