// pi-video frame: the hosted-v2 handshake (as pi-pencil's host.js, without Vue), the toolchain install, a home with the
// workspace's films, OpenFilm Studio embedded in an iframe, and the render jobs. Studio is a separate loopback origin
// the host runs; this frame's CSP allows exactly that origin (reviewed `browser.frames`). The frame never holds unsaved
// work: Studio writes every edit to film.html at once.
const params = new URL(location.href).searchParams;
const hosted = !!params.get('parentOrigin');
const $ = (id) => document.getElementById(id);
const state = {
  mount: null, url: null, phase: 'starting', films: [], seenCurrent: undefined,
  jobs: [], remotePeers: [], selectedRenderNode: 'local', peersUnsupported: false,
  timers: new Set(), opening: false, listing: false, offloading: false,
};
let jobsTimer = null;
let peersTimer = null;
const reportedFrameErrors = new Map();
function forwardFrameError(cause, stage) {
  if (!port) return;
  const err = cause instanceof Error ? cause : null;
  const message = String(err?.message ?? (typeof cause === 'string' ? cause : 'Non-Error exception')).trim().slice(0, 400);
  if (!message || /^ResizeObserver loop /i.test(message)) return;
  const name = String(err?.name ?? 'Error').trim().slice(0, 100) || 'Error';
  const now = Date.now();
  const key = `${stage}|${name}|${message.slice(0, 120)}`;
  const prev = reportedFrameErrors.get(key);
  if (prev !== undefined && now - prev < 60_000) return;
  if (reportedFrameErrors.size > 32) reportedFrameErrors.clear();
  reportedFrameErrors.set(key, now);
  void hostCall('reportError', {
    name,
    message,
    ...(typeof err?.stack === 'string' ? { stack: err.stack.slice(0, 4000) } : {}),
    stage,
    level: 'error',
  }).catch(() => {});
}
globalThis.__video = { errors: [], violations: [], studioLoaded: false, phase: () => state.phase };
addEventListener('error', (e) => {
  globalThis.__video.errors.push(String(e.message));
  forwardFrameError(e.error ?? new Error(String(e.message || 'Script error')), 'hosted_frame_error');
});
addEventListener('unhandledrejection', (e) => {
  forwardFrameError(e.reason, 'hosted_frame_rejection');
});
addEventListener('securitypolicyviolation', (e) => {
  globalThis.__video.violations.push({ directive: e.effectiveDirective, blocked: e.blockedURI });
  // Studio moved to another port after this document was served (its kept port was taken). A reload would lose the
  // host's one-shot handshake, so say so.
  if (e.effectiveDirective === 'frame-src') message(t('Studio 换了端口：请关闭并重新打开此面板。', 'Studio moved to another port: close and reopen this panel.'));
});

// ── host connection ──────────────────────────────────────────────────────────────────────────────
let port = null, seq = 0;
const pending = new Map();
let resolveMount; const mounted = new Promise((r) => { resolveMount = r; });
function hostCall(method, input) {
  if (!port) return Promise.reject(new Error('Host port unavailable'));
  return new Promise((resolve, reject) => {
    const id = `video-${++seq}`;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Host ${method} timed out`)); }, 130_000);
    pending.set(id, { resolve, reject, timer });
    port.postMessage({ type: 'request', id, method, input: input === undefined ? undefined : JSON.parse(JSON.stringify(input)) });
  });
}
const action = (name, input = {}) => hostCall('action', { action: name, input }).then((r) => r?.value ?? r);
const HOSTED_FRAME_REVISION_CHANGED = 'revisionChanged';
const contribution = {
  entry: { label: 'Video', description: { zh: '视频', en: 'Video' }, kind: 'workspace' },
  panels: ['workspace'], artifactTools: [], toolViews: [], panelAlias: { prefix: 'video:', kind: 'workspace', title: 'Video' },
};
async function handle(method, input) {
  switch (method) {
    case 'describe': return contribution;
    case 'initialize':
      if (state.mount) throw new Error('Already initialized');
      state.mount = input;
      if (input.kind === 'workspace') {
        try {
          state.seenCurrent = sessionStorage.getItem(seenKey(input.sessionId));
        } catch { /* Storage is optional. */ }
      }
      resolveMount(input);
      await hostCall('changed', { dirty: false, busy: false });
      return contribution;
    case 'update': state.mount = { ...state.mount, ...input }; labels(); if (state.phase === 'home') renderHome(); return null;
    case 'flush': return { dirty: false, busy: false };
    case HOSTED_FRAME_REVISION_CHANGED:
      if (!state.mount) throw new Error('Not initialized');
      if (state.mount.kind !== 'controller' && input?.forceReload !== false) {
        await reloadAfterRevisionChange(input);
      }
      return { reloaded: true };
    case 'freeze': stopTimers(); return { mount: state.mount };
    case 'restore': if (state.mount?.kind !== 'controller') void boot(); return {};
    case 'dispose': stopTimers(); removeEventListener('keydown', onShortcutKey); setTimeout(() => port?.close(), 0); return null;
    default: throw new Error('Unknown frame method');
  }
}
function connect() {
  addEventListener('message', function handshake(event) {
    const d = event.data;
    if (event.source !== parent || event.origin !== params.get('parentOrigin') || d?.type !== 'pi:hosted:connect' || d.protocol !== 1
      || d.pluginId !== params.get('pluginId') || String(d.generation) !== params.get('generation') || d.mountId !== params.get('mountId') || event.ports.length !== 1) return;
    removeEventListener('message', handshake);
    port = event.ports[0];
    port.onmessage = async ({ data }) => {
      if (data?.type === 'response') {
        const w = pending.get(data.id); if (!w) return;
        pending.delete(data.id); clearTimeout(w.timer);
        if (data.ok) w.resolve(data.value); else w.reject(Object.assign(new Error(data.error?.message ?? 'Host call failed'), data.error ?? {}));
        return;
      }
      if (data?.type !== 'request') return;
      try { port.postMessage({ type: 'response', id: data.id, ok: true, value: await handle(data.method, data.input) ?? null }); }
      catch (e) { port.postMessage({ type: 'response', id: data.id, ok: false, error: { code: 'frame_error', message: String(e?.message ?? e) } }); }
    };
    port.start();
  });
}

// ── text ──────────────────────────────────────────────────────────────────────────────────────────
const zh = () => (state.mount?.locale ?? 'en') === 'zh';
const t = (z, e) => (zh() ? z : e);
const mb = (n) => `${Math.round(n / 1048576)} MB`;
const STARTERS = [
  { zh: ['产品发布视频', '做一个 15 秒的产品发布视频（16:9）：标题、三个卖点、结尾行动号召，配中文字幕。'],
    en: ['Product launch', 'Make a 15-second product launch video (16:9): a title, three selling points and a call to action.'] },
  { zh: ['README 讲解', '把这个工作区的 README 做成一个 30 秒的讲解视频。'],
    en: ['Explain the README', "Turn this workspace's README into a 30-second explainer video."] },
  { zh: ['竖屏短视频', '做一个 10 秒左右的 9:16 竖屏短视频，适合发到社交媒体。'],
    en: ['Vertical short', 'Make a 10-second vertical (9:16) video for social media.'] },
];
function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return t('刚刚', 'just now');
  if (s < 3600) return t(`${Math.round(s / 60)} 分钟前`, `${Math.round(s / 60)} min ago`);
  if (s < 86400) return t(`${Math.round(s / 3600)} 小时前`, `${Math.round(s / 3600)} h ago`);
  return new Date(ms).toLocaleDateString(zh() ? 'zh-CN' : 'en', { month: 'short', day: 'numeric' });
}
const clock = (sec) => { const seconds = Math.round(sec); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`; };
const seenKey = (sessionId) => `pi-video:seen:${sessionId}`;
const shortId = () => crypto.randomUUID().slice(0, 8);
function syncStudioAppearance() {
  if (!state.mount || !state.url) return;
  const frame = $('studio');
  frame.contentWindow?.postMessage({ type: 'pi:video:appearance', version: 1,
    locale: zh() ? 'zh-CN' : 'en', theme: state.mount.theme === 'dark' ? 'dark' : 'light',
  }, new URL(state.url).origin);
}
const paletteVars = {
  background: '--bg', surface: '--card', text: '--fg', muted: '--muted', border: '--line',
  hover: '--hover', accent: '--accent', accentText: '--accent-fg', danger: '--danger',
};
function applySafeAreaInsets() {
  const root = document.documentElement;
  const insets = state.mount?.safeAreaInsets;
  for (const side of ['top', 'right', 'bottom', 'left']) {
    const value = insets?.[side];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      root.style.setProperty(`--safe-${side}`, `${Math.round(value)}px`);
    } else {
      root.style.removeProperty(`--safe-${side}`);
    }
  }
}
function onShortcutKey(e) {
  if (!hosted || e.altKey || e.shiftKey) return;
  const isMod = e.metaKey || e.ctrlKey;
  const isKeyJ = e.code === 'KeyJ' || (typeof e.key === 'string' && e.key.toLowerCase() === 'j');
  if (!isMod || !isKeyJ) return;
  e.preventDefault();
  e.stopPropagation();
  if (port) {
    void hostCall('toggleComposer', {}).catch(() => {});
  }
}
function onPointerDown() {
  if (hosted && port) {
    void hostCall('pointerActivity', { kind: 'down' }).catch(() => {});
  }
}
function labels() {
  const root = document.documentElement;
  root.dataset.theme = state.mount?.theme ?? 'light';
  root.lang = zh() ? 'zh-CN' : 'en';
  for (const [key, variable] of Object.entries(paletteVars)) {
    const color = state.mount?.palette?.[key];
    if (typeof color === 'string' && CSS.supports('color', color)) root.style.setProperty(variable, color);
    else root.style.removeProperty(variable);
  }
  applySafeAreaInsets();
  $('films-title').textContent = t('工作区影片', 'Workspace films');
  $('new-title').textContent = t('新建视频', 'New film');
  $('new-hint').textContent = t('打开空白时间线', 'Open a blank timeline');
  $('ask-title').textContent = t('创作示例', 'Prompt starters');
  $('render-node-label').textContent = t('渲染节点', 'Render node');
  $('render-export').textContent = state.offloading ? t('正在提交…', 'Submitting…') : t('渲染导出', 'Export');
  renderStarters();
  renderRenderBar();
  if (state.jobs.length) renderJobs();
  syncStudioAppearance();
}

// ── views ─────────────────────────────────────────────────────────────────────────────────────────
/** One of: setup, home, message, studio. */
function show(view) {
  state.phase = view;
  $('setup').hidden = view !== 'setup';
  $('home').hidden = view !== 'home';
  $('message').hidden = view !== 'message';
  $('studio').hidden = view !== 'studio';
  if (hosted && port && view !== 'studio') {
    void hostCall('reportContext', null).catch(() => {});
  }
  renderRenderBar();
}
function message(text) { show('message'); $('message-text').textContent = text; }
function later(fn, ms) { const id = setTimeout(() => { state.timers.delete(id); fn(); }, ms); state.timers.add(id); }
function stopTimers() {
  for (const id of state.timers) clearTimeout(id);
  state.timers.clear();
  if (jobsTimer) { clearTimeout(jobsTimer); jobsTimer = null; }
  if (peersTimer) { clearTimeout(peersTimer); peersTimer = null; }
}

/** The toolchain first: ffmpeg found, OpenFilm installed (with the person's go-ahead), then the films. */
async function boot() {
  stopTimers();
  let s;
  try { s = await action('setup'); } catch (error) { return message(String(error?.message ?? error)); }
  if (s.missing?.length) {
    show('setup');
    $('setup-text').textContent = t(`需要先在这台电脑上安装 ${s.missing.join('、')}。`, `${s.missing.join(' and ')} must be installed on this computer first.`);
    $('setup-detail').textContent = 'macOS: brew install ffmpeg · Debian/Ubuntu: sudo apt install ffmpeg · Windows: winget install ffmpeg';
    $('bar').hidden = true;
    $('install').hidden = false; $('install').className = ''; $('install').textContent = t('已安装，重新检查', 'Installed: check again');
    $('install').onclick = () => void boot();
    return;
  }
  if (s.state === 'ready') return home();
  show('setup');
  if (s.state === 'installing') {
    const p = s.progress;
    $('setup-text').textContent = t('正在安装 OpenFilm…', 'Installing OpenFilm…');
    $('bar').hidden = false;
    $('bar-fill').style.width = p?.totalBytes ? `${Math.min(100, Math.round((p.receivedBytes / p.totalBytes) * 100))}%` : '8%';
    $('setup-detail').textContent = p ? `${p.package}${p.totalBytes ? ` · ${mb(p.receivedBytes)} / ${mb(p.totalBytes)}` : p.receivedBytes ? ` · ${mb(p.receivedBytes)}` : ''}` : '';
    $('install').hidden = true;
    return later(() => void boot(), 1000);
  }
  $('bar').hidden = true;
  $('setup-text').textContent = s.state === 'error'
    ? t('OpenFilm 没有装好。', 'OpenFilm could not be installed.')
    : t('视频由 OpenFilm 制作。首次使用需要下载 OpenFilm 和它用来绘制画面的浏览器（约 130 MB，只下载一次）。', 'Videos are made with OpenFilm. The first time, OpenFilm and the browser it draws films in are downloaded (about 130 MB, once).');
  $('setup-detail').textContent = s.state === 'error' ? s.error?.message ?? '' : '';
  $('install').hidden = false; $('install').className = 'primary';
  $('install').textContent = s.state === 'error' ? t('重试', 'Try again') : t('安装', 'Install');
  $('install').onclick = async () => { $('install').hidden = true; await action('setup', { start: true }).catch(() => {}); void boot(); };
}

/** The workspace's films, a new one by hand, or a request for the agent. Opens the session's film when the agent opens one. */
async function home() {
  if (state.listing || state.opening) return;
  stopTimers();
  state.listing = true;
  let films, current;
  try { ({ films, current } = await action('films')); }
  catch (error) {
    if (state.phase === 'home') later(() => void home(), 3000);
    else message(String(error?.message ?? error));
    return;
  } finally { state.listing = false; }
  if (state.opening) return;
  state.films = films;
  if (current && current !== state.seenCurrent) return openFilm(current);
  state.seenCurrent = current;
  show('home');
  renderHome();
  void pollPeers();
  void pollJobs();
  later(() => void home(), 3000);
}
let filmViewKey;
function renderHome() {
  const films = state.films;
  $('film-count').textContent = films.length;
  const key = JSON.stringify([zh(), state.seenCurrent, films.map(({ folder, name, width, height, durationS, clips, modifiedMs, poster }) =>
    [folder, name, width, height, durationS, clips, modifiedMs, poster?.length, poster?.slice(-24), ago(modifiedMs)])]);
  if (filmViewKey === key) return;
  filmViewKey = key;
  $('films').replaceChildren(...films.map((film) => {
    const card = document.createElement('button');
    card.type = 'button'; card.className = 'film'; card.dataset.folder = film.folder;
    card.title = film.folder;
    const poster = document.createElement('div');
    poster.className = 'poster';
    if (film.poster) { const img = document.createElement('img'); img.src = film.poster; img.alt = ''; poster.append(img); }
    else {
      // Studio draws a poster once it has shown a film with clips: until then, say which it is.
      poster.classList.add('none');
      poster.innerHTML = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M10.5 9.5v5l4-2.5z" fill="currentColor"/><rect x="3" y="5" width="18" height="14" rx="2.5" stroke="currentColor" stroke-width="1.4"/></svg>';
      const note = document.createElement('span'); note.textContent = film.clips === 0 ? t('空白视频', 'Empty') : t('还没有预览', 'Not previewed yet'); poster.append(note);
    }
    if (film.durationS > 0) {
      const duration = document.createElement('span'); duration.className = 'duration'; duration.textContent = clock(film.durationS); poster.append(duration);
    }
    const meta = document.createElement('span'); meta.className = 'meta';
    const line = document.createElement('span'); line.className = 'name-line';
    const name = document.createElement('span'); name.className = 'name';
    const draftId = /^agent-([\da-f]{8})-[\da-f-]{27}$/i.exec(film.name)?.[1];
    name.textContent = draftId ? `${t('Agent 初稿', 'Agent draft')} · ${draftId}` : film.name;
    const sub = document.createElement('span'); sub.className = 'sub';
    sub.textContent = [film.width ? `${film.width}×${film.height}` : null, ago(film.modifiedMs)].filter(Boolean).join(' · ');
    line.append(name);
    if (film.folder === state.seenCurrent) { const badge = document.createElement('span'); badge.className = 'badge'; badge.textContent = t('本次对话', 'This chat'); line.append(badge); }
    meta.append(line, sub);
    card.append(poster, meta);
    card.onclick = () => void openFilm(film.folder);
    return card;
  }));
}
let starterLocale;
function renderStarters() {
  if (starterLocale === zh()) return;
  starterLocale = zh();
  $('starters').replaceChildren(...STARTERS.map((s) => {
    const [title, prompt] = zh() ? s.zh : s.en;
    const b = document.createElement('button'); b.type = 'button'; b.className = 'starter';
    b.append(title);
    b.insertAdjacentHTML('beforeend', '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 11l6-6M5 5h6v6"/></svg>');
    b.title = t('填入 Pi 输入框，不会自动发送', 'Fill the Pi composer without sending');
    b.onclick = async () => {
      if (state.opening) return;
      $('home-error').hidden = true;
      b.disabled = true;
      try {
        const folder = `videos/${title.toLowerCase().replace(/\s+/g, '-')}-${shortId()}`;
        await hostCall('fillComposer', { text: briefPrompt(prompt, folder) });
      } catch (error) { homeError(error); }
      finally { b.disabled = false; }
    };
    return b;
  }));
}
async function reloadAfterRevisionChange(event) {
  stopTimers();
  filmViewKey = undefined;
  const activeFolder = state.seenCurrent;
  if (state.phase === 'studio' && activeFolder && !state.opening) {
    const revTag = event?.revId || (event?.seq != null ? `v${event.seq}` : String(Date.now()));
    await openFilm(activeFolder, false, revTag);
    return;
  }
  if (state.opening) {
    later(() => void boot(), 0);
    return;
  }
  await boot();
}

async function openFilm(folder, create = false, forceReloadTag = null) {
  if (state.opening) return;
  state.opening = true;
  stopTimers();
  try {
    const studio = create ? await action('create', { name: folder }) : await action('studio', { folder });
    if (!studio?.open) { later(() => void boot(), 0); return; }
    state.url = studio.url; state.seenCurrent = studio.folder;
    try { sessionStorage.setItem(seenKey(state.mount.sessionId), studio.folder); } catch { /* Storage is optional. */ }
    const frame = $('studio');
    const embedded = new URL(studio.url);
    // OpenFilm's /open redirects to its keyed project page. Pass the parent origin
    // along to that page so the embedded Studio can accept appearance updates.
    const target = new URL(embedded.searchParams.get('to'), embedded.origin);
    target.searchParams.set('piAppearanceParent', location.origin);
    if (forceReloadTag) target.searchParams.set('piRev', String(forceReloadTag));
    embedded.searchParams.set('to', target.pathname + target.search);
    if (frame.src !== embedded.href) {
      frame.onload = () => { globalThis.__video.studioLoaded = true; syncStudioAppearance(); };
      frame.src = embedded.href;
    } else syncStudioAppearance();
    show('studio');
    if (hosted && port && studio.folder) {
      void hostCall('reportContext', {
        detail: studio.folder,
        entityId: studio.folder,
      }).catch(() => {});
    }
    void pollPeers();
    void pollJobs();
    scheduleStudioPeersPoll();
  } catch (error) {
    if (state.phase === 'home') {
      homeError(error);
      later(() => void home(), 3000);
    } else message(String(error?.message ?? error));
  } finally { state.opening = false; }
}

// ── new film ──────────────────────────────────────────────────────────────────────────────────────
function homeError(error) {
  $('home-error').hidden = false;
  $('home-error').textContent = String(error?.message ?? error);
}
$('new').addEventListener('click', async () => {
  if (state.opening) return;
  $('home-error').hidden = true;
  $('new').disabled = true;
  $('new-hint').textContent = t('正在打开…', 'Opening…');
  try { await openFilm(`${t('未命名', 'Untitled')} ${shortId()}`, true); }
  finally {
    $('new').disabled = false;
    $('new-hint').textContent = t('打开空白时间线', 'Open a blank timeline');
  }
});

// ── agent brief ──────────────────────────────────────────────────────────────────────────────────
function briefPrompt(brief, folder) {
  return t(
    `请直接在当前工作区制作一支可在 OpenFilm Studio 打开的影片初稿，不要只回复脚本或创意。需求如下：\n\n${brief}\n\n请用文件工具将新项目实际写入 ${folder}，不要修改已有项目，不用导出 MP4。先写各场景的 HTML（用 window.film = { duration, frame(t) } 定义画面），最后写 ${folder}/film.html：用 viewport 声明画布尺寸，body 内用 section 和引用场景 HTML 的 iframe 编排时间线。确保至少有一个可播放片段。完成后简短说明做了什么。`,
    `Make an editable OpenFilm draft in this workspace, not just a script or description. Video brief:\n\n${brief}\n\nUse file tools to create a new project at ${folder}. Do not change existing projects or export MP4. Write scene HTML files first (each uses window.film = { duration, frame(t) }), then write ${folder}/film.html: declare the stage size in a viewport meta tag, and sequence scene iframes in sections inside the body. Include at least one playable clip. Briefly summarize the result when done.`,
  );
}

// ── render node offload selector (hidden on single-machine hosts) ─────────────────────────────────
let renderBarOptionsKey;
function formatPeerOptionLabel(peer) {
  const name = peer.name || peer.nodeId;
  const tags = Array.isArray(peer.tags)
    ? peer.tags.filter((tag) => typeof tag === 'string' && tag && tag.toLowerCase() !== 'local')
    : [];
  const tagText = tags.map((tag) => (tag.toLowerCase() === 'gpu' ? 'GPU' : tag)).slice(0, 2).join(', ');
  const rttText = typeof peer.rttMs === 'number' && Number.isFinite(peer.rttMs) ? `${Math.round(peer.rttMs)}ms` : '';
  const meta = [tagText, rttText].filter(Boolean).join(' · ');
  return meta ? `${name} (${meta})` : name;
}
function peerDisplayName(nodeId) {
  if (!nodeId || nodeId === 'local') return t('本机', 'This machine');
  const match = state.remotePeers.find((p) => p.nodeId === nodeId);
  return match?.name || nodeId;
}
function renderRenderBar() {
  const bar = $('render-bar');
  if (!bar) return;
  const visible = state.remotePeers.length > 0
    && (state.phase === 'studio' || (state.phase === 'home' && state.films.length > 0));
  bar.hidden = !visible;
  if (!visible) return;
  const select = $('render-node');
  const options = [
    { value: 'local', label: t('本机', 'This machine') },
    ...state.remotePeers.map((peer) => ({ value: peer.nodeId, label: formatPeerOptionLabel(peer) })),
  ];
  const validValues = new Set(options.map((o) => o.value));
  if (!validValues.has(state.selectedRenderNode)) state.selectedRenderNode = 'local';
  const key = JSON.stringify(options);
  if (renderBarOptionsKey !== key) {
    renderBarOptionsKey = key;
    select.replaceChildren(...options.map((opt) => {
      const el = document.createElement('option');
      el.value = opt.value;
      el.textContent = opt.label;
      return el;
    }));
  }
  select.value = state.selectedRenderNode;
  const activeFolder = state.seenCurrent ?? state.films[0]?.folder;
  $('render-export').disabled = state.offloading || !activeFolder;
}
async function pollPeers() {
  if (state.peersUnsupported) return;
  let peers = [];
  try {
    const res = await action('peers');
    peers = Array.isArray(res?.peers) ? res.peers : [];
  } catch (error) {
    if (error?.code === 'action_denied' || error?.status === 403) {
      state.peersUnsupported = true;
      if (peersTimer) { clearTimeout(peersTimer); peersTimer = null; }
    }
    peers = [];
  }
  state.remotePeers = peers.filter((p) => p && !p.local && p.online);
  renderRenderBar();
  if (state.jobs.length) renderJobs();
}
function scheduleStudioPeersPoll() {
  if (peersTimer) { clearTimeout(peersTimer); peersTimer = null; }
  if (state.phase !== 'studio' || state.peersUnsupported) return;
  peersTimer = setTimeout(() => {
    peersTimer = null;
    if (state.phase !== 'studio' || state.peersUnsupported) return;
    void pollPeers();
    scheduleStudioPeersPoll();
  }, 15_000);
}
$('render-node').addEventListener('change', (e) => {
  state.selectedRenderNode = e.target.value || 'local';
});
$('render-export').addEventListener('click', async () => {
  const activeFolder = state.seenCurrent ?? state.films[0]?.folder;
  if (!activeFolder || state.offloading) return;
  const errEl = $('render-error');
  errEl.hidden = true;
  errEl.textContent = '';
  state.offloading = true;
  $('render-export').disabled = true;
  $('render-export').textContent = t('正在提交…', 'Submitting…');
  const targetNode = $('render-node').value || state.selectedRenderNode || 'local';
  try {
    await action('render_offload', { folder: activeFolder, targetNode });
    void pollJobs();
  } catch (error) {
    errEl.textContent = String(error?.message ?? error);
    errEl.hidden = false;
  } finally {
    state.offloading = false;
    $('render-export').textContent = t('渲染导出', 'Export');
    renderRenderBar();
  }
});

// ── render jobs ───────────────────────────────────────────────────────────────────────────────────
function formatJobSummary(job) {
  const folder = job.folder ?? '';
  const hasPct = typeof job.progressPercent === 'number' && Number.isFinite(job.progressPercent);
  const pct = hasPct ? `${Math.round(job.progressPercent)}%` : '';
  if (job.state === 'queued') {
    return `${t('排队中', 'Queued')} ${folder}${pct ? ` · ${pct}` : ''}`.trim();
  }
  if (job.state === 'running') {
    const detail = pct && job.progress
      ? (job.progress.includes('%') ? job.progress : `${pct} · ${job.progress}`)
      : pct || job.progress || job.stageLabel || t('准备中', 'starting');
    return `${t('正在渲染', 'Rendering')} ${folder} · ${detail}`;
  }
  if (job.state === 'done') {
    const outPath = (job.files ?? [])[0] ?? folder;
    const matValues = job.materialization && typeof job.materialization === 'object' ? Object.values(job.materialization) : [];
    const remoteOnly = matValues.length > 0 && matValues.every((m) => m?.state === 'remote_only');
    return `${t('已渲染', 'Rendered')} ${outPath}${remoteOnly ? ` (${t('远端', 'remote')})` : ''}`;
  }
  return `${t('渲染', 'Render')} ${folder}: ${job.state}${job.error ? ` · ${job.error}` : ''}`;
}
function renderJobs() {
  const box = $('jobs');
  const jobs = state.jobs;
  box.replaceChildren(...jobs.slice(0, 5).map((job) => {
    const row = document.createElement('div');
    row.className = `job ${job.state}`;
    if (job.targetNode && job.targetNode !== 'local') {
      const badge = document.createElement('span');
      badge.className = 'job-node';
      badge.textContent = peerDisplayName(job.targetNode);
      badge.title = job.targetNode;
      row.append(badge);
    }
    const what = document.createElement('span');
    what.className = 'what';
    what.textContent = formatJobSummary(job);
    row.append(what);
    if (job.state === 'queued' || job.state === 'running') {
      const cancel = document.createElement('button');
      cancel.type = 'button'; cancel.textContent = t('取消', 'Cancel');
      cancel.onclick = async () => { cancel.disabled = true; await action('cancel', { jobId: job.jobId }).catch(() => {}); void pollJobs(); };
      row.append(cancel);
    }
    return row;
  }));
  box.hidden = !jobs.length;
}
async function pollJobs() {
  if (jobsTimer) { clearTimeout(jobsTimer); jobsTimer = null; }
  let jobs = [];
  try { ({ jobs } = await action('jobs')); } catch { /* host busy: next round */ }
  state.jobs = Array.isArray(jobs) ? jobs : [];
  renderJobs();
  if (state.jobs.some((j) => j.state === 'queued' || j.state === 'running')) {
    jobsTimer = setTimeout(() => { jobsTimer = null; void pollJobs(); }, 2000);
  }
}

if (hosted) {
  connect();
  addEventListener('keydown', onShortcutKey);
  addEventListener('pointerdown', onPointerDown, true);
  void mounted.then((mount) => { labels(); if (mount.kind !== 'controller') void boot(); });
} else message('pi-video runs inside pi-webapp.');
