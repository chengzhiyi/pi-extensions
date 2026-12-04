import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { validatePackedPackage } from './pack.mjs';
import { planReleases, readPublishedPackage } from './release.mjs';
import { restageAfterRejection, stageArchive } from './staging.mjs';
import { readWorkspace } from './workspace.mjs';

// Recover the exact Video archive from a verified main release whose prior package blocked publication.
const name = '@chengzhiyi/pi-video';
const [file, source, mode] = process.argv.slice(2);
assert(file && /^[a-f0-9]{40}$/.test(source) && (!mode || mode === '--check'), 'Expected archive path, source commit and optional --check');
const archive = resolve(file);
const pkg = (await readWorkspace(process.cwd())).find(p => p.manifest.name === name);
assert(pkg, `Missing release package ${name}`);
const [item] = planReleases([pkg], {}); // Video has no workspace dependencies.
assert.deepEqual(item.dependencyVersions, {});
const manifest = validatePackedPackage(archive, item, new Map());
assert.equal(manifest.private, undefined);
assert.equal(manifest.publishConfig?.access, 'public');
assert.deepEqual(manifest.piRelease, { fingerprint: item.fingerprint, source }, 'Archive does not match the verified release source and current main Video content');
console.log(`Verified ${name}@${item.version} from ${source}`);
if (mode !== '--check') {
  assert(process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REF === 'refs/heads/main' && process.env.GITHUB_EVENT_NAME === 'workflow_dispatch', 'Staging must run in a manual main workflow');
  assert(process.env.NODE_AUTH_TOKEN, 'npm staging requires the configured NPM_TOKEN');
  const latest = await readPublishedPackage(name, fetch, { onPlaceholder: packageName => restageAfterRejection(packageName, { version: item.version }) });
  assert.equal(latest, null, `${name} is already initialized; use normal CI releases`);
  const destination = dirname(archive);
  await mkdir(destination, { recursive: true });
  const receipt = await stageArchive(item, archive, { source, destination, runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT });
  console.log(`Staged ${receipt.name}@${receipt.version}: ${receipt.stageId}. Approve in npm Staged Packages with 2FA.`);
}
