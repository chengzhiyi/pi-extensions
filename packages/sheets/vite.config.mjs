import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

/**
 * Exact-source-match CSP adapters for upstream UI libraries under pi-webapp's HOSTED_FRAME_CSP
 * (`style-src 'self'; style-src-attr 'unsafe-inline'`, which blocks runtime `<style>` tags).
 *
 * 1. @univerjs/ui ThemeService: applies generated `:root` CSS variables directly via
 *    `document.documentElement.style.setProperty(...)` instead of injecting `<style id="univer-theme">`.
 * 2. @univerjs/ui FormatPainterController: extracts its static cursor CSS into the bundled static
 *    CSS asset instead of appending a runtime `<style>` element.
 * 3. sonner: extracts its static toast CSS into the bundled static CSS asset and makes
 *    `__insertCSS` a no-op.
 *
 * Every patch uses exact string matching and fails closed on upstream drift.
 */
const FORMAT_PAINTER_NEEDLE =
  'const cursorStyle = document.createElement("style");\n\t\tcursorStyle.textContent = FORMAT_PAINTER_CURSOR_CSS;\n\t\tdocument.head.appendChild(cursorStyle);\n\t\tthis.disposeWithMe({ dispose: () => cursorStyle.remove() });';

const THEME_SERVICE_NEEDLE =
  'const cssVariables = generateCSSVariables(theme);\n\t\tconst existingStyleElement = document.getElementById(this._styleSheetId);\n\t\tif (existingStyleElement) existingStyleElement.remove();\n\t\tconst styleElement = document.createElement("style");\n\t\tstyleElement.setAttribute("id", this._styleSheetId);\n\t\tstyleElement.textContent = `:root {\\n${cssVariables}\\n}`;\n\t\tdocument.head.appendChild(styleElement);';

const THEME_SERVICE_REPLACEMENT = `const cssVariables = generateCSSVariables(theme);
		const rootStyle = document.documentElement.style;
		if (this._appliedCssVarNames) {
			for (const name of this._appliedCssVarNames) rootStyle.removeProperty(name);
		}
		this._appliedCssVarNames = [];
		for (const line of cssVariables.split("\\n")) {
			const idx = line.indexOf(":");
			if (idx === -1) continue;
			const prop = line.slice(0, idx).trim();
			const val = line.slice(idx + 1).trim().replace(/;$/, "");
			if (prop.startsWith("--")) {
				rootStyle.setProperty(prop, val);
				this._appliedCssVarNames.push(prop);
			}
		}`;

const SONNER_NEEDLE =
  "function __insertCSS(code) {\n  if (!code || typeof document == 'undefined') return\n  let head = document.head || document.getElementsByTagName('head')[0]\n  let style = document.createElement('style')\n  style.type = 'text/css'\n  head.appendChild(style)\n  ;style.styleSheet ? (style.styleSheet.cssText = code) : style.appendChild(document.createTextNode(code))\n}";

function univerCspStyleAdapter() {
  const extractedCss = [];
  let patchedUi = false;
  let patchedSonner = false;

  return {
    name: 'sheets-csp-style-adapter',
    enforce: 'pre',
    transform(code, id) {
      if (/@univerjs[\\/]ui[\\/]lib[\\/]es[\\/]index\.js$/.test(id)) {
        if (code.split(FORMAT_PAINTER_NEEDLE).length !== 2) {
          this.error('@univerjs/ui FormatPainterController changed; review CSP style adapter');
        }
        if (code.split(THEME_SERVICE_NEEDLE).length !== 2) {
          this.error('@univerjs/ui ThemeService changed; review CSP style adapter');
        }
        const fpMatch = /const FORMAT_PAINTER_CURSOR_CSS = `([\s\S]*?)`;/.exec(code);
        if (!fpMatch) {
          this.error('@univerjs/ui FORMAT_PAINTER_CURSOR_CSS constant not found');
        }
        extractedCss.push(fpMatch[1]);
        patchedUi = true;
        const next = code
          .replace(FORMAT_PAINTER_NEEDLE, '/* Format painter cursor CSS bundled statically for CSP */')
          .replace(THEME_SERVICE_NEEDLE, THEME_SERVICE_REPLACEMENT);
        return { code: next, map: null };
      }

      if (/sonner[\\/]dist[\\/]index\.mjs$/.test(id)) {
        if (code.split(SONNER_NEEDLE).length !== 2) {
          this.error('sonner __insertCSS changed; review CSP style adapter');
        }
        for (const m of code.matchAll(/__insertCSS\(("(?:[^"\\]|\\.)*")\)/g)) {
          extractedCss.push(JSON.parse(m[1]));
        }
        patchedSonner = true;
        return {
          code: code.replace(SONNER_NEEDLE, 'function __insertCSS() {}'),
          map: null,
        };
      }

      return null;
    },
    generateBundle(_, bundle) {
      if (!patchedUi) {
        this.error('CSP adapter for @univerjs/ui did not run');
      }
      if (!patchedSonner) {
        this.error('CSP adapter for sonner did not run');
      }
      const cssAsset = Object.values(bundle).find(
        (item) => item.type === 'asset' && item.fileName.endsWith('.css'),
      );
      if (!cssAsset || typeof cssAsset.source !== 'string') {
        this.error('Expected bundled CSS asset to append extracted static styles');
      }
      cssAsset.source = `${cssAsset.source}\n/* Extracted static CSS for strict HOSTED_FRAME_CSP */\n${extractedCss.join('\n')}\n`;
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL('./src/frame/', import.meta.url)),
  base: './',
  plugins: [univerCspStyleAdapter()],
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
  worker: {
    format: 'es',
  },
});
