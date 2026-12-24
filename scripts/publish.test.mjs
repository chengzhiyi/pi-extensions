import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertStagingOptIn,
  buildDependencyGraph,
  confirmPublication,
  formatReleaseSummary,
  isNonRetryableAuthError,
  parseNonNegativeIntEnv,
  parsePositiveIntEnv,
  partitionPublishWaves,
  publicationEnvironment,
  publishInOrder,
  runRelease,
  syncConfirmedManifests,
} from './publish.mjs';

const protocolItem = {
  name: '@chengzhiyi/pi-web-protocol',
  dir: 'packages/protocol',
  version: '0.3.1',
  fingerprint: 'fp-protocol',
  publish: true,
  latest: { version: '0.3.0' },
  dependencyVersions: {},
};
const sheetsItem = {
  name: '@chengzhiyi/pi-sheets',
  dir: 'packages/sheets',
  version: '0.1.2',
  fingerprint: 'fp-sheets',
  publish: true,
  latest: { version: '0.1.1' },
  dependencyVersions: { '@chengzhiyi/pi-web-protocol': '0.3.1' },
};
const videoItem = {
  name: '@chengzhiyi/pi-video',
  dir: 'packages/video',
  version: '0.1.2',
  fingerprint: 'fp-video',
  publish: true,
  latest: { version: '0.1.1' },
  dependencyVersions: {},
};
const docsNewItem = {
  name: '@chengzhiyi/pi-docs',
  dir: 'packages/docs',
  version: '0.1.0',
  fingerprint: 'fp-docs',
  publish: true,
  latest: null,
  dependencyVersions: { '@chengzhiyi/pi-web-protocol': '0.3.1' },
};
const docsDependentItem = {
  name: '@chengzhiyi/pi-docs-ext',
  dir: 'packages/docs-ext',
  version: '0.1.0',
  fingerprint: 'fp-docs-ext',
  publish: true,
  latest: { version: '0.0.9' },
  dependencies: ['@chengzhiyi/pi-docs'],
};

const receipt = item => ({ version: item.version, piRelease: { fingerprint: item.fingerprint } });

test('publication confirmation waits for asynchronous registry processing', async () => {
  let elapsed = 0;
  const result = await confirmPublication(protocolItem, {
    lookup: async () => (elapsed < 240000 ? null : receipt(protocolItem)),
    wait: async ms => { elapsed += ms; },
  });
  assert.deepEqual(result, receipt(protocolItem));
  assert.equal(elapsed, 240000);
});

test('publication confirmation is bounded and rejects a different receipt', async () => {
  let elapsed = 0;
  const result = await confirmPublication(protocolItem, {
    lookup: async () => ({ version: protocolItem.version, piRelease: { fingerprint: 'other' } }),
    wait: async ms => { elapsed += ms; },
    attempts: 3,
  });
  assert.equal(result, null);
  assert.equal(elapsed, 30000);
});

test('isNonRetryableAuthError classifies OIDC and npm auth failures accurately', () => {
  assert.equal(isNonRetryableAuthError(new Error('npm error code ENEEDAUTH\nYou need to authorize this machine')), true);
  assert.equal(isNonRetryableAuthError(Object.assign(new Error('publish failed'), { stderr: 'npm error code E403 Forbidden' })), true);
  assert.equal(isNonRetryableAuthError(new Error('E401 Unauthorized')), true);
  assert.equal(isNonRetryableAuthError(new Error('E404 Not Found - PUT https://registry.npmjs.org/@chengzhiyi/pi-sheets')), true);
  assert.equal(isNonRetryableAuthError(new Error('ECONNRESET socket hang up')), false);
  assert.equal(isNonRetryableAuthError(new Error('lost response')), false);
});

test('new uninitialized packages are skipped without blocking existing packages, skipping only their dependents', async () => {
  const publishedCalls = [];
  const result = await publishInOrder(
    [protocolItem, docsNewItem, docsDependentItem, videoItem],
    item => { publishedCalls.push(item.name); },
    item => receipt(item),
    null,
    { stageNewPackages: false },
  );
  assert.deepEqual(publishedCalls, [protocolItem.name, videoItem.name]);
  assert.equal(result.status, 'published');
  assert.deepEqual(result.published.map(p => p.name), [protocolItem.name, videoItem.name]);
  assert.deepEqual(result.skipped, [
    { name: docsNewItem.name, version: docsNewItem.version, reason: 'awaiting-first-package-setup' },
    {
      name: docsDependentItem.name,
      version: docsDependentItem.version,
      reason: 'dependency-not-published',
      blockedBy: [docsNewItem.name],
    },
  ]);
  assert.deepEqual(result.failed, []);
});

test('OIDC ENEEDAUTH failure on pi-sheets fails fast without polling confirm and does NOT block pi-video', async () => {
  const publishCalls = [];
  const confirmCalls = [];
  const result = await publishInOrder(
    [
      { ...protocolItem, publish: false },
      sheetsItem,
      videoItem,
    ],
    item => {
      publishCalls.push(item.name);
      if (item.name === sheetsItem.name) {
        const err = new Error('npm publish exited with status 1');
        err.stderr = 'npm error code ENEEDAUTH\nnpm error This command requires you to be logged in. You need to authorize this machine';
        throw err;
      }
    },
    item => {
      confirmCalls.push(item.name);
      return receipt(item);
    },
  );

  assert.deepEqual(publishCalls, [sheetsItem.name, videoItem.name]);
  assert.deepEqual(confirmCalls, [videoItem.name]); // Never wasted 15 min polling confirmPublication for ENEEDAUTH
  assert.equal(result.status, 'partial-failure');
  assert.deepEqual(result.published.map(p => p.name), [videoItem.name]);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].name, sheetsItem.name);
  assert.equal(result.failed[0].authError, true);
  assert.match(result.failed[0].error, /ENEEDAUTH/);
});

test('failure on pi-web-protocol skips its dependents while independent packages still publish', async () => {
  const publishCalls = [];
  const result = await publishInOrder(
    [protocolItem, sheetsItem, docsNewItem, videoItem],
    item => {
      publishCalls.push(item.name);
      if (item.name === protocolItem.name) {
        throw new Error('E403 OIDC failed for @chengzhiyi/pi-web-protocol');
      }
    },
    item => receipt(item),
    () => assert.fail('dependent new package must not stage when protocol failed'),
    { stageNewPackages: true },
  );

  assert.deepEqual(publishCalls, [protocolItem.name, videoItem.name]);
  assert.equal(result.status, 'partial-failure');
  assert.deepEqual(result.published.map(p => p.name), [videoItem.name]);
  assert.deepEqual(result.failed.map(f => f.name), [protocolItem.name]);
  assert.deepEqual(result.skipped.map(s => [s.name, s.reason, s.blockedBy]), [
    [sheetsItem.name, 'dependency-not-published', [protocolItem.name]],
    [docsNewItem.name, 'dependency-not-published', [protocolItem.name]],
  ]);
});

test('an ambiguous non-auth npm failure with a confirmed receipt continues without another publish', async () => {
  const published = [];
  const result = await publishInOrder(
    [protocolItem, sheetsItem],
    item => {
      published.push(item.name);
      if (item.name === protocolItem.name) throw new Error('lost response');
    },
    receipt,
  );
  assert.deepEqual(published, [protocolItem.name, sheetsItem.name]);
  assert.equal(result.status, 'published');
  assert.deepEqual(result.published.map(p => p.name), [protocolItem.name, sheetsItem.name]);
});

test('a matching version without matching content is recorded as failed and blocks dependents', async () => {
  const result = await publishInOrder(
    [protocolItem, sheetsItem],
    () => {},
    item => ({ version: item.version, piRelease: { fingerprint: 'other-content' } }),
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].name, protocolItem.name);
  assert.match(result.failed[0].error, /not confirmed/);
  assert.deepEqual(result.skipped.map(s => s.name), [sheetsItem.name]);
});

test('unchanged packages are never published', async () => {
  const result = await publishInOrder(
    [protocolItem, videoItem].map(item => ({ ...item, publish: false })),
    () => assert.fail('unexpected publish'),
    () => assert.fail('unexpected confirmation'),
  );
  assert.deepEqual(result, { status: 'published', published: [], staged: [], skipped: [], failed: [] });
});

test('staging a new package skips only its dependents and still publishes unrelated packages', async () => {
  const events = [];
  const result = await publishInOrder(
    [protocolItem, docsNewItem, docsDependentItem, videoItem],
    item => events.push(`publish:${item.name}`),
    item => {
      events.push(`confirm:${item.name}`);
      return receipt(item);
    },
    item => {
      events.push(`stage:${item.name}`);
      return { stageId: 'fixture-stage', status: 'awaiting-promotion' };
    },
    { stageNewPackages: true },
  );
  assert.deepEqual(events, [
    `publish:${protocolItem.name}`,
    `confirm:${protocolItem.name}`,
    `stage:${docsNewItem.name}`,
    `publish:${videoItem.name}`,
    `confirm:${videoItem.name}`,
  ]);
  assert.equal(result.status, 'published-and-staged');
  assert.deepEqual(result.published.map(p => p.name), [protocolItem.name, videoItem.name]);
  assert.deepEqual(result.staged.map(s => [s.name, s.stageId]), [[docsNewItem.name, 'fixture-stage']]);
  assert.deepEqual(result.skipped.map(s => [s.name, s.reason]), [[docsDependentItem.name, 'dependency-not-published']]);
});

test('staging failure does not fall back to direct publish and blocks only its dependents', async () => {
  let stages = 0;
  const published = [];
  const result = await publishInOrder(
    [docsNewItem, docsDependentItem, videoItem],
    item => {
      assert.notEqual(item.name, docsNewItem.name, 'must not direct-publish uninitialized package');
      published.push(item.name);
    },
    receipt,
    () => {
      stages++;
      throw new Error('stage denied');
    },
    { stageNewPackages: true },
  );
  assert.equal(stages, 1);
  assert.deepEqual(published, [videoItem.name]);
  assert.equal(result.status, 'partial-failure');
  assert.equal(result.failed[0].name, docsNewItem.name);
  assert.deepEqual(result.skipped.map(s => s.name), [docsDependentItem.name]);
});

test('syncConfirmedManifests keeps confirmed packages updated and reverts failed/skipped/staged manifests', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-publish-sync-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const items = [videoItem, sheetsItem, docsNewItem];
  const originalManifests = new Map();
  for (const item of items) {
    const dir = join(root, item.dir);
    await mkdir(dir, { recursive: true });
    const orig = JSON.stringify({ name: item.name, version: item.latest?.version ?? item.version }, null, 2) + '\n';
    originalManifests.set(item.name, orig);
    const planned = JSON.stringify({ name: item.name, version: item.version, piRelease: { fingerprint: item.fingerprint, source: 'abc' } }, null, 2) + '\n';
    await writeFile(join(dir, 'package.json'), planned);
  }

  const sync = await syncConfirmedManifests(root, items, originalManifests, new Set([videoItem.name]));
  assert.deepEqual(sync.kept, [videoItem.name]);
  assert.deepEqual(sync.reverted, [sheetsItem.name, docsNewItem.name]);

  const videoDisk = JSON.parse(await readFile(join(root, videoItem.dir, 'package.json'), 'utf8'));
  const sheetsDisk = JSON.parse(await readFile(join(root, sheetsItem.dir, 'package.json'), 'utf8'));
  const docsDisk = JSON.parse(await readFile(join(root, docsNewItem.dir, 'package.json'), 'utf8'));
  assert.equal(videoDisk.version, videoItem.version);
  assert.equal(videoDisk.piRelease.fingerprint, videoItem.fingerprint);
  assert.equal(sheetsDisk.version, '0.1.1');
  assert.equal(sheetsDisk.piRelease, undefined);
  assert.equal(docsDisk.version, '0.1.0');
  assert.equal(docsDisk.piRelease, undefined);
});

test('formatReleaseSummary produces a readable Markdown table with all outcomes', () => {
  const summary = formatReleaseSummary(
    {
      status: 'partial-failure',
      published: [{ name: videoItem.name, version: videoItem.version }],
      staged: [{ name: docsNewItem.name, version: docsNewItem.version, stageId: 'stg-1' }],
      skipped: [{ name: docsDependentItem.name, version: docsDependentItem.version, reason: 'dependency-not-published', blockedBy: [docsNewItem.name] }],
      failed: [{ name: sheetsItem.name, version: sheetsItem.version, error: 'ENEEDAUTH', authError: true }],
    },
    [{ ...protocolItem, publish: false }],
  );
  assert.match(summary, /partial-failure/);
  assert.match(summary, /@chengzhiyi\/pi-video/);
  assert.match(summary, /@chengzhiyi\/pi-sheets/);
  assert.match(summary, /failed \(auth\/OIDC\)/);
  assert.match(summary, /stg-1/);
  assert.match(summary, /unchanged/);
});

test('staging opt-in refuses CI_STAGE_NEW_PACKAGES on automatic push while allowing normal push to skip new packages', () => {
  assert.doesNotThrow(() => assertStagingOptIn([docsNewItem], {}));
  assert.doesNotThrow(() => assertStagingOptIn([docsNewItem], { GITHUB_EVENT_NAME: 'push' }));
  assert.throws(() => assertStagingOptIn([docsNewItem], { GITHUB_EVENT_NAME: 'push', CI_STAGE_NEW_PACKAGES: 'true' }), /explicit workflow_dispatch/);
  assert.doesNotThrow(() => assertStagingOptIn([docsNewItem], { GITHUB_EVENT_NAME: 'workflow_dispatch', CI_STAGE_NEW_PACKAGES: 'true' }));
});

test('existing packages use tokenless OIDC without leaking or mutating bootstrap credentials', () => {
  const environment = { NODE_AUTH_TOKEN: 'fixture-bootstrap', NPM_TOKEN: 'fixture-bootstrap', ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.invalid/oidc', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture-oidc', PATH: '/fixture/bin' };
  const result = publicationEnvironment({ name: 'protocol', latest: { version: '0.1.0' } }, environment);
  assert.equal(result.NODE_AUTH_TOKEN, '');
  assert.equal('NPM_TOKEN' in result, false);
  assert.equal(result.ACTIONS_ID_TOKEN_REQUEST_URL, environment.ACTIONS_ID_TOKEN_REQUEST_URL);
  assert.equal(result.ACTIONS_ID_TOKEN_REQUEST_TOKEN, environment.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
  assert.equal(result.PATH, environment.PATH);
  assert.equal(environment.NODE_AUTH_TOKEN, 'fixture-bootstrap');
  assert.equal(environment.NPM_TOKEN, 'fixture-bootstrap');
});

test('new package keeps the CI bootstrap token and cannot silently assume OIDC initialization', () => {
  const environment = { NODE_AUTH_TOKEN: 'fixture-bootstrap', PATH: '/fixture/bin' };
  const result = publicationEnvironment({ name: 'new-plugin', latest: null }, environment);
  assert.deepEqual(result, environment);
  assert.notEqual(result, environment);
  assert.throws(() => publicationEnvironment({ name: 'new-plugin', latest: null }, {}), /First publication requires CI authentication for new-plugin/);
  assert.throws(() => publicationEnvironment({ name: 'new-plugin', latest: null }, { NODE_AUTH_TOKEN: '' }), /First publication requires/);
});

test('publishing outside the main GitHub Actions job fails before reading or changing files', async t => {
  const previous = process.env.GITHUB_REF;
  process.env.GITHUB_REF = 'refs/heads/not-main';
  t.after(() => { if (previous === undefined) delete process.env.GITHUB_REF; else process.env.GITHUB_REF = previous; });
  await assert.rejects(runRelease('--publish', '/does-not-exist'), /restricted/);
});

test('confirmPublication tolerates transient registry errors and covers 25+ minute async indexing', async () => {
  let calls = 0;
  let elapsed = 0;
  const result = await confirmPublication(protocolItem, {
    lookup: async () => {
      calls++;
      if (calls === 1 || calls === 2) throw new Error('Registry lookup failed: HTTP 503');
      if (elapsed < 26 * 60 * 1000) return null;
      return receipt(protocolItem);
    },
    wait: async ms => { elapsed += ms; },
  });
  assert.deepEqual(result, receipt(protocolItem));
  assert.equal(elapsed, 26 * 60 * 1000);
});

test('partitionPublishWaves groups independent packages by topological level and rejects cycles', () => {
  const plan = [protocolItem, sheetsItem, videoItem, docsNewItem, docsDependentItem];
  const graph = buildDependencyGraph(plan);
  const waves = partitionPublishWaves(plan, graph);
  assert.deepEqual(
    waves.map(wave => wave.map(item => item.name)),
    [
      [protocolItem.name, videoItem.name],
      [sheetsItem.name, docsNewItem.name],
      [docsDependentItem.name],
    ],
  );
  const cyclicA = { ...protocolItem, name: '@test/a', dependencies: ['@test/b'] };
  const cyclicB = { ...videoItem, name: '@test/b', dependencies: ['@test/a'] };
  assert.throws(() => partitionPublishWaves([cyclicA, cyclicB], buildDependencyGraph([cyclicA, cyclicB])), /cycle/i);
});

test('publishInOrder with parallelWaves confirms independent packages concurrently and still gates dependents', async () => {
  const events = [];
  let inFlightConfirms = 0;
  let maxConcurrentConfirms = 0;
  const pluginA = { ...sheetsItem, name: '@chengzhiyi/pi-3d', dependencyVersions: { '@chengzhiyi/pi-web-protocol': '0.3.1' } };
  const pluginB = { ...sheetsItem, name: '@chengzhiyi/pi-sheets', dependencyVersions: { '@chengzhiyi/pi-web-protocol': '0.3.1' } };

  const result = await publishInOrder(
    [protocolItem, pluginA, pluginB, videoItem],
    item => { events.push(`publish:${item.name}`); },
    async item => {
      events.push(`confirm-start:${item.name}`);
      inFlightConfirms++;
      maxConcurrentConfirms = Math.max(maxConcurrentConfirms, inFlightConfirms);
      await new Promise(resolve => globalThis.setTimeout(resolve, 15));
      inFlightConfirms--;
      events.push(`confirm-end:${item.name}`);
      return receipt(item);
    },
    null,
    { parallelWaves: true },
  );

  assert.equal(result.status, 'published');
  assert.deepEqual(result.published.map(p => p.name), [protocolItem.name, videoItem.name, pluginA.name, pluginB.name]);
  assert.equal(maxConcurrentConfirms, 2, 'independent packages in the same wave must confirm concurrently');
  const protocolConfirmedIdx = events.indexOf(`confirm-end:${protocolItem.name}`);
  assert.ok(protocolConfirmedIdx < events.indexOf(`publish:${pluginA.name}`), 'wave 1 dependent must wait for wave 0 confirmation');
  assert.ok(protocolConfirmedIdx < events.indexOf(`publish:${pluginB.name}`), 'wave 1 dependent must wait for wave 0 confirmation');
});

test('publishInOrder with parallelWaves isolates Wave 0 failures so independent siblings still publish while dependents skip', async () => {
  const result = await publishInOrder(
    [protocolItem, videoItem, sheetsItem, docsNewItem],
    item => {
      if (item.name === protocolItem.name) throw new Error('E403 OIDC failed');
    },
    item => receipt(item),
    null,
    { parallelWaves: true, stageNewPackages: false },
  );
  assert.equal(result.status, 'partial-failure');
  assert.deepEqual(result.published.map(p => p.name), [videoItem.name]);
  assert.deepEqual(result.failed.map(f => f.name), [protocolItem.name]);
  assert.deepEqual(result.skipped.map(s => [s.name, s.reason, s.blockedBy]), [
    [sheetsItem.name, 'dependency-not-published', [protocolItem.name]],
    [docsNewItem.name, 'dependency-not-published', [protocolItem.name]],
  ]);
});

test('publishInOrder with parallelWaves isolates unexpected confirm() rejections so siblings still publish', async () => {
  const result = await publishInOrder(
    [protocolItem, videoItem, sheetsItem],
    () => {},
    async item => {
      if (item.name === protocolItem.name) throw new Error('unexpected confirm socket crash');
      return receipt(item);
    },
    null,
    { parallelWaves: true },
  );
  assert.equal(result.status, 'partial-failure');
  assert.deepEqual(result.published.map(p => p.name), [videoItem.name]);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].name, protocolItem.name);
  assert.match(result.failed[0].error, /unexpected confirm socket crash/);
  assert.deepEqual(result.skipped.map(s => [s.name, s.reason, s.blockedBy]), [
    [sheetsItem.name, 'dependency-not-published', [protocolItem.name]],
  ]);
});

test('confirmPublication and env parsers reject non-positive/non-finite bounds safely', async () => {
  assert.equal(parsePositiveIntEnv(undefined, 120), 120);
  assert.equal(parsePositiveIntEnv('', 120), 120);
  assert.equal(parsePositiveIntEnv('-5', 120), 120);
  assert.equal(parsePositiveIntEnv('0', 120), 120);
  assert.equal(parsePositiveIntEnv('Infinity', 120), 120);
  assert.equal(parsePositiveIntEnv('45.9', 120), 45);
  assert.equal(parseNonNegativeIntEnv(undefined, 15000), 15000);
  assert.equal(parseNonNegativeIntEnv('-1', 15000), 15000);
  assert.equal(parseNonNegativeIntEnv('0', 15000), 0);
  assert.equal(parseNonNegativeIntEnv('2500', 15000), 2500);

  let calls = 0;
  const confirmed = await confirmPublication(protocolItem, {
    attempts: -1,
    intervalMs: -10,
    lookup: async () => {
      calls++;
      return receipt(protocolItem);
    },
    wait: async () => {},
  });
  assert.equal(calls, 1, 'non-positive attempts must still perform at least one confirmation lookup');
  assert.deepEqual(confirmed, receipt(protocolItem));
});
