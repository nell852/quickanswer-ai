import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { type Plugin, defineConfig } from 'vite';

const root = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { version: string };

const FONT_FILE = 'inter-latin-wght-normal.woff2';

function findFont(): string {
  const candidates = [
    resolve(root, 'node_modules/@fontsource-variable/inter/files', FONT_FILE),
    resolve(root, '../node_modules/@fontsource-variable/inter/files', FONT_FILE),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error(`Police Inter introuvable (${FONT_FILE}). Lancez "npm install".`);
  return found;
}

/**
 * Copie manifest.json (version synchronisée avec package.json) et la police
 * Inter (chargée par le content script dans le Shadow DOM) dans dist/.
 */
function extensionAssets(): Plugin {
  return {
    name: 'quickanswer-extension-assets',
    apply: 'build',
    generateBundle() {
      const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
      manifest.version = pkg.version;
      this.emitFile({ type: 'asset', fileName: 'manifest.json', source: JSON.stringify(manifest, null, 2) });
      this.emitFile({ type: 'asset', fileName: `fonts/${FONT_FILE}`, source: readFileSync(findFont()) });
    },
  };
}

/**
 * Deux builds complémentaires dans le même dossier dist/ :
 *  - mode par défaut : popup et panneau latéral (HTML) + service worker (module ES) ;
 *  - mode "content"   : content script au format IIFE (les content scripts
 *    Manifest V3 ne peuvent pas être des modules ES).
 * Le script scripts/build.mjs enchaîne les deux.
 */
export default defineConfig(({ mode }) => {
  const shared = {
    root,
    plugins: [react()],
    define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  };

  if (mode === 'content') {
    return {
      ...shared,
      publicDir: false as const,
      define: {
        ...shared.define,
        // Le mode "lib" ne remplace pas process.env.NODE_ENV (requis par React).
        'process.env.NODE_ENV': JSON.stringify('production'),
      },
      build: {
        outDir: 'dist',
        emptyOutDir: false,
        target: 'chrome116',
        minify: true,
        reportCompressedSize: false,
        lib: {
          entry: resolve(root, 'src/content/content-script.tsx'),
          formats: ['iife' as const],
          name: 'QuickAnswerContent',
          fileName: () => 'content-script.js',
        },
        rollupOptions: { output: { inlineDynamicImports: true } },
      },
    };
  }

  return {
    ...shared,
    publicDir: 'public',
    plugins: [...shared.plugins, extensionAssets()],
    build: {
      outDir: 'dist',
      emptyOutDir: false,
      target: 'chrome116',
      modulePreload: { polyfill: false },
      reportCompressedSize: false,
      rollupOptions: {
        input: {
          popup: resolve(root, 'src/popup/popup.html'),
          sidepanel: resolve(root, 'src/sidepanel/sidepanel.html'),
          'service-worker': resolve(root, 'src/background/service-worker.ts'),
        },
        output: {
          entryFileNames: (chunk) =>
            chunk.name === 'service-worker' ? 'service-worker.js' : 'assets/[name]-[hash].js',
          chunkFileNames: 'assets/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash][extname]',
        },
      },
    },
  };
});
