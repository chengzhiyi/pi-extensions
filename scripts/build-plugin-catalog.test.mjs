import test from "node:test";
import assert from "node:assert/strict";
import { buildPluginCatalog, deriveCategory, normalizeCatalogRecord, sanitizeHttpsUrl } from "./build-plugin-catalog.mjs";

function makeV2Manifest(overrides = {}) {
  return {
    apiVersion: 2,
    hostRange: ">=0.1.60",
    runtimeProtocol: 1,
    backend: { entry: "./dist/runtime.js" },
    frontend: { mode: "declarative" },
    resourcesManifest: "./dist/resources.json",
    dataSchemaVersion: 1,
    supportedDataSchemas: [1],
    capabilities: ["state", "panels", "ui.declarative"],
    display: {
      name: "Local Kanban",
      description: { zh: "本地任务看板", en: "Local task kanban" },
    },
    contribution: {
      entry: { label: "Kanban", description: { zh: "看板", en: "Kanban" }, kind: "workspace", category: "workspace" },
      panels: ["workspace"],
      artifactTools: [],
      toolViews: [],
      panelAlias: { prefix: "kanban:", kind: "workspace", title: "Kanban" },
    },
    ...overrides,
  };
}

test("buildPluginCatalog validates manifests, filters spam packages, verifies official scope, and sorts by monthly downloads", async () => {
  const searchPayload = {
    total: 3,
    objects: [
      {
        downloads: { monthly: 450 },
        package: {
          name: "@alice/pi-kanban",
          version: "0.4.2",
          description: "Fallback desc",
          keywords: ["pi-webapp-plugin", "kanban"],
          date: "2026-12-20T00:00:00.000Z",
          publisher: { username: "alice" },
          links: {
            npm: "https://www.npmjs.com/package/@alice/pi-kanban",
            homepage: "javascript:alert(1)",
            repository: "git+https://github.com/alice/pi-kanban.git",
          },
        },
      },
      {
        downloads: { monthly: 1200 },
        package: {
          name: "@chengzhiyi/pi-docs",
          version: "0.1.2",
          description: "Docs workbench",
          keywords: ["pi-webapp-plugin", "docs", "markdown"],
          date: "2026-12-25T00:00:00.000Z",
          publisher: { username: "GitHub Actions" },
          maintainers: [{ username: "chengzhiyi" }],
          links: { npm: "https://www.npmjs.com/package/@chengzhiyi/pi-docs" },
        },
      },
      {
        downloads: { monthly: 99999 },
        package: {
          name: "spam-not-a-plugin",
          version: "1.0.0",
          description: "Tagged with keyword but has no piWebapp manifest",
          keywords: ["pi-webapp-plugin"],
          publisher: { username: "spammer" },
        },
      },
    ],
  };

  const packuments = {
    "@alice/pi-kanban": {
      versions: {
        "0.4.2": {
          name: "@alice/pi-kanban",
          version: "0.4.2",
          keywords: ["pi-webapp-plugin", "kanban"],
          piWebapp: makeV2Manifest(),
        },
        "0.5.0-beta.1": {
          name: "@alice/pi-kanban",
          version: "0.5.0-beta.1",
          piWebapp: makeV2Manifest(),
        },
      },
    },
    "@chengzhiyi/pi-docs": {
      versions: {
        "0.1.2": {
          name: "@chengzhiyi/pi-docs",
          version: "0.1.2",
          keywords: ["pi-webapp-plugin", "docs", "markdown"],
          piWebapp: makeV2Manifest({
            frontend: { document: "./dist/frame.html", controller: "./dist/controller.html" },
            display: { name: "Docs", description: { zh: "协作文档", en: "Collaborative docs" } },
          }),
        },
      },
    },
    "spam-not-a-plugin": {
      versions: {
        "1.0.0": { name: "spam-not-a-plugin", version: "1.0.0" },
      },
    },
  };

  const mockFetch = async url => {
    const u = String(url);
    if (u.includes("/-/v1/search")) {
      return { ok: true, status: 200, json: async () => searchPayload };
    }
    const id = decodeURIComponent(u.slice(u.lastIndexOf("/") + 1));
    if (packuments[id]) {
      return { ok: true, status: 200, json: async () => packuments[id] };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const result = await buildPluginCatalog({ fetchImpl: mockFetch, now: () => "2026-12-26T12:00:00.000Z" });
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.keyword, "pi-webapp-plugin");
  assert.equal(result.total, 2);
  assert.equal(result.skippedCount, 1);
  assert.equal(result.plugins[0].pluginId, "@chengzhiyi/pi-docs");
  assert.equal(result.plugins[0].official, true);
  assert.equal(result.plugins[0].category, "docs");
  assert.equal(result.plugins[0].author, "chengzhiyi");
  assert.equal(result.plugins[0].monthlyDownloads, 1200);
  assert.equal(result.plugins[0].frontendMode, "iframe");

  assert.equal(result.plugins[1].pluginId, "@alice/pi-kanban");
  assert.equal(result.plugins[1].official, false);
  assert.equal(result.plugins[1].version, "0.4.2"); // skips prerelease 0.5.0-beta.1
  assert.equal(result.plugins[1].frontendMode, "declarative");
  assert.equal(result.plugins[1].links.homepage, undefined); // strips javascript: URL
  assert.equal(result.plugins[1].links.repository, "https://github.com/alice/pi-kanban");
});

test("sanitizeHttpsUrl rejects non-https and credentialed URLs, normalizes git+https", () => {
  assert.equal(sanitizeHttpsUrl("git+https://github.com/org/repo.git"), "https://github.com/org/repo");
  assert.equal(sanitizeHttpsUrl("http://example.com"), undefined);
  assert.equal(sanitizeHttpsUrl("javascript:alert(1)"), undefined);
  assert.equal(sanitizeHttpsUrl("https://user:pass@example.com"), undefined);
});

test("deriveCategory classifies design, docs, media3d, devdata, and workflow cleanly", () => {
  assert.equal(deriveCategory({}, ["pi-webapp-plugin", "threejs"], "@x/pi-stage"), "media3d");
  assert.equal(deriveCategory({}, ["pi-webapp-plugin", "spreadsheet"], "@x/pi-calc"), "docs");
  assert.equal(deriveCategory({}, ["pi-webapp-plugin", "whiteboard"], "@x/pi-draw"), "design");
  assert.equal(deriveCategory({}, ["pi-webapp-plugin", "sqlite"], "@x/pi-db"), "devdata");
  assert.equal(deriveCategory({}, ["pi-webapp-plugin"], "@x/pi-misc"), "workflow");
});

test("normalizeCatalogRecord rejects community packages missing display/contribution", () => {
  const item = { package: { name: "@bob/pi-incomplete", version: "1.0.0" } };
  const packument = {
    versions: {
      "1.0.0": {
        name: "@bob/pi-incomplete",
        version: "1.0.0",
        piWebapp: {
          apiVersion: 2,
          hostRange: ">=0.1.60",
          runtimeProtocol: 1,
          backend: { entry: "./dist/runtime.js" },
          frontend: { mode: "declarative" },
          resourcesManifest: "./dist/resources.json",
          dataSchemaVersion: 1,
          supportedDataSchemas: [1],
          capabilities: ["state"],
        },
      },
    },
  };
  assert.equal(normalizeCatalogRecord(item, packument), null);
});
