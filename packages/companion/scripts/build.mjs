import { build } from "esbuild";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";

await rm("dist", { recursive: true, force: true });
await mkdir("dist", { recursive: true });

// 1. Hosted v2 Node runtime (zero runtime npm deps)
await build({
  entryPoints: ["src/runtime/index.ts"],
  outfile: "dist/runtime.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
});

// 2. Self-contained browser overlay & workspace bundle (Three.js + voice controller, 100% offline)
await build({
  entryPoints: ["src/frame/main.ts"],
  outfile: "dist/frame.js",
  bundle: true,
  conditions: ["production"],
  platform: "browser",
  format: "esm",
  target: "es2022",
  minify: true,
});

// 3. Dedicated AudioWorklet processor (same-origin controlled resource, zero inline script)
await build({
  entryPoints: ["src/frame/audio-worklet.ts"],
  outfile: "dist/audio-worklet.js",
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  minify: true,
});

// 4. Lightweight headless controller iframe
await build({
  entryPoints: ["src/frame/controller.ts"],
  outfile: "dist/controller.js",
  bundle: true,
  conditions: ["production"],
  platform: "browser",
  format: "esm",
  target: "es2022",
  minify: true,
});

await cp("src/frame/frame.css", "dist/frame.css");
await cp("src/assets/icon.svg", "dist/icon.svg");
await cp("src/assets/artwork.svg", "dist/artwork.svg");

await writeFile(
  "dist/frame.html",
  '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>3D Companion</title><link rel="stylesheet" href="./frame.css"></head><body><div id="root"></div><script type="module" src="./frame.js"></script></body></html>\n',
);
await writeFile(
  "dist/controller.html",
  '<!doctype html><html><head><meta charset="utf-8"><title>3D Companion controller</title></head><body><script type="module" src="./controller.js"></script></body></html>\n',
);

const MIME = {
  ".js": "text/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".json": "application/json",
  ".svg": "image/svg+xml",
};

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else out.push(full);
  }
  return out;
}

const files = [];
for (const filePath of (await walk("dist")).sort()) {
  const mime = MIME[extname(filePath)];
  if (!mime) throw new Error(`Uncontrolled resource in dist/: ${filePath}`);
  const bytes = await readFile(filePath);
  files.push({
    path: `./${filePath.replace(/\\/g, "/")}`,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    mime,
  });
}

await writeFile("dist/resources.json", `${JSON.stringify({ version: 1, files }, null, 2)}\n`);
const totalKb = (files.reduce((acc, f) => acc + f.bytes, 0) / 1024).toFixed(1);
console.log(`Built @chengzhiyi/pi-companion (${files.length} controlled resources, ${totalKb} KiB total)`);
