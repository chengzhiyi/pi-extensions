import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

/**
 * Fail-closed CSP adapter for @blocknote/core's Placeholder extension under pi-webapp's
 * strict HOSTED_FRAME_CSP (`style-src 'self'; style-src-attr 'unsafe-inline'`).
 * Instead of appending a runtime `<style>` tag to document.head, it writes CSS custom properties
 * (`--bn-ph-*`) directly onto the editor DOM element, consumed by static rules in `frame.css`.
 */
const PLACEHOLDER_STYLE_NEEDLE = `let i = document.createElement("style"), a = e._tiptapEditor.options.injectNonce;
				a && i.setAttribute("nonce", a), t.root instanceof window.ShadowRoot ? t.root.append(i) : t.root.head.appendChild(i);
				let o = i.sheet, s = (e = "") => \`.\${r} .bn-block-content\${e}:has(.ProseMirror-trailingBreak:only-child):after\`;
				try {
					let { default: e, emptyDocument: t, ...r } = n || {};
					for (let [e, t] of Object.entries(r)) {
						let n = \`[data-content-type="\${e}"]\`;
						o.insertRule(\`\${s(n)} { content: \${JSON.stringify(t)}; }\`);
					}
					o.insertRule(\`\${s("[data-is-only-empty-block]")} { content: \${JSON.stringify(t)}; }\`), o.insertRule(\`\${s("[data-is-empty-and-focused]")} { content: \${JSON.stringify(e)}; }\`);
				} catch (e) {
					console.warn("Failed to insert placeholder CSS rule - this is likely due to the browser not supporting certain CSS pseudo-element selectors (:has, :only-child:, or :before)", e);
				}
				return { destroy: () => {
					i.remove();
				} };`;

const PLACEHOLDER_STYLE_REPLACEMENT = `let styleTarget = t.dom && t.dom.style;
				if (styleTarget) {
					let { default: defPh, emptyDocument: emptyPh, ...restPh } = n || {};
					if (typeof defPh === "string") styleTarget.setProperty("--bn-ph-default", JSON.stringify(defPh));
					if (typeof emptyPh === "string") styleTarget.setProperty("--bn-ph-empty-document", JSON.stringify(emptyPh));
					for (let [k, v] of Object.entries(restPh)) {
						if (typeof v === "string") styleTarget.setProperty("--bn-ph-" + k.replace(/[^a-zA-Z0-9_-]/g, ""), JSON.stringify(v));
					}
				}
				return { destroy: () => {} };`;

function blocknoteCspAdapter() {
  let patched = false;
  return {
    name: 'docs-blocknote-csp-adapter',
    enforce: 'pre',
    transform(code, id) {
      if (/@blocknote[\\/]core[\\/]dist[\\/]extensions-.*\.js$/.test(id) && code.includes('blocknote-placeholder')) {
        if (code.split(PLACEHOLDER_STYLE_NEEDLE).length !== 2) {
          this.error('@blocknote/core Placeholder style injection changed; review CSP adapter');
        }
        patched = true;
        return {
          code: code.replace(PLACEHOLDER_STYLE_NEEDLE, PLACEHOLDER_STYLE_REPLACEMENT),
          map: null,
        };
      }
      return null;
    },
    buildEnd(err) {
      if (!err && !patched) {
        this.error('CSP adapter for @blocknote/core Placeholder did not run');
      }
    },
  };
}

function trimUnusedEmojiLocales() {
  let trimmed = false;
  return {
    name: 'docs-trim-unused-emoji-locales',
    enforce: 'pre',
    transform(code, id) {
      if (/@blocknote[\\/]core[\\/]dist[\\/]emoji-data\.js$/.test(id)) {
        const enMatch = /en:\s*\(\)\s*=>\s*import\("(\.\/en-[^"]+\.js)"\)/.exec(code);
        if (!enMatch) {
          this.error('@blocknote/core emoji-data.js format changed; review locale trimmer');
        }
        const enChunk = enMatch[1];
        const next = code.replace(
          /^\t(?:"?([a-z-]+)"?):\s*\(\)\s*=>\s*import\("\.\/[^"]+\.js"\)(,?)$/gm,
          (line, lang, comma) => {
            if (lang === 'en' || lang === 'zh') return line;
            return `\t${lang.includes('-') ? `"${lang}"` : lang}: () => import("${enChunk}")${comma}`;
          },
        );
        trimmed = next !== code;
        return { code: next, map: null };
      }
      return null;
    },
    buildEnd(err) {
      if (!err && !trimmed) {
        this.error('Unused emoji locale trimmer did not run');
      }
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL('./src/frame/', import.meta.url)),
  base: './',
  plugins: [blocknoteCspAdapter(), trimUnusedEmojiLocales()],
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  build: {
    outDir: fileURLToPath(new URL('./dist/', import.meta.url)),
    emptyOutDir: false,
    assetsInlineLimit: 0,
    target: 'es2022',
    modulePreload: { polyfill: false },
    sourcemap: false,
    rollupOptions: {
      input: {
        frame: fileURLToPath(new URL('./src/frame/frame.html', import.meta.url)),
      },
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
