// pi-video backend. Thin: the agent writes film.html and pages with its own file tools; these tools only ask the host
// to run reviewed OpenFilm commands (capability `jobs`) and pass what OpenFilm says through, because that output
// carries Studio's notes about the person's edits. The host redacts Studio's key from everything it returns.

const ENGINE = 'openfilm';
/** One broker wait (the host caps it at 25 s). */
const WAIT_MS = 25_000;
/** Stay well inside the reviewed 60 s invoke budget. */
const BUDGET_MS = 48_000;
/** How long a tool waits for a first-time install before telling the agent to come back. */
const INSTALL_WAIT_MS = 30_000;

export const RULES = `A film is a folder: film.html (tracks of clips) plus pages (*.html) that set window.film = { frame(t), duration }. video_manual prints OpenFilm's full manual; read its "edit" skill before your first film.
Edit film.html and pages with your own file tools. The person edits the same film in Studio (the Video panel) at any moment, and their edits win:
- read film.html right before you change it, and make targeted edits; never write it whole from an older copy;
- keep every \`overrides\` attribute, and a clip's own left/top/width/height, #t= trim, at, volume as they are unless asked: the person may have set them;
- change nothing on a <section locked> track;
- edit caption files (.vtt) line by line, never rewrite one whole: Studio does not protect the person's caption edits;
- for Chinese or other CJK text, put a font file in the film's assets/ (@font-face) and load it in \`ready\`; system fonts differ between computers.
After every change, call video_look and read what it prints: lines starting with ✎, and any note that the person changed something "while you worked", say what the person did. Their values stand; build on them.`;

const fail = (message, code = 'invalid_input', status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const text = (t) => ({ type: 'text', text: t });
const result = (content, details) => ({ $hosted: 'tool-result', content, details });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (n) => `${Math.round(n / 1048576)} MB`;
/** OpenFilm's lines about Studio's address are for a person at a terminal: the panel shows Studio here. */
const forAgent = (output) => output.split('\n').filter((l) => !/^Studio\s|^\s+(open this address|already open|now showing)/.test(l)).join('\n').trim();

export const TOOLS = [
  { name: 'video_open', label: 'Open video', action: 'open', readonly: false,
    description: `Create or open a film folder and show it to the person in the Video panel (OpenFilm Studio, run by the host). Call this before you make or change a film.\n\n${RULES}`,
    parameters: { type: 'object', additionalProperties: false, required: ['folder'], properties: { folder: { type: 'string', description: 'Workspace-relative film folder, e.g. "videos/launch". Made if missing.' } } } },
  { name: 'video_look', label: 'Look at video', action: 'look', readonly: true,
    description: 'Check the film and see it: a contact sheet (returned as an image), its sound and loudness, a determinism check, and what the person changed in Studio. `at` is one frame ("4.5") or a stretch ("3-6"); `what` is a page or media file in the folder.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      folder: { type: 'string', description: 'Default: the film this session opened' }, what: { type: 'string' }, at: { type: 'string' }, count: { type: 'integer', minimum: 1, maximum: 48 } } } },
  { name: 'video_render', label: 'Render video', action: 'render', readonly: false,
    description: 'Start rendering the film to MP4 (beside film.html; a range goes to .film/cache/render/). It takes a few times the film\'s length and runs in the background: check it with video_job.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      folder: { type: 'string' }, range: { type: 'string', description: 'e.g. "0-5"' }, fps: { type: 'integer', minimum: 1, maximum: 120 }, workers: { type: 'integer', minimum: 1, maximum: 8 }, uhd: { type: 'boolean', description: '3840 px wide' } } } },
  { name: 'video_job', label: 'Video job', action: 'job', readonly: true,
    description: 'The state of a render job: running (with progress), done (with the file), failed (with OpenFilm\'s output). Waits up to waitMs (max 25000) for it to finish.',
    parameters: { type: 'object', additionalProperties: false, required: ['jobId'], properties: { jobId: { type: 'string' }, waitMs: { type: 'integer', minimum: 0, maximum: 25000 } } } },
  { name: 'video_manual', label: 'Video manual', action: 'manual', readonly: true,
    description: 'OpenFilm\'s manual for agents, or one of its skills: "edit" (the project, film.html, pages, looking), "media" (library and services), "canvas". Read "edit" before your first film.',
    parameters: { type: 'object', additionalProperties: false, properties: { skill: { type: 'string', enum: ['edit', 'media', 'canvas'] } } } },
];

/** `options` is for tests only (the host passes just the context). */
export const createRuntime = (ctx, options = {}) => {
  const { broker } = ctx;
  const installWaitMs = options.installWaitMs ?? INSTALL_WAIT_MS, pollMs = options.pollMs ?? 2000;
  /** The film each session works on (in memory: the agent names it again after a restart). */
  const current = new Map();
  const folderOf = (sessionId, input, required = false) => {
    const f = input?.folder ?? (required ? undefined : current.get(sessionId));
    if (typeof f !== 'string' || !f) fail('Give the film folder (workspace-relative), e.g. "videos/launch", or open one with video_open first');
    return f;
  };

  /** A broker call that waits (briefly) through a first-time install, then says how far it got. */
  async function withToolchain(call) {
    const started = Date.now();
    for (;;) {
      try { return await call(); }
      catch (error) {
        if (error?.code !== 'toolchain_not_ready' || Date.now() - started > installWaitMs) {
          if (error?.code === 'toolchain_not_ready') {
            const s = await broker.call('toolchain.status', {}).catch(() => null);
            const p = s?.progress;
            fail(`OpenFilm is being installed on this computer${p ? ` (${p.package}${p.totalBytes ? `: ${mb(p.receivedBytes)} of ${mb(p.totalBytes)}` : p.receivedBytes ? `: ${mb(p.receivedBytes)}` : ''})` : ''}. The Video panel shows the progress. Try again in a minute.`, 'toolchain_not_ready', 409);
          }
          throw error;
        }
        await sleep(pollMs);
      }
    }
  }
  const ensureStudio = (sessionId, folder) => withToolchain(() => broker.call('services.ensure', { service: 'studio', folder }))
    .then((s) => { current.set(sessionId, s.folder); return s; });
  /** Starts a command and waits for it inside the tool budget; a job still running comes back with its id. */
  async function run(command, folder, args) {
    const started = Date.now();
    let job = await withToolchain(() => broker.call('jobs.start', { command, folder, args, waitMs: WAIT_MS }));
    while (job.state === 'running' && Date.now() - started < BUDGET_MS) job = await broker.call('jobs.status', { jobId: job.jobId, waitMs: Math.min(WAIT_MS, BUDGET_MS - (Date.now() - started)) });
    return job;
  }
  const pick = (input, keys) => Object.fromEntries(keys.filter((k) => input?.[k] !== undefined).map((k) => [k, input[k]]));
  const jobView = (job) => ({ jobId: job.jobId, command: job.command, state: job.state, folder: job.folder, progress: job.progress, elapsedMs: job.elapsedMs, files: job.files ?? [],
    ...(job.state === 'running' ? {} : { output: forAgent(job.output).slice(-4000) }) });

  async function invoke(request) {
    const { action, input, scope } = request;
    const sessionId = scope.sessionId;
    switch (action) {
      // ── agent tools ──
      case 'open': {
        const studio = await ensureStudio(sessionId, folderOf(sessionId, input, true));
        // The address (with Studio's key) goes to the frame only, never to the model.
        return result([text(`Opened ${studio.folder} in Studio; the person sees it in the Video panel and may edit it at any time.\n\n${forAgent(studio.output)}\n\n${RULES}`)], { folder: studio.folder, engine: ENGINE });
      }
      case 'look': {
        const folder = folderOf(sessionId, input);
        const job = await run('look', folder, pick(input, ['what', 'at', 'count']));
        if (job.state === 'running') return result([text(`Still looking (job ${job.jobId}); call video_job with it.`)], { jobId: job.jobId, state: job.state });
        const content = [text(`${job.state === 'done' ? '' : `openfilm look ${job.state} (exit ${job.exitCode}).\n`}${forAgent(job.output)}`)];
        for (const image of job.images ?? []) content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
        return result(content, { folder: job.folder, state: job.state, images: (job.images ?? []).map((i) => i.path), elapsedMs: job.elapsedMs });
      }
      case 'render': {
        const job = await withToolchain(() => broker.call('jobs.start', { command: 'render', folder: folderOf(sessionId, input), args: pick(input, ['range', 'fps', 'workers', 'uhd']), waitMs: 2000 }));
        return jobView(job);
      }
      case 'job': {
        if (typeof input?.jobId !== 'string') fail('jobId is required');
        return jobView(await broker.call('jobs.status', { jobId: input.jobId, waitMs: input.waitMs ?? 0 }));
      }
      case 'manual': {
        const job = await run('manual', undefined, pick(input, ['skill']));
        return result([text(forAgent(job.output) || `openfilm ${job.state}`)], { state: job.state });
      }
      // ── frame actions (the person's panel) ──
      case 'setup': {
        // `start: true` begins the install; otherwise only the state (missing / installing / ready / error, progress, missing programs).
        return broker.call(input?.start ? 'toolchain.prepare' : 'toolchain.status', {});
      }
      case 'studio': {
        const folder = typeof input?.folder === 'string' ? input.folder : current.get(sessionId);
        if (!folder) return { open: false };
        const studio = await broker.call('services.ensure', { service: 'studio', folder }).catch((error) => {
          if (error?.code === 'toolchain_not_ready') return null;
          throw error;
        });
        if (!studio) return { open: false, installing: true };
        current.set(sessionId, studio.folder);
        return { open: true, url: studio.url, origin: studio.origin, folder: studio.folder };
      }
      case 'films': {
        // The workspace's films for the panel's home, newest first, and the one this session works on.
        const { projects } = await broker.call('projects.list', {}).catch((error) => {
          if (error?.code === 'toolchain_not_ready') return { projects: [] };
          throw error;
        });
        return { films: projects, current: current.get(sessionId) ?? null };
      }
      case 'create': {
        // A film the person starts by hand: a new folder under videos/, opened in Studio (an empty film.html).
        const name = typeof input?.name === 'string' ? input.name.trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/^\.+/, '').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
        if (!name) fail('Give the film a name');
        const studio = await broker.call('services.ensure', { service: 'studio', folder: `videos/${name}` });
        current.set(sessionId, studio.folder);
        return { open: true, url: studio.url, origin: studio.origin, folder: studio.folder };
      }
      case 'jobs': {
        const { jobs } = await broker.call('jobs.list', {});
        return { jobs: jobs.filter((j) => j.command === 'render').map(jobView) };
      }
      case 'cancel': {
        if (typeof input?.jobId !== 'string') fail('jobId is required');
        const job = await broker.call('jobs.cancel', { jobId: input.jobId });
        return { jobId: job.jobId, state: job.state };
      }
      default: return fail(`Unknown action ${action}`, 'unknown_action', 404);
    }
  }
  return {
    describe: () => ({ tools: TOOLS }),
    health: () => ({ ok: true, engine: ENGINE }),
    invoke,
  };
};
