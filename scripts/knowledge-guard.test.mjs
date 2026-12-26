import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_AGENTS_LINES, runKnowledgeGuard } from './knowledge-guard.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function createMinimalFixtureRepo(t) {
  const root = await mkdtemp(join(tmpdir(), 'pi-ext-kg-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs', 'archive'), { recursive: true });
  await mkdir(join(root, 'docs', 'superpowers', 'plans'), { recursive: true });
  await writeFile(join(root, 'AGENTS.md'), '# L0\n\nSee [INDEX.md](INDEX.md).\n', 'utf8');
  await writeFile(join(root, 'README.md'), '# Repo\n\nPlaceholder: `/Users/.../repo` and `/Users/<name>/repo` and `openfilm/home/`.\n', 'utf8');
  await writeFile(
    join(root, 'docs', 'sample-guide.md'),
    [
      '---',
      'id: sample-guide',
      'title: "Sample Guide"',
      'layer: guide',
      'triggers: [sample, guide]',
      'updated: "2026-12-26"',
      'status: active',
      '---',
      '',
      '# Sample Guide',
      '',
      'Back to [README](../README.md).',
      '',
    ].join('\n'),
    'utf8',
  );
  await writeFile(join(root, 'docs', 'archive', 'README.md'), '# Archive\n', 'utf8');
  await writeFile(join(root, 'docs', 'archive', 'old-snapshot.md'), '# Old snapshot\n', 'utf8');
  await writeFile(join(root, 'docs', 'superpowers', 'plans', 'heavy-plan.md'), '# Heavy plan\n', 'utf8');

  const init = runKnowledgeGuard({ rootDir: root, write: true });
  assert.equal(init.ok, true, `Fixture initialization failed: ${JSON.stringify(init.issues)}`);
  return root;
}

test('live pi-extensions repository passes knowledge-guard checks', () => {
  const res = runKnowledgeGuard({ rootDir: REPO_ROOT });
  assert.equal(res.ok, true, `Knowledge guard failed: ${JSON.stringify(res.issues, null, 2)}`);
  assert.ok(res.agentsLines > 0 && res.agentsLines <= MAX_AGENTS_LINES);
  assert.ok(res.docsCount >= 4);
});

test('fails when AGENTS.md exceeds 80-line L0 budget', async t => {
  const root = await createMinimalFixtureRepo(t);
  const bloated = Array.from({ length: MAX_AGENTS_LINES + 1 }, (_, i) => `Line ${i + 1}`).join('\n') + '\n';
  await writeFile(join(root, 'AGENTS.md'), bloated, 'utf8');

  const res = runKnowledgeGuard({ rootDir: root });
  assert.equal(res.ok, false);
  assert.ok(res.issues.some(issue => issue.check === 'l0-budget'));
});

test('fails when INDEX.md drifts out of sync and recovers with --write', async t => {
  const root = await createMinimalFixtureRepo(t);
  await writeFile(join(root, 'INDEX.md'), '# Stale Index\n', 'utf8');

  const failed = runKnowledgeGuard({ rootDir: root });
  assert.equal(failed.ok, false);
  assert.ok(failed.issues.some(issue => issue.check === 'index-sync'));

  const fixed = runKnowledgeGuard({ rootDir: root, write: true });
  assert.equal(fixed.ok, true);
  assert.equal(fixed.docsCount, 1);
});

test('fails on broken relative Markdown links in L0/L1/L2/L3 docs', async t => {
  const root = await createMinimalFixtureRepo(t);
  await writeFile(join(root, 'docs', 'archive', 'broken.md'), 'See [missing](../does-not-exist.md).\n', 'utf8');

  const res = runKnowledgeGuard({ rootDir: root });
  assert.equal(res.ok, false);
  assert.ok(res.issues.some(issue => issue.check === 'broken-link' && issue.file === 'docs/archive/broken.md'));
});

test('fails on L2 docs missing frontmatter', async t => {
  const root = await createMinimalFixtureRepo(t);
  await writeFile(join(root, 'docs', 'missing-fm.md'), '# No frontmatter\n', 'utf8');

  const res = runKnowledgeGuard({ rootDir: root });
  assert.equal(res.ok, false);
  assert.ok(res.issues.some(issue => issue.check === 'frontmatter' && issue.file === 'docs/missing-fm.md'));
});

test('detects host-path, private-repo, and token leaks while allowing placeholders', async t => {
  const root = await createMinimalFixtureRepo(t);
  const unixLeak = '/' + 'Users/' + 'alice/dev/pi-extensions';
  const homeLeak = '/' + 'home/' + 'bob/project';
  const winLeak = 'C:' + '\\Users\\' + 'carol\\repo';
  const privateRepo = 'chengzhiyi/' + 'pi-ops';
  const fakeToken = 'ghp_' + '1234567890abcdef';

  await writeFile(
    join(root, 'README.md'),
    [
      '# Leak test',
      `cd ${unixLeak}`,
      `cd ${homeLeak}`,
      `dir ${winLeak}`,
      `See ${privateRepo}`,
      `token=${fakeToken}`,
      '',
    ].join('\n'),
    'utf8',
  );

  const res = runKnowledgeGuard({ rootDir: root });
  assert.equal(res.ok, false);
  const checks = new Set(res.issues.map(issue => issue.check));
  assert.ok(checks.has('host-path-unix'));
  assert.ok(checks.has('host-path-windows'));
  assert.ok(checks.has('private-repo-ref'));
  assert.ok(checks.has('token-leak'));
});
