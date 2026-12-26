#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_AGENTS_LINES = 80;
export const VALID_L2_LAYERS = new Set(['design', 'architecture', 'domain', 'runbook', 'guide']);
export const VALID_L2_STATUSES = new Set(['active', 'draft']);
const TEXT_EXTENSIONS = new Set([
  '.md',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.mjs',
  '.js',
  '.cjs',
  '.json',
  '.yml',
  '.yaml',
  '.html',
  '.css',
]);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'artifacts', 'assets']);
const SKIP_BASENAMES = new Set(['pnpm-lock.yaml', 'package-lock.json']);

const LEAK_RULES = [
  {
    id: 'host-path-unix',
    pattern: /(?:^|[\s"'`(=:])\/(?:Users|home)\/(?!\.\.\.|<)[A-Za-z0-9._-]+\//,
    message: 'Real host user directory path leaked',
  },
  {
    id: 'host-path-windows',
    pattern: /(?:^|[\s"'`(=:])[A-Za-z]:\\Users\\(?!\.\.\.|<)[A-Za-z0-9._-]+\\/,
    message: 'Real Windows user directory path leaked',
  },
  {
    id: 'private-repo-ref',
    pattern: new RegExp('\\bchengzhiyi/' + 'pi-ops\\b'),
    message: 'Private repository reference leaked',
  },
  {
    id: 'token-leak',
    pattern: new RegExp('\\b(?:gh' + 'p|github_' + 'pat)_[A-Za-z0-9_]{6,}\\b'),
    message: 'Potential token credential leaked',
  },
  {
    id: 'cookie-path-leak',
    pattern: new RegExp('biliup/' + 'cookies\\.json'),
    message: 'Private cookie path leaked',
  },
];

function toPosix(p) {
  return p.split('\\').join('/');
}

function unquote(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseFrontmatter(content) {
  const normalized = content.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return null;
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) {
    return null;
  }
  const raw = normalized.slice(4, endIdx);
  const data = {};
  const lines = raw.split('\n');
  let activeArrayKey = null;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const listMatch = line.match(/^\s+-\s+(.*)$/);
    if (listMatch && activeArrayKey) {
      data[activeArrayKey].push(unquote(listMatch[1]));
      continue;
    }
    const kvMatch = line.match(/^([A-Za-z0-9_-]+):(.*)$/);
    if (!kvMatch) {
      activeArrayKey = null;
      continue;
    }
    const key = kvMatch[1];
    const rest = kvMatch[2].trim();
    if (!rest) {
      data[key] = [];
      activeArrayKey = key;
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      const inner = rest.slice(1, -1).trim();
      data[key] = inner ? inner.split(',').map(part => unquote(part)).filter(Boolean) : [];
      activeArrayKey = null;
    } else {
      data[key] = unquote(rest);
      activeArrayKey = null;
    }
  }
  return data;
}

function walkMarkdownFiles(dir, { excludeDirs = [] } = {}) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (excludeDirs.includes(entry.name)) continue;
      results.push(...walkMarkdownFiles(full, { excludeDirs }));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(full);
    }
  }
  return results.sort();
}

export function collectL2Docs(rootDir) {
  const docsDir = resolve(rootDir, 'docs');
  const files = walkMarkdownFiles(docsDir, { excludeDirs: ['archive', 'superpowers'] });
  const docs = [];
  const issues = [];
  const seenIds = new Set();

  for (const filePath of files) {
    const relPath = toPosix(relative(rootDir, filePath));
    const content = readFileSync(filePath, 'utf8');
    const fm = parseFrontmatter(content);
    if (!fm) {
      issues.push({ check: 'frontmatter', file: relPath, message: 'Missing YAML frontmatter' });
      continue;
    }
    for (const field of ['id', 'title', 'layer', 'triggers', 'updated', 'status']) {
      if (fm[field] === undefined || fm[field] === '') {
        issues.push({ check: 'frontmatter', file: relPath, message: `Missing required field "${field}"` });
      }
    }
    if (typeof fm.id === 'string') {
      if (seenIds.has(fm.id)) {
        issues.push({ check: 'frontmatter', file: relPath, message: `Duplicate doc id "${fm.id}"` });
      }
      seenIds.add(fm.id);
    }
    if (fm.layer && !VALID_L2_LAYERS.has(fm.layer)) {
      issues.push({ check: 'frontmatter', file: relPath, message: `Invalid layer "${fm.layer}"` });
    }
    if (fm.status && !VALID_L2_STATUSES.has(fm.status)) {
      issues.push({ check: 'frontmatter', file: relPath, message: `Invalid L2 status "${fm.status}"` });
    }
    if (!Array.isArray(fm.triggers) || fm.triggers.length === 0) {
      issues.push({ check: 'frontmatter', file: relPath, message: '"triggers" must be a non-empty array' });
    }
    if (typeof fm.updated === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(fm.updated)) {
      issues.push({ check: 'frontmatter', file: relPath, message: `"updated" must be YYYY-MM-DD (got "${fm.updated}")` });
    }
    docs.push({
      id: String(fm.id ?? ''),
      title: String(fm.title ?? ''),
      layer: String(fm.layer ?? ''),
      triggers: Array.isArray(fm.triggers) ? fm.triggers.map(String) : [],
      updated: String(fm.updated ?? ''),
      status: String(fm.status ?? ''),
      path: relPath,
    });
  }

  docs.sort((a, b) => a.id.localeCompare(b.id));
  return { docs, issues };
}

function escapeCell(text) {
  return String(text).replace(/\|/g, '\\|');
}

export function renderIndexMarkdown(docs) {
  const lines = [
    '---',
    'id: knowledge-index',
    'title: "pi-extensions Knowledge Index (L1)"',
    'layer: index',
    'generated_by: scripts/knowledge-guard.mjs',
    '---',
    '',
    '# Knowledge Index (L1)',
    '',
    '> Auto-generated from L2 document frontmatter (`docs/*.md`). Regenerate with `node scripts/knowledge-guard.mjs --write`.',
    '',
    '| ID | Title | Layer | Triggers | Status | Path |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  for (const doc of docs) {
    const triggers = doc.triggers.join(', ');
    lines.push(
      `| \`${escapeCell(doc.id)}\` | ${escapeCell(doc.title)} | \`${escapeCell(doc.layer)}\` | ${escapeCell(triggers)} | \`${escapeCell(doc.status)}\` | [${escapeCell(doc.path)}](${doc.path}) |`,
    );
  }

  lines.push(
    '',
    '## L3 Excluded Directories',
    '',
    '- [`docs/archive/`](docs/archive/README.md) — Historical release notes and point-in-time snapshots.',
    '- [`docs/superpowers/`](docs/superpowers/) — Heavy design specs and implementation plans.',
    '',
  );

  return lines.join('\n');
}

export function checkAgentsBudget(rootDir) {
  const agentsPath = resolve(rootDir, 'AGENTS.md');
  if (!existsSync(agentsPath)) {
    return { lines: 0, issues: [{ check: 'l0-budget', file: 'AGENTS.md', message: 'Missing AGENTS.md' }] };
  }
  const content = readFileSync(agentsPath, 'utf8').replace(/\r\n/g, '\n');
  const lineCount = content.endsWith('\n') ? content.slice(0, -1).split('\n').length : content.split('\n').length;
  const issues = [];
  if (lineCount > MAX_AGENTS_LINES) {
    issues.push({
      check: 'l0-budget',
      file: 'AGENTS.md',
      message: `AGENTS.md has ${lineCount} lines, exceeding limit of ${MAX_AGENTS_LINES}`,
    });
  }
  return { lines: lineCount, issues };
}

export function checkIndexSync(rootDir, docs) {
  const indexPath = resolve(rootDir, 'INDEX.md');
  const expected = renderIndexMarkdown(docs);
  if (!existsSync(indexPath)) {
    return [{ check: 'index-sync', file: 'INDEX.md', message: 'Missing INDEX.md (run --write)' }];
  }
  const actual = readFileSync(indexPath, 'utf8').replace(/\r\n/g, '\n');
  if (actual !== expected) {
    return [{ check: 'index-sync', file: 'INDEX.md', message: 'INDEX.md is out of sync with docs/ frontmatter (run --write)' }];
  }
  return [];
}

function stripCodeBlocksAndInlineCode(content) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  let fence = null;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!fence) {
      const openMatch = trimmed.match(/^(`{3,}|~{3,})/);
      if (openMatch) {
        fence = openMatch[1];
        kept.push('');
        continue;
      }
      kept.push(line.replace(/`[^`\n]+`/g, ''));
    } else {
      const closeChar = fence[0];
      const closePattern = new RegExp(`^${closeChar}{${fence.length},}\\s*$`);
      if (closePattern.test(trimmed)) {
        fence = null;
      }
      kept.push('');
    }
  }
  return kept.join('\n');
}

function extractLinkTarget(raw) {
  let target = raw.trim();
  if (target.startsWith('<')) {
    const closeAngle = target.indexOf('>');
    if (closeAngle !== -1) {
      target = target.slice(1, closeAngle).trim();
    }
  } else {
    const spaceIdx = target.search(/\s/);
    if (spaceIdx !== -1) {
      target = target.slice(0, spaceIdx);
    }
  }
  return target;
}

export function checkMarkdownLinks(rootDir) {
  const candidates = [];
  for (const rel of ['AGENTS.md', 'INDEX.md', 'README.md']) {
    const full = resolve(rootDir, rel);
    if (existsSync(full)) candidates.push(full);
  }
  candidates.push(...walkMarkdownFiles(resolve(rootDir, 'docs')));

  const issues = [];
  const linkRegex = /!?\[[^\]]*\]\(([^)]+)\)/g;

  for (const filePath of candidates) {
    const relFile = toPosix(relative(rootDir, filePath));
    const stripped = stripCodeBlocksAndInlineCode(readFileSync(filePath, 'utf8'));
    let match;
    while ((match = linkRegex.exec(stripped)) !== null) {
      const target = extractLinkTarget(match[1]);
      if (
        !target ||
        target.startsWith('#') ||
        target.startsWith('http://') ||
        target.startsWith('https://') ||
        target.startsWith('mailto:') ||
        target.startsWith('tel:') ||
        target.startsWith('data:') ||
        (target.includes('<') && target.includes('>'))
      ) {
        continue;
      }
      const cleanPath = target.split('#')[0].split('?')[0];
      if (!cleanPath) continue;
      let decoded = cleanPath;
      try {
        decoded = decodeURIComponent(cleanPath);
      } catch {
        // Keep literal path if malformed URI encoding
      }
      const resolved = resolve(dirname(filePath), decoded);
      if (!existsSync(resolved)) {
        issues.push({
          check: 'broken-link',
          file: relFile,
          message: `Broken relative link "${target}"`,
        });
      }
    }
  }
  return issues;
}

function collectFilesRecursively(dir, rootDir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || SKIP_BASENAMES.has(entry.name)) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursively(full, rootDir));
    } else if (entry.isFile() && TEXT_EXTENSIONS.has(extname(entry.name))) {
      files.push(toPosix(relative(rootDir, full)));
    }
  }
  return files;
}

function listCandidateFilesForLeakCheck(rootDir) {
  const relSet = new Set();
  const isGitRepo = existsSync(resolve(rootDir, '.git'));

  if (isGitRepo) {
    try {
      const raw = execFileSync('git', ['-C', rootDir, 'ls-files', '-z'], { encoding: 'utf8' });
      for (const entry of raw.split('\0')) {
        if (!entry) continue;
        const full = resolve(rootDir, entry);
        if (existsSync(full) && statSync(full).isFile()) {
          relSet.add(entry);
        }
      }
    } catch {
      for (const rel of collectFilesRecursively(rootDir, rootDir)) relSet.add(rel);
    }

    // Also inspect uncommitted new files in knowledge & guard paths
    for (const rel of ['AGENTS.md', 'INDEX.md', 'README.md']) {
      if (existsSync(resolve(rootDir, rel))) relSet.add(rel);
    }
    for (const dirRel of ['docs', 'scripts']) {
      const fullDir = resolve(rootDir, dirRel);
      if (existsSync(fullDir)) {
        for (const rel of collectFilesRecursively(fullDir, rootDir)) relSet.add(rel);
      }
    }
  } else {
    for (const rel of collectFilesRecursively(rootDir, rootDir)) relSet.add(rel);
  }

  return [...relSet]
    .filter(rel => {
      const parts = rel.split('/');
      if (parts.some(part => SKIP_DIRS.has(part))) return false;
      const base = parts[parts.length - 1];
      if (SKIP_BASENAMES.has(base)) return false;
      return TEXT_EXTENSIONS.has(extname(rel));
    })
    .sort();
}

export function checkLeaks(rootDir) {
  const issues = [];
  for (const rel of listCandidateFilesForLeakCheck(rootDir)) {
    const full = resolve(rootDir, rel);
    const content = readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      for (const rule of LEAK_RULES) {
        if (rule.pattern.test(line)) {
          issues.push({
            check: rule.id,
            file: rel,
            line: i + 1,
            message: `${rule.message} at ${rel}:${i + 1}`,
          });
        }
      }
    }
  }
  return issues;
}

export function runKnowledgeGuard({ rootDir, write = false } = {}) {
  const targetRoot = resolve(rootDir ?? resolve(dirname(fileURLToPath(import.meta.url)), '..'));
  const { docs, issues: docIssues } = collectL2Docs(targetRoot);

  if (write) {
    if (docIssues.length > 0) {
      return { ok: false, agentsLines: 0, docsCount: docs.length, issues: docIssues };
    }
    writeFileSync(resolve(targetRoot, 'INDEX.md'), renderIndexMarkdown(docs), 'utf8');
  }

  const agents = checkAgentsBudget(targetRoot);
  const indexIssues = checkIndexSync(targetRoot, docs);
  const linkIssues = checkMarkdownLinks(targetRoot);
  const leakIssues = checkLeaks(targetRoot);

  const issues = [...docIssues, ...agents.issues, ...indexIssues, ...linkIssues, ...leakIssues];
  return {
    ok: issues.length === 0,
    agentsLines: agents.lines,
    docsCount: docs.length,
    issues,
  };
}

function main(argv) {
  const write = argv.includes('--write');
  const check = argv.includes('--check');
  const json = argv.includes('--json');

  if (!write && !check) {
    console.error('Usage: node scripts/knowledge-guard.mjs [--write] [--check] [--json]');
    process.exit(2);
  }

  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const result = runKnowledgeGuard({ rootDir, write });

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(
      `[knowledge-guard] PASS (${result.agentsLines}/${MAX_AGENTS_LINES} L0 lines, ${result.docsCount} L2 docs indexed)`,
    );
  } else {
    console.error(`[knowledge-guard] FAIL (${result.issues.length} issue(s)):`);
    for (const issue of result.issues) {
      const loc = issue.line ? `${issue.file}:${issue.line}` : issue.file;
      console.error(`  - [${issue.check}] ${loc}: ${issue.message}`);
    }
  }

  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
