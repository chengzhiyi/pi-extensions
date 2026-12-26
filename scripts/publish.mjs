import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { packWorkspace, verifyInstallation } from './pack.mjs';
import { planReleases, readPublishedPackage } from './release.mjs';
import { readWorkspace } from './workspace.mjs';
import { restageAfterRejection, stageArchive } from './staging.mjs';

const DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'];

const NON_RETRYABLE_AUTH_PATTERNS = [
  /\b(?:ENEEDAUTH|E401|E403|E404)\b/i,
  /You need to authorize this machine/i,
  /Access token expired or revoked/i,
  /Unable to authenticate/i,
  /Trusted Publish(?:er|ing)/i,
  /\bOIDC\b.*(?:fail|error|missing|denied|unauthorized)/i,
  /authentication.*required/i,
  /code E40[134]\b/i,
];

function matches(item, published) {
  return published?.version === item.version && published.piRelease?.fingerprint === item.fingerprint;
}

export function formatError(error) {
  if (!error) return 'Unknown error';
  const parts = [];
  if (error instanceof Error && error.message) parts.push(error.message);
  else if (typeof error === 'string') parts.push(error);
  else if (typeof error?.message === 'string') parts.push(error.message);
  if (typeof error?.code === 'string' && !parts.some(p => p.includes(error.code))) {
    parts.push(`code=${error.code}`);
  }
  const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : Buffer.isBuffer(error?.stderr) ? error.stderr.toString('utf8').trim() : '';
  if (stderr && !parts.some(p => p.includes(stderr))) parts.push(stderr);
  return parts.join(' | ').trim() || String(error);
}

/** Detect clear npm auth/OIDC errors where polling the registry for 15 minutes is pointless. */
export function isNonRetryableAuthError(error) {
  if (!error) return false;
  const text = [
    error?.code,
    error?.message,
    typeof error?.stderr === 'string' ? error.stderr : Buffer.isBuffer(error?.stderr) ? error.stderr.toString('utf8') : '',
    typeof error?.stdout === 'string' ? error.stdout : Buffer.isBuffer(error?.stdout) ? error.stdout.toString('utf8') : '',
  ]
    .filter(Boolean)
    .join('\n');
  return NON_RETRYABLE_AUTH_PATTERNS.some(pattern => pattern.test(text));
}

/** Build workspace dependency map (packageName -> direct workspace dependencies present in plan). */
export function buildDependencyGraph(plan) {
  const planNames = new Set(plan.map(item => item.name));
  const graph = new Map();
  for (const item of plan) {
    const deps = new Set();
    if (Array.isArray(item.dependencies)) {
      for (const dep of item.dependencies) if (typeof dep === 'string') deps.add(dep);
    } else if (item.dependencies && typeof item.dependencies === 'object') {
      for (const dep of Object.keys(item.dependencies)) deps.add(dep);
    }
    if (item.dependencyVersions && typeof item.dependencyVersions === 'object') {
      for (const dep of Object.keys(item.dependencyVersions)) deps.add(dep);
    }
    if (item.manifest && typeof item.manifest === 'object') {
      for (const field of DEPENDENCY_FIELDS) {
        const block = item.manifest[field];
        if (block && typeof block === 'object') {
          for (const dep of Object.keys(block)) deps.add(dep);
        }
      }
    }
    deps.delete(item.name);
    graph.set(item.name, [...deps].filter(dep => planNames.has(dep)).sort());
  }
  return graph;
}

export function parsePositiveIntEnv(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

export function parseNonNegativeIntEnv(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

export async function confirmPublication(item, { lookup = readPublishedPackage, wait = setTimeout, attempts = 120, intervalMs = 15000 } = {}) {
  // npm accepts a publish before asynchronous processing exposes its metadata.
  // Large packages can take 20+ minutes to index; poll up to 120 times (30 min)
  // while tolerating transient registry HTTP/network blips, never advancing without the exact receipt.
  const totalAttempts = Number.isFinite(attempts) && attempts >= 1 ? Math.floor(attempts) : 1;
  const delayMs = Number.isFinite(intervalMs) && intervalMs >= 0 ? Math.floor(intervalMs) : 15000;
  let errorCount = 0;
  let lastError = null;
  for (let attempt = 0; attempt < totalAttempts; attempt++) {
    try {
      const current = await lookup(item.name);
      if (matches(item, current)) return current;
    } catch (error) {
      /* Tolerate transient registry errors while waiting for async publish indexing. */
      errorCount++;
      lastError = error;
      if (errorCount === 1 || errorCount % 10 === 0) {
        console.warn(`Registry lookup error #${errorCount} while confirming ${item.name}@${item.version}: ${formatError(error)}`);
      }
    }
    if (attempt < totalAttempts - 1) await wait(delayMs);
  }
  if (lastError) {
    console.warn(`Giving up confirming ${item.name}@${item.version} after ${totalAttempts} attempt(s) (${errorCount} lookup error(s)); last error: ${formatError(lastError)}`);
  }
  return null;
}

/** Partition publishable items into topological waves so independent packages can confirm concurrently. */
export function partitionPublishWaves(items, graph) {
  const remaining = new Map(items.map(item => [item.name, item]));
  const waves = [];
  while (remaining.size > 0) {
    const wave = [];
    for (const item of items) {
      if (!remaining.has(item.name)) continue;
      const unmet = (graph.get(item.name) ?? []).filter(dep => remaining.has(dep));
      if (unmet.length === 0) wave.push(item);
    }
    if (wave.length === 0) {
      throw new Error(`Unable to partition publish waves due to dependency cycle among: ${[...remaining.keys()].join(', ')}`);
    }
    for (const item of wave) remaining.delete(item.name);
    waves.push(wave);
  }
  return waves;
}

/**
 * Dependency-aware per-package isolated publication:
 * - Uninitialized packages without staging opt-in are skipped (`awaiting-first-package-setup`) and block only their dependents.
 * - Uninitialized packages with staging opt-in are staged and block only their dependents.
 * - Clear auth/OIDC errors fail fast without wasting 30 minutes polling `confirmPublication`, blocking only dependents.
 * - Independent packages continue publishing even when an unrelated package is skipped, staged, or fails.
 * - When `parallelWaves` is enabled, independent packages in the same dependency wave confirm concurrently.
 */
export async function publishInOrder(plan, publish, confirm, stage = null, options = {}) {
  const stageNewPackages = options.stageNewPackages ?? Boolean(stage);
  const parallelWaves = Boolean(options.parallelWaves);
  const graph = buildDependencyGraph(plan);
  const published = [];
  const staged = [];
  const skipped = [];
  const failed = [];
  const blocked = new Map();
  const publishable = plan.filter(entry => entry.publish);

  const handleWave = async wave => {
    const pendingConfirm = [];
    for (const item of wave) {
      const blockedBy = (graph.get(item.name) ?? []).filter(dep => blocked.has(dep));
      if (blockedBy.length > 0) {
        skipped.push({
          name: item.name,
          version: item.version,
          reason: 'dependency-not-published',
          blockedBy,
        });
        blocked.set(item.name, 'dependency-not-published');
        continue;
      }

      if (!item.latest) {
        if (!stageNewPackages || !stage) {
          skipped.push({
            name: item.name,
            version: item.version,
            reason: 'awaiting-first-package-setup',
          });
          blocked.set(item.name, 'awaiting-first-package-setup');
          continue;
        }
        try {
          const receipt = await stage(item);
          staged.push({
            name: item.name,
            version: item.version,
            stageId: receipt?.stageId ?? null,
            receipt,
          });
          blocked.set(item.name, 'awaiting-promotion');
        } catch (error) {
          failed.push({
            name: item.name,
            version: item.version,
            error: formatError(error),
            authError: isNonRetryableAuthError(error),
          });
          blocked.set(item.name, 'stage-failed');
        }
        continue;
      }

      let failure = null;
      try {
        await publish(item);
      } catch (error) {
        failure = error;
      }

      const authError = failure ? isNonRetryableAuthError(failure) : false;
      if (authError) {
        failed.push({
          name: item.name,
          version: item.version,
          error: formatError(failure),
          authError: true,
        });
        blocked.set(item.name, 'publish-failed');
        continue;
      }

      pendingConfirm.push({ item, failure });
    }

    // A non-auth failed command can still have reached npm. Confirm before recording failure.
    // Isolate per-item confirm exceptions so one unexpected error never aborts sibling confirmations or manifest sync.
    const confirmations = await Promise.all(
      pendingConfirm.map(async entry => {
        try {
          return { ...entry, receipt: await confirm(entry.item), confirmError: null };
        } catch (confirmError) {
          return { ...entry, receipt: null, confirmError };
        }
      }),
    );
    for (const { item, failure, receipt, confirmError } of confirmations) {
      if (matches(item, receipt)) {
        published.push({
          name: item.name,
          version: item.version,
          fingerprint: item.fingerprint,
          receipt,
        });
      } else {
        const errorDetail = failure
          ? formatError(failure)
          : confirmError
            ? formatError(confirmError)
            : `Publication not confirmed for ${item.name}@${item.version}`;
        failed.push({
          name: item.name,
          version: item.version,
          error: errorDetail,
          authError: false,
        });
        blocked.set(item.name, 'publish-failed');
      }
    }
  };

  if (parallelWaves) {
    for (const wave of partitionPublishWaves(publishable, graph)) {
      await handleWave(wave);
    }
  } else {
    for (const item of publishable) {
      await handleWave([item]);
    }
  }

  let status = 'published';
  if (failed.length > 0 && published.length > 0) status = 'partial-failure';
  else if (failed.length > 0) status = 'failed';
  else if (staged.length > 0 && published.length === 0) status = 'awaiting-promotion';
  else if (staged.length > 0) status = 'published-and-staged';
  else if (published.length === 0 && skipped.length > 0) status = 'skipped';

  return { status, published, staged, skipped, failed };
}

/**
 * Revert `package.json` on disk for any planned package whose publication was not confirmed,
 * so `main` never receives dishonest version or `piRelease` metadata.
 */
export async function syncConfirmedManifests(root, plan, originalManifests, confirmedNames) {
  const confirmed = confirmedNames instanceof Set ? confirmedNames : new Set(confirmedNames);
  const kept = [];
  const reverted = [];
  for (const item of plan) {
    if (!item.publish) continue;
    if (confirmed.has(item.name)) {
      kept.push(item.name);
      continue;
    }
    const original = originalManifests.get(item.name);
    if (typeof original === 'string') {
      const path = join(root, item.dir, 'package.json');
      if (await readFile(path, 'utf8') !== original) {
        await writeFile(path, original);
      }
    }
    reverted.push(item.name);
  }
  return { kept, reverted };
}

/** Format a structured Markdown summary table for `GITHUB_STEP_SUMMARY`. */
export function formatReleaseSummary(result, plan = []) {
  const rows = [];
  for (const entry of result.published) {
    rows.push(`| \`${entry.name}\` | \`${entry.version}\` | ✅ published | Confirmed on npm |`);
  }
  for (const entry of result.staged) {
    rows.push(`| \`${entry.name}\` | \`${entry.version}\` | 📦 staged | Stage ID \`${entry.stageId ?? 'unknown'}\` — awaiting 2FA promotion |`);
  }
  for (const entry of result.skipped) {
    const detail = entry.blockedBy?.length
      ? `${entry.reason} (blocked by ${entry.blockedBy.map(d => `\`${d}\``).join(', ')})`
      : entry.reason;
    rows.push(`| \`${entry.name}\` | \`${entry.version}\` | ⏭️ skipped | ${detail} |`);
  }
  for (const entry of result.failed) {
    const kind = entry.authError ? '❌ failed (auth/OIDC)' : '❌ failed';
    const detail = String(entry.error ?? 'Unknown error').replace(/\|/g, '\\|').replace(/\r?\n+/g, ' ').slice(0, 240);
    rows.push(`| \`${entry.name}\` | \`${entry.version}\` | ${kind} | ${detail} |`);
  }
  const unchanged = plan.filter(item => !item.publish);
  for (const item of unchanged) {
    rows.push(`| \`${item.name}\` | \`${item.version}\` | ➖ unchanged | Already up to date on npm |`);
  }

  return [
    `### npm Release Summary (\`${result.status}\`)`,
    '',
    `- Published: **${result.published.length}** · Staged: **${result.staged.length}** · Skipped: **${result.skipped.length}** · Failed: **${result.failed.length}**`,
    '',
    '| Package | Version | Outcome | Details |',
    '| :--- | :--- | :--- | :--- |',
    ...(rows.length ? rows : ['| _none_ | - | - | No packages in plan |']),
    '',
  ].join('\n');
}

/** Existing packages retain Trusted Publishing; the temporary token only stages new names. */
export function publicationEnvironment(item, environment = process.env) {
  const result = { ...environment };
  if (item.latest) {
    // setup-node's npmrc interpolates NODE_AUTH_TOKEN. Empty preserves the prior
    // tokenless OIDC path; passing the bootstrap token makes npm prefer it instead.
    result.NODE_AUTH_TOKEN = '';
    delete result.NPM_TOKEN;
  } else {
    assert(result.NODE_AUTH_TOKEN, `First publication requires CI authentication for ${item.name}`);
  }
  return result;
}

/** Staging new package names is only valid during an explicit workflow_dispatch with stage_new_packages=true. */
export function isStagingEnabled(environment = process.env) {
  return environment.GITHUB_EVENT_NAME === 'workflow_dispatch' && environment.CI_STAGE_NEW_PACKAGES === 'true';
}

export function assertStagingOptIn(plan, environment = process.env) {
  if (environment.CI_STAGE_NEW_PACKAGES === 'true' && environment.GITHUB_EVENT_NAME !== 'workflow_dispatch') {
    throw new Error('New package staging requires an explicit workflow_dispatch with stage_new_packages=true; inspect prior staged receipts before retrying');
  }
  if (!plan.some(item => item.publish && !item.latest)) return;
  if (environment.CI_STAGE_NEW_PACKAGES === 'true') {
    assert(isStagingEnabled(environment),
      'New package staging requires an explicit workflow_dispatch with stage_new_packages=true; inspect prior staged receipts before retrying');
  }
}

function runNpmPublish(root, archivePath, env) {
  const proc = spawnSync('npm', ['publish', archivePath, '--access', 'public', '--tag', 'latest'], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 180000,
  });
  if (proc.stdout) process.stdout.write(proc.stdout);
  if (proc.stderr) process.stderr.write(proc.stderr);
  if (proc.error) throw proc.error;
  if (proc.status !== 0) {
    const err = new Error(`npm publish exited with status ${proc.status}: ${(proc.stderr || proc.stdout || '').trim()}`);
    err.status = proc.status;
    err.stdout = proc.stdout;
    err.stderr = proc.stderr;
    throw err;
  }
}

export async function runRelease(mode, root = process.cwd()) {
  assert(['--plan', '--prepare', '--publish'].includes(mode), 'Use --plan, --prepare or --publish');
  if (mode === '--publish') {
    assert(process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REF === 'refs/heads/main' && process.env.GITHUB_REPOSITORY,
      'Automated publishing is restricted to GitHub Actions on main');
  }
  const packages = await readWorkspace(root);
  const stageNewPackages = mode === '--publish' && isStagingEnabled(process.env);
  const lookup = pkg => readPublishedPackage(pkg.manifest.name, fetch,
    stageNewPackages
      ? { onPlaceholder: name => restageAfterRejection(name, { version: pkg.manifest.version }) }
      : { onPlaceholder: () => null });
  const published = Object.fromEntries(await Promise.all(packages.map(async pkg => [pkg.manifest.name, await lookup(pkg)])));
  const plan = planReleases(packages, published);
  console.table(plan.map(item => ({
    package: item.name,
    version: item.version,
    action: !item.publish ? 'unchanged' : !item.latest ? (stageNewPackages ? 'stage' : 'skip-uninitialized') : 'publish',
  })));
  if (mode === '--plan') return plan;
  if (mode === '--publish') assertStagingOptIn(plan);
  if (mode === '--publish' && !plan.some(item => item.publish)) {
    const emptyResult = { status: 'published', published: [], staged: [], skipped: [], failed: [] };
    await mkdir(join(root, 'artifacts', 'release'), { recursive: true });
    await writeFile(join(root, 'artifacts', 'release', 'publication-result.json'), `${JSON.stringify(emptyResult, null, 2)}\n`);
    if (process.env.GITHUB_OUTPUT) {
      await appendFile(process.env.GITHUB_OUTPUT, 'published=false\nhas_failures=false\nstatus=published\n');
    }
    const summary = formatReleaseSummary(emptyResult, plan);
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    }
    return emptyResult;
  }
  const source = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const originalManifests = new Map();
  for (const item of plan) {
    const path = join(root, item.dir, 'package.json');
    const existingText = await readFile(path, 'utf8');
    originalManifests.set(item.name, existingText);
    const manifest = { ...item.manifest, version: item.version,
      piRelease: item.publish ? { fingerprint: item.fingerprint, source } : item.latest.piRelease };
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    if (existingText !== text) await writeFile(path, text);
  }
  // workspace:* remains a local link in source. pnpm pack pins it to the chosen
  // protocol version in the archives installed and published below.
  const destination = join(root, 'artifacts', 'release', `${Date.now()}`);
  await mkdir(destination, { recursive: true });
  const tarballs = await packWorkspace(root, destination);
  await verifyInstallation(root, tarballs);
  if (mode === '--prepare') {
    console.log(`Prepared release archives in ${destination}; nothing published`);
    return plan;
  }
  const archives = new Map(tarballs.map(item => [item.name, item.path]));
  const confirmAttempts = parsePositiveIntEnv(process.env.PI_PUBLISH_CONFIRM_ATTEMPTS, 120);
  const confirmIntervalMs = parseNonNegativeIntEnv(process.env.PI_PUBLISH_CONFIRM_INTERVAL_MS, 15000);
  const result = await publishInOrder(plan, item => {
    assert(item.latest, 'New package names must use staged publication');
    const env = publicationEnvironment(item);
    console.log(`Publishing ${item.name}@${item.version}: Trusted Publishing (OIDC)`);
    runNpmPublish(root, archives.get(item.name), env);
  }, item => confirmPublication(item, { attempts: confirmAttempts, intervalMs: confirmIntervalMs }), stageNewPackages ? item => {
    console.log(`Staging ${item.name}@${item.version}; human 2FA promotion is required before installation or dependent publishing`);
    return stageArchive(item, archives.get(item.name), { source, destination,
      runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT,
      environment: publicationEnvironment(item) });
  } : null, { stageNewPackages, parallelWaves: true });

  const confirmedNames = new Set(result.published.map(entry => entry.name));
  const syncReport = await syncConfirmedManifests(root, plan, originalManifests, confirmedNames);
  if (syncReport.reverted.length > 0) {
    console.log(`Reverted unconfirmed package manifests before git sync: ${syncReport.reverted.join(', ')}`);
  }

  await writeFile(join(root, 'artifacts', 'release', 'publication-result.json'), `${JSON.stringify(result, null, 2)}\n`);
  const hasPublished = result.published.length > 0;
  const hasFailures = result.failed.length > 0;
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `published=${hasPublished}\nhas_failures=${hasFailures}\nstatus=${result.status}\n`);
  }
  const summary = formatReleaseSummary(result, plan);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
  if (hasFailures) {
    for (const entry of result.failed) {
      console.log(`::error::Failed to publish ${entry.name}@${entry.version}: ${entry.error}`);
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await runRelease(process.argv[2]);
  if (result && typeof result === 'object' && Array.isArray(result.failed) && result.failed.length > 0) {
    process.exitCode = 1;
  }
}
