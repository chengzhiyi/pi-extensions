// pi-video runtime against a fake host broker: tool routing, what reaches the model, install waits, frame actions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime, TOOLS, RULES } from '../src/server/runtime.js';

const scope = { cwd: '/ws', sessionId: 's1', workspaceId: 'w' };
const sheet = 'iVBORw0KGgo=';
function broker(handlers) {
  const calls = [];
  return { calls, call: async (method, input) => { calls.push([method, input]); const h = handlers[method]; if (!h) throw Object.assign(new Error(`unexpected ${method}`), { code: 'test' }); return h(input, calls); } };
}
const tool = (rt, action, input = {}) => rt.invoke({ requestId: 'r', generation: 1, scope, kind: 'tool', action, input });
const frame = (rt, action, input = {}) => rt.invoke({ requestId: 'r', generation: 1, scope, kind: 'action', action, input });
const textOf = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const ensured = { origin: 'http://127.0.0.1:23456', url: 'http://127.0.0.1:23456/open?key=abc&to=%2Fprojects%2Fp1', folder: 'videos/a',
  output: 'project  /ws/videos/a\nStudio   http://127.0.0.1:23456/open?key=[redacted]&to=%2Fprojects%2Fp1\n         open this address in your built-in browser now, or give it to the person' };

test('tools: reviewed shape (names, actions, readonly), flat schemas', () => {
  assert.deepEqual(TOOLS.map((t) => [t.name, t.action, t.readonly]), [['video_open', 'open', false], ['video_look', 'look', true], ['video_render', 'render', false], ['video_job', 'job', true], ['video_manual', 'manual', true]]);
  for (const t of TOOLS) { assert.equal(t.parameters.type, 'object'); assert.equal(t.parameters.additionalProperties, false); assert.doesNotMatch(JSON.stringify(t.parameters), /\$ref/); }
  assert.match(TOOLS[0].description, /overrides/); assert.match(RULES, /\.vtt/); assert.match(RULES, /locked/);
});

test('open → look: no address or key reaches the model; look defaults to the opened film and returns the sheet', async () => {
  const b = broker({
    'services.ensure': () => ensured,
    'jobs.start': (i) => ({ jobId: 'j1', command: i.command, state: 'done', exitCode: 0, folder: i.folder, output: '✎ title  changed in Studio: #t text\n✓ 12 frames drawn twice', progress: null, elapsedMs: 900, images: [{ path: 'videos/a/.film/cache/look/0-2s.png', mimeType: 'image/png', data: sheet }] }),
  });
  const rt = createRuntime({ broker: b });
  const opened = await tool(rt, 'open', { folder: 'videos/a' });
  assert.match(textOf(opened), /Opened videos\/a in Studio/);
  assert.doesNotMatch(textOf(opened), /127\.0\.0\.1|key=|open this address/);
  const look = await tool(rt, 'look', { at: '1-2' });
  assert.deepEqual(b.calls.at(-1), ['jobs.start', { command: 'look', folder: 'videos/a', args: { at: '1-2' }, waitMs: 25000 }]);
  assert.match(textOf(look), /✎ title/);
  assert.deepEqual(look.content.find((c) => c.type === 'image'), { type: 'image', data: sheet, mimeType: 'image/png' });
  await assert.rejects(tool(createRuntime({ broker: b }), 'look', {}), /Give the film folder/);
});

test('look keeps polling a long job inside its budget; a job still running comes back with its id', async () => {
  let polls = 0;
  const b = broker({ 'jobs.start': () => ({ jobId: 'j2', state: 'running', output: '', progress: null }), 'jobs.status': () => { polls++; return polls < 2 ? { jobId: 'j2', state: 'running', output: '' } : { jobId: 'j2', state: 'failed', exitCode: 1, folder: 'f', output: 'film.html:3 unknown attribute' }; } });
  const r = await tool(createRuntime({ broker: b }), 'look', { folder: 'f' });
  assert.match(textOf(r), /openfilm look failed \(exit 1\)[\s\S]*unknown attribute/);
});

test('first use: a tool waits briefly through the install, then says how far it got', async () => {
  const notReady = () => { throw Object.assign(new Error('installing'), { code: 'toolchain_not_ready' }); };
  const b = broker({ 'services.ensure': notReady, 'toolchain.status': () => ({ state: 'installing', progress: { package: 'openfilm@0.3.2', receivedBytes: 20 * 1048576, totalBytes: 38 * 1048576 } }) });
  const rt = createRuntime({ broker: b }, { installWaitMs: 30, pollMs: 10 });
  await assert.rejects(tool(rt, 'open', { folder: 'v' }), (e) => e.code === 'toolchain_not_ready' && /20 MB of 38 MB/.test(e.message) && /Video panel/.test(e.message));
  // It became ready while waiting: the call goes through.
  let n = 0;
  const b2 = broker({ 'services.ensure': () => (n++ < 2 ? notReady() : ensured) });
  assert.match(textOf(await tool(createRuntime({ broker: b2 }, { installWaitMs: 1000, pollMs: 5 }), 'open', { folder: 'videos/a' })), /Opened/);
});

test('render and job: background job views without the key; manual passes a skill', async () => {
  const b = broker({
    'jobs.start': (i) => ({ jobId: 'r1', command: i.command, state: 'running', folder: 'videos/a', output: '', progress: '30/330 frames · about 40 s left', elapsedMs: 2000 }),
    'jobs.status': () => ({ jobId: 'r1', command: 'render', state: 'done', folder: 'videos/a', output: 'Studio   http://127.0.0.1:1/open?key=[redacted]\n→ videos/a/a.mp4', progress: null, elapsedMs: 9000, files: ['videos/a/a.mp4'] }),
  });
  const rt = createRuntime({ broker: b });
  const started = await tool(rt, 'render', { folder: 'videos/a', fps: 30 });
  assert.equal(started.state, 'running'); assert.equal(started.output, undefined); assert.match(started.progress, /frames/);
  const done = await tool(rt, 'job', { jobId: 'r1', waitMs: 25000 });
  assert.deepEqual(done.files, ['videos/a/a.mp4']); assert.doesNotMatch(done.output, /Studio\s+http/);
  const b2 = broker({ 'jobs.start': (i) => ({ jobId: 'm', state: 'done', output: `skill ${i.args.skill}` }) });
  assert.equal(textOf(await tool(createRuntime({ broker: b2 }), 'manual', { skill: 'edit' })), 'skill edit');
});

test('frame actions: setup, studio (keyed URL for the frame only), jobs, cancel, unknown', async () => {
  const b = broker({ 'toolchain.status': () => ({ state: 'missing', missing: [] }), 'toolchain.prepare': () => ({ state: 'installing' }), 'services.ensure': () => ensured,
    'jobs.list': () => ({ jobs: [{ jobId: 'r1', command: 'render', state: 'running', folder: 'videos/a', output: '', progress: '1/2 frames' }, { jobId: 'l', command: 'look', state: 'done', output: '' }] }),
    'jobs.cancel': (i) => ({ jobId: i.jobId, state: 'cancelled' }) });
  const rt = createRuntime({ broker: b });
  assert.equal((await frame(rt, 'setup')).state, 'missing');
  assert.equal((await frame(rt, 'setup', { start: true })).state, 'installing');
  assert.deepEqual(await frame(rt, 'studio'), { open: false }, 'no film yet: no Studio call');
  assert.equal(b.calls.filter(([m]) => m === 'services.ensure').length, 0);
  const s = await frame(rt, 'studio', { folder: 'videos/a' });
  assert.equal(s.url, ensured.url, 'the frame gets the keyed address');
  assert.deepEqual((await frame(rt, 'jobs')).jobs.map((j) => j.jobId), ['r1'], 'render jobs only');
  assert.equal((await frame(rt, 'cancel', { jobId: 'r1' })).state, 'cancelled');
  await assert.rejects(frame(rt, 'nope'), (e) => e.code === 'unknown_action');
  const installing = createRuntime({ broker: broker({ 'services.ensure': () => { throw Object.assign(new Error('x'), { code: 'toolchain_not_ready' }); } }) });
  assert.deepEqual(await frame(installing, 'studio', { folder: 'v' }), { open: false, installing: true });
});

test('home: films in the workspace (empty while installing) and a new film made by hand under videos/', async () => {
  const films = [{ folder: 'videos/launch', name: 'launch', modifiedMs: 1, durationS: 11, width: 1920, height: 1080, poster: 'data:image/jpeg;base64,/9j/' }];
  const b = broker({ 'projects.list': () => ({ projects: films }), 'services.ensure': (i) => ({ ...ensured, folder: i.folder }) });
  const rt = createRuntime({ broker: b });
  assert.deepEqual(await frame(rt, 'films'), { films, current: null });
  const made = await frame(rt, 'create', { name: '  ../产品 发布:1/2 ' });
  assert.equal(b.calls.at(-1)[1].folder, 'videos/产品 发布 1 2', 'one folder level under videos/, no separators or leading dots');
  assert.equal(made.open, true);
  assert.equal((await frame(rt, 'films')).current, 'videos/产品 发布 1 2', 'the session now works on the new film');
  await assert.rejects(frame(rt, 'create', { name: '  ' }), /name/);
  const installing = createRuntime({ broker: broker({ 'projects.list': () => { throw Object.assign(new Error('x'), { code: 'toolchain_not_ready' }); } }) });
  assert.deepEqual(await frame(installing, 'films'), { films: [], current: null });
});
