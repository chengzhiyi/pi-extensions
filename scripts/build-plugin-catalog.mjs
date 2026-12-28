#!/usr/bin/env node
/**
 * Builds the static community & official plugin discovery snapshot (`catalog.json`)
 * by querying npm for packages tagged with `keywords:pi-webapp-plugin`, validating
 * each package's `piWebapp` v2 manifest read-only (no tarball download, no code execution),
 * and extracting bilingual display metadata, category, official scope verification, and
 * monthly download counts.
 */
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DISCOVERY_KEYWORD = "pi-webapp-plugin";
export const OFFICIAL_SCOPE = "@chengzhiyi/";
export const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const PACKAGE_NAME_RE = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const STABLE_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function compareSemver(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export function sanitizeHttpsUrl(raw) {
  if (typeof raw !== "string") return undefined;
  let candidate = raw.trim();
  if (candidate.startsWith("git+https://")) candidate = candidate.slice(4);
  if (candidate.endsWith(".git")) candidate = candidate.slice(0, -4);
  try {
    const u = new URL(candidate);
    if (u.protocol !== "https:" || u.username || u.password) return undefined;
    return u.href;
  } catch {
    return undefined;
  }
}

export function isValidHostedV2Manifest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (value.apiVersion !== 2 || value.runtimeProtocol !== 1) return false;
  if (typeof value.hostRange !== "string" || !value.hostRange.trim()) return false;
  if (!value.backend || typeof value.backend.entry !== "string" || !/^\.\/dist\/[\w./-]+\.js$/.test(value.backend.entry)) return false;
  if (typeof value.resourcesManifest !== "string" || !/^\.\/dist\/[\w./-]+\.json$/.test(value.resourcesManifest)) return false;
  if (!Array.isArray(value.capabilities) || !value.capabilities.every(c => typeof c === "string" && c.length > 0)) return false;
  const frontend = value.frontend;
  if (!frontend || typeof frontend !== "object" || Array.isArray(frontend)) return false;
  if (frontend.mode === "declarative") return true;
  return (frontend.mode === undefined || frontend.mode === "iframe")
    && typeof frontend.document === "string" && /^\.\/dist\/[\w./-]+\.html$/.test(frontend.document)
    && typeof frontend.controller === "string" && /^\.\/dist\/[\w./-]+\.html$/.test(frontend.controller);
}

export function deriveCategory(manifest, keywords = [], pluginId = "") {
  const kw = new Set(keywords.map(k => String(k).toLowerCase()));
  const text = `${pluginId} ${[...kw].join(" ")}`.toLowerCase();
  if (kw.has("3d") || kw.has("threejs") || kw.has("video") || kw.has("audio") || kw.has("music") || kw.has("companion") || kw.has("media3d") || /pi-(3d|video|companion|audio|midi)/.test(text)) {
    return "media3d";
  }
  if (kw.has("docs") || kw.has("markdown") || kw.has("sheets") || kw.has("spreadsheet") || kw.has("slides") || kw.has("notes") || kw.has("writing")) {
    return "docs";
  }
  if (kw.has("design") || kw.has("diagram") || kw.has("excalidraw") || kw.has("whiteboard") || kw.has("ui-design") || kw.has("mindmap") || kw.has("canvas") || kw.has("figma") || manifest?.contribution?.entry?.category === "design") {
    return "design";
  }
  if (kw.has("database") || kw.has("sqlite") || kw.has("sql") || kw.has("api") || kw.has("http") || kw.has("git") || kw.has("code") || kw.has("dev") || kw.has("devtools") || kw.has("debug") || kw.has("data")) {
    return "devdata";
  }
  return "workflow";
}

function shortFallbackName(pluginId) {
  const base = pluginId.includes("/") ? pluginId.split("/")[1] : pluginId;
  return base.replace(/^pi-/, "").replace(/[-_]+/g, " ").replace(/\b[a-z]/g, ch => ch.toUpperCase());
}

export function selectLatestHostedRelease(packument, pluginId) {
  if (!packument || typeof packument !== "object" || !packument.versions || typeof packument.versions !== "object") {
    return null;
  }
  const candidates = [];
  for (const [ver, meta] of Object.entries(packument.versions)) {
    if (!STABLE_SEMVER_RE.test(ver) || !meta || typeof meta !== "object") continue;
    if (meta.deprecated || meta.name !== pluginId || meta.version !== ver) continue;
    if (!isValidHostedV2Manifest(meta.piWebapp)) continue;
    const isOfficial = pluginId.startsWith(OFFICIAL_SCOPE);
    const hasSelfDesc = Boolean(meta.piWebapp.display && meta.piWebapp.contribution) || Boolean(meta.piWebappCatalog);
    if (!isOfficial && !hasSelfDesc) continue;
    candidates.push(meta);
  }
  candidates.sort((a, b) => compareSemver(b.version, a.version));
  return candidates[0] ?? null;
}

export function normalizeCatalogRecord(searchItem, packument, registry = DEFAULT_REGISTRY) {
  const pkg = searchItem?.package;
  if (!pkg || typeof pkg.name !== "string" || !PACKAGE_NAME_RE.test(pkg.name)) return null;
  const pluginId = pkg.name;
  const release = selectLatestHostedRelease(packument, pluginId);
  if (!release) return null;

  const manifest = release.piWebapp;
  const official = pluginId.startsWith(OFFICIAL_SCOPE);
  const display = manifest.display && typeof manifest.display === "object" ? manifest.display : undefined;
  const fallbackDesc = typeof release.description === "string" && release.description.trim()
    ? release.description.trim()
    : (typeof pkg.description === "string" ? pkg.description.trim() : "");
  const name = typeof display?.name === "string" && display.name.trim()
    ? display.name.trim().slice(0, 80)
    : shortFallbackName(pluginId);
  const descZh = typeof display?.description?.zh === "string" && display.description.zh.trim()
    ? display.description.zh.trim().slice(0, 320)
    : fallbackDesc.slice(0, 320);
  const descEn = typeof display?.description?.en === "string" && display.description.en.trim()
    ? display.description.en.trim().slice(0, 320)
    : fallbackDesc.slice(0, 320);

  const rawKeywords = Array.isArray(release.keywords) ? release.keywords : (Array.isArray(pkg.keywords) ? pkg.keywords : []);
  const keywords = [...new Set(rawKeywords.filter(k => typeof k === "string" && k.trim()).map(k => k.trim().toLowerCase()))].slice(0, 20);
  const category = deriveCategory(manifest, keywords, pluginId);
  const monthlyDownloads = Number.isFinite(searchItem?.downloads?.monthly) && searchItem.downloads.monthly >= 0
    ? Math.floor(searchItem.downloads.monthly)
    : 0;
  const author = (typeof pkg.publisher?.username === "string" && pkg.publisher.username !== "GitHub Actions" && pkg.publisher.username.trim())
    || (Array.isArray(pkg.maintainers) && typeof pkg.maintainers[0]?.username === "string" && pkg.maintainers[0].username.trim())
    || (official ? "chengzhiyi" : undefined);

  const npmLink = sanitizeHttpsUrl(pkg.links?.npm) ?? `https://www.npmjs.com/package/${encodeURIComponent(pluginId).replace(/%2F/gi, "/")}`;
  const homepage = sanitizeHttpsUrl(pkg.links?.homepage ?? release.homepage);
  const repoRaw = typeof release.repository === "string" ? release.repository : release.repository?.url;
  const repository = sanitizeHttpsUrl(pkg.links?.repository ?? repoRaw);
  const links = {
    npm: npmLink,
    ...(homepage ? { homepage } : {}),
    ...(repository ? { repository } : {}),
  };

  return {
    pluginId,
    name,
    description: { zh: descZh || name, en: descEn || name },
    version: release.version,
    hostRange: manifest.hostRange,
    official,
    category,
    frontendMode: manifest.frontend.mode === "declarative" ? "declarative" : "iframe",
    capabilities: [...manifest.capabilities].slice(0, 32),
    ...(author ? { author } : {}),
    ...(typeof pkg.date === "string" ? { updatedAt: pkg.date } : {}),
    monthlyDownloads,
    keywords,
    links,
    registry,
  };
}

async function fetchJson(fetchImpl, url, timeoutMs = 15_000) {
  const res = await fetchImpl(url, {
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

export async function buildPluginCatalog({
  registry = DEFAULT_REGISTRY,
  keyword = DISCOVERY_KEYWORD,
  maxPackages = 250,
  concurrency = 6,
  fetchImpl = globalThis.fetch,
  now = () => new Date().toISOString(),
} = {}) {
  const origin = new URL(registry).origin;
  const searchObjects = [];
  const pageSize = Math.min(250, Math.max(1, maxPackages));
  for (let from = 0; from < maxPackages; from += pageSize) {
    const searchUrl = `${origin}/-/v1/search?text=${encodeURIComponent(`keywords:${keyword}`)}&size=${Math.min(pageSize, maxPackages - from)}&from=${from}`;
    const page = await fetchJson(fetchImpl, searchUrl);
    const objects = Array.isArray(page?.objects) ? page.objects : [];
    if (!objects.length) break;
    searchObjects.push(...objects);
    if (objects.length < pageSize || (typeof page?.total === "number" && searchObjects.length >= page.total)) break;
  }

  const deduped = new Map();
  for (const item of searchObjects) {
    const name = item?.package?.name;
    if (typeof name === "string" && PACKAGE_NAME_RE.test(name) && !deduped.has(name)) {
      deduped.set(name, item);
    }
  }

  const queue = [...deduped.values()];
  const plugins = [];
  const skipped = [];

  async function worker() {
    while (queue.length) {
      const item = queue.shift();
      const id = item.package.name;
      try {
        const packument = await fetchJson(fetchImpl, `${origin}/${encodeURIComponent(id)}`);
        const normalized = normalizeCatalogRecord(item, packument, origin);
        if (normalized) plugins.push(normalized);
        else skipped.push({ pluginId: id, reason: "invalid_or_incompatible_manifest" });
      } catch (error) {
        skipped.push({ pluginId: id, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker()));

  plugins.sort((a, b) =>
    (b.monthlyDownloads - a.monthlyDownloads)
    || (Number(b.official) - Number(a.official))
    || a.pluginId.localeCompare(b.pluginId)
  );

  return {
    schemaVersion: 1,
    keyword,
    registry: origin,
    generatedAt: now(),
    total: plugins.length,
    plugins,
    skippedCount: skipped.length,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf("--out");
  const outPath = outIndex >= 0 && args[outIndex + 1] ? resolve(args[outIndex + 1]) : null;
  const catalog = await buildPluginCatalog();
  const payload = `${JSON.stringify({
    schemaVersion: catalog.schemaVersion,
    keyword: catalog.keyword,
    registry: catalog.registry,
    generatedAt: catalog.generatedAt,
    total: catalog.total,
    plugins: catalog.plugins,
  }, null, 2)}\n`;
  if (outPath) {
    await writeFile(outPath, payload, "utf8");
    console.log(`Wrote ${catalog.total} verified plugins (${catalog.skippedCount} skipped) to ${outPath}`);
  } else {
    process.stdout.write(payload);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
