import assert from 'node:assert/strict';
import test from 'node:test';
import { publishingReadiness } from './publish-readiness.mjs';

test('all-new npm packages require bootstrap credentials and explicit staging opt-in', async () => {
  const packages = ['@chengzhiyi/pi-docs', '@chengzhiyi/pi-canvas'];
  const missing = async () => null;
  assert.deepEqual(await publishingReadiness(packages, { lookup: missing }), {
    ready: false,
    publishable: [],
    missing: packages,
    staging: false,
  });
  assert.equal((await publishingReadiness(packages, { lookup: missing, hasToken: true })).ready, false);
  assert.equal((await publishingReadiness(packages, { lookup: missing, stageNewPackages: true })).ready, false);
  assert.deepEqual(
    await publishingReadiness(packages, { lookup: missing, hasToken: true, stageNewPackages: true }),
    { ready: true, publishable: [], missing: packages, staging: true },
  );
  assert.deepEqual(
    await publishingReadiness(packages, { lookup: async () => ({ version: '0.1.0' }) }),
    { ready: true, publishable: packages, missing: [], staging: false },
  );
});

test('new uninitialized packages do not block already-published packages, while registry outages still fail closed', async () => {
  const result = await publishingReadiness(
    ['@chengzhiyi/pi-web-protocol', '@chengzhiyi/pi-video', '@chengzhiyi/pi-docs', '@chengzhiyi/pi-canvas'],
    {
      lookup: async name =>
        name === '@chengzhiyi/pi-web-protocol' || name === '@chengzhiyi/pi-video' ? { version: '0.1.0' } : null,
    },
  );
  assert.deepEqual(result, {
    ready: true,
    publishable: ['@chengzhiyi/pi-web-protocol', '@chengzhiyi/pi-video'],
    missing: ['@chengzhiyi/pi-docs', '@chengzhiyi/pi-canvas'],
    staging: false,
  });
  await assert.rejects(
    publishingReadiness(['@chengzhiyi/pi-web-protocol'], {
      lookup: async () => {
        throw new Error('HTTP 503');
      },
    }),
    /503/,
  );
});
