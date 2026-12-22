import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assembleDocumentMarkdown,
  computeDocStats,
  decodeCalloutsFromBlockNote,
  encodeCalloutsForBlockNote,
  extractDocumentParts,
  findAnchorRangeInMarkdown,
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
import { evaluateDocProductionImpact, parseDocProductionLinks } from '../src/model/production-links.ts';
import { hashProductionText, normalizeProductionManifest } from '@chengzhiyi/pi-web-protocol';
import {
  buildAllCommentsPrompt,
  buildAskAiPrompt,
  buildSingleCommentPrompt,
  formatRelativeTime,
  getCopy,
} from '../src/frame/i18n.ts';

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

test('parseDocProductionLinks and evaluateDocProductionImpact detect frontmatter, #shot-xxx, [line:L01], panel links, and impact', () => {
  const md = [
    '---',
    'piProduction:',
    '  manifest: production.json',
    '  role: script',
    '  canvas: canvas:c-board',
    '  scene3d: scenes/opening.pi3d',
    '  video: video:main',
    '---',
    '# Episode Script',
    '',
    '## Shot 1 #shot-01',
    '[line:L01] Updated opening line #shot-01',
    '[line:L02] Unchanged second line #shot-02',
    '',
    'See `scenes/extra.pi3d` and `canvas:c-detail`.',
  ].join('\n');

  const links = parseDocProductionLinks(md);
  assert.equal(links.hasLinks, true);
  assert.equal(links.manifestPath, 'production.json');
  assert.equal(links.role, 'script');
  assert.deepEqual(links.shotIds, ['shot-01', 'shot-02']);
  assert.equal(links.lines.length, 2);
  assert.equal(links.lines[0]!.lineId, 'L01');
  assert.equal(links.lines[0]!.text, 'Updated opening line');
  assert.ok(links.panelLinks.some((p) => p.contentId === 'canvas:c-board' && p.panelKind === 'editor'));
  assert.ok(links.panelLinks.some((p) => p.contentId === 'scene3d:scenes/opening.pi3d' && p.panelKind === 'editor'));
  assert.ok(links.panelLinks.some((p) => p.contentId === 'video:main' && p.panelKind === 'workspace'));
  assert.ok(links.panelLinks.some((p) => p.contentId === 'scene3d:scenes/extra.pi3d'));

  const manifest = normalizeProductionManifest({
    scenes: [
      { sceneId: 'scene-1', title: 'Opening', scene3dPath: 'scenes/opening.pi3d', cameraIds: ['cam-1'] },
      { sceneId: 'scene-2', title: 'Ending', scene3dPath: 'scenes/ending.pi3d', cameraIds: ['cam-2'] },
    ],
    shots: [
      { shotId: 'shot-01', sceneId: 'scene-1', canvasNodeId: 'node-1', startSec: 0, endSec: 4, lineIds: ['L01'], lockedByHuman: false, revision: 1 },
      { shotId: 'shot-02', sceneId: 'scene-2', canvasNodeId: 'node-2', startSec: 4, endSec: 8, lineIds: ['L02'], lockedByHuman: false, revision: 1 },
    ],
    lines: [
      { lineId: 'L01', characterId: 'char-1', shotId: 'shot-01', text: 'Old opening line', textHash: hashProductionText('Old opening line'), audioId: 'aud-1', lockedByHuman: false },
      { lineId: 'L02', characterId: 'char-1', shotId: 'shot-02', text: 'Unchanged second line', textHash: hashProductionText('Unchanged second line'), audioId: 'aud-2', lockedByHuman: false },
    ],
    audio: [
      { audioId: 'aud-1', lineId: 'L01', path: 'audio/L01.mp3', sha256: '111', durationSec: 3.1 },
      { audioId: 'aud-2', lineId: 'L02', path: 'audio/L02.mp3', sha256: '222', durationSec: 2.9 },
    ],
  });

  const evaluated = evaluateDocProductionImpact(md, manifest);
  assert.deepEqual(evaluated.changedLineIds, ['L01']);
  assert.deepEqual(evaluated.impact?.affectedLineIds, ['L01']);
  assert.deepEqual(evaluated.impact?.affectedAudioIds, ['aud-1']);
  assert.deepEqual(evaluated.impact?.affectedShotIds, ['shot-01']);
  assert.deepEqual(evaluated.impact?.affectedSceneIds, ['scene-1']);
});

test('extractDocumentParts splits leading YAML frontmatter, leading H1, and body without confusing horizontal rules', () => {
  const full = [
    '---',
    'piProduction: production.json',
    'author: alice',
    '---',
    '',
    '# Episode One',
    '',
    '## Scene 1',
    '',
    'Hello world.',
  ].join('\n');
  const parts = extractDocumentParts(full);
  assert.equal(parts.frontmatter, '---\npiProduction: production.json\nauthor: alice\n---');
  assert.equal(parts.leadingH1, 'Episode One');
  assert.equal(parts.body, '## Scene 1\n\nHello world.');

  const h1Less = '## Context\n\n---\n\nParagraph after HR.';
  const parts2 = extractDocumentParts(h1Less);
  assert.equal(parts2.frontmatter, null);
  assert.equal(parts2.leadingH1, null);
  assert.equal(parts2.body, '## Context\n\n---\n\nParagraph after HR.');

  const hrAtTopUnclosed = '---\n\n# Not Frontmatter\n\nBody text.';
  const parts3 = extractDocumentParts(hrAtTopUnclosed);
  assert.equal(parts3.frontmatter, null);
  assert.equal(parts3.leadingH1, null);
  assert.equal(parts3.body, '---\n\n# Not Frontmatter\n\nBody text.');
});

test('assembleDocumentMarkdown faithfully reattaches frontmatter and optional leading H1', () => {
  assert.equal(
    assembleDocumentMarkdown({
      frontmatter: '---\npiProduction: production.json\n---',
      title: 'Updated Title',
      hasLeadingH1: true,
      body: '## Section\n\nBody text.',
    }),
    '---\npiProduction: production.json\n---\n\n# Updated Title\n\n## Section\n\nBody text.',
  );

  assert.equal(
    assembleDocumentMarkdown({
      frontmatter: null,
      title: 'Ignored Title',
      hasLeadingH1: false,
      body: '## Context\n\nStill H1-less.',
    }),
    '## Context\n\nStill H1-less.',
  );

  assert.equal(
    assembleDocumentMarkdown({
      frontmatter: null,
      title: 'Untitled Document',
      hasLeadingH1: false,
      body: '',
    }),
    '',
  );
});

test('encodeCalloutsForBlockNote and decodeCalloutsFromBlockNote roundtrip all four callout kinds while sparing code fences and plain quotes', () => {
  const md = [
    '> [!NOTE]',
    '> First note line',
    '> Second note line',
    '',
    '> [!TIP]',
    '> Single tip.',
    '',
    '> [!WARNING]',
    '> Watch out.',
    '',
    '> [!IMPORTANT]',
    '> Must read.',
    '',
    '> Plain blockquote stays plain.',
    '',
    '```markdown',
    '> [!NOTE]',
    '> Inside fenced code block.',
    '```',
  ].join('\n');

  const encoded = encodeCalloutsForBlockNote(md);
  assert.match(encoded, /PI_CALLOUT_NOTE::/);
  assert.match(encoded, /PI_CALLOUT_TIP::/);
  assert.match(encoded, /PI_CALLOUT_WARNING::/);
  assert.match(encoded, /PI_CALLOUT_IMPORTANT::/);
  // Code fence content must not be rewritten
  assert.match(encoded, /```markdown\n> \[!NOTE\]\n> Inside fenced code block\.\n```/);

  const decoded = decodeCalloutsFromBlockNote(encoded);
  assert.equal(decoded, md);
});

test('UI copy in zh and en contains zero raw developer jargon and builds localized AI prompts', () => {
  for (const loc of ['zh', 'en'] as const) {
    const copy = getCopy(loc);
    for (const [key, val] of Object.entries(copy)) {
      if (typeof val === 'string') {
        assert.doesNotMatch(val, /\b(doc_patch|baseRev|CAS)\b/, `Developer jargon leaked in ${loc}.${key}: ${val}`);
      }
    }
    assert.ok(copy.aiPresets.length >= 5);
  }

  const zhPrompt = buildAskAiPrompt('zh', { title: '方案', docId: 'abc123', rev: 2 }, { quote: '原文段落' }, '精简这段');
  assert.match(zhPrompt, /方案/);
  assert.match(zhPrompt, /精简这段/);
  assert.match(zhPrompt, /doc_patch/);

  const enPrompt = buildAskAiPrompt('en', { title: 'Spec', docId: 'abc123', rev: 2 }, { quote: 'Original text' }, 'Tighten');
  assert.match(enPrompt, /Original text/);
  assert.match(enPrompt, /Tighten/);
  assert.doesNotMatch(enPrompt, /请针对文档/);

  const singleEn = buildSingleCommentPrompt(
    'en',
    { title: 'Spec', docId: 'abc123', rev: 2 },
    { id: 'cmt-1', anchor: { quote: 'Alpha' }, text: 'Clarify Alpha' },
  );
  assert.match(singleEn, /cmt-1/);
  assert.match(singleEn, /Clarify Alpha/);
  assert.doesNotMatch(singleEn, /划词原文/);

  const allEn = buildAllCommentsPrompt('en', { title: 'Spec', docId: 'abc123', rev: 2 }, [
    { id: 'cmt-1', anchor: { quote: 'Alpha' }, text: 'Clarify Alpha' },
  ]);
  assert.match(allEn, /cmt-1/);
  assert.doesNotMatch(allEn, /请审阅/);

  assert.equal(formatRelativeTime(Date.now() - 10_000, 'zh'), '刚刚');
  assert.equal(formatRelativeTime(Date.now() - 10_000, 'en'), 'Just now');
});

test('findAnchorRangeInMarkdown matches leading H1, frontmatter, and multi-line passages without false stale positives', () => {
  const md = '---\nauthor: alice\n---\n\n# Spec Title\n\nFirst paragraph.\n\nSecond paragraph.';
  assert.ok('range' in findAnchorRangeInMarkdown(md, { quote: '# Spec Title' }));
  assert.ok('range' in findAnchorRangeInMarkdown(md, { quote: 'author: alice' }));
  assert.ok('range' in findAnchorRangeInMarkdown(md, { quote: 'First paragraph.\n\nSecond paragraph.' }));
  const missing = findAnchorRangeInMarkdown(md, { quote: 'Deleted text' });
  assert.ok('error' in missing && missing.error === 'not_found');
});
