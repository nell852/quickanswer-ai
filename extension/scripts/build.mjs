/**
 * Build de l'extension : nettoie dist/, puis construit
 *   1. popup + service worker (modules ES),
 *   2. content script (IIFE).
 * Option --watch : reconstruit à chaque modification (rechargez ensuite
 * l'extension depuis chrome://extensions).
 */
import { rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const watch = process.argv.includes('--watch');
const configFile = resolve(root, 'vite.config.ts');

await rm(resolve(root, 'dist'), { recursive: true, force: true });

const watchOptions = watch ? { watch: { clearScreen: false } } : {};

await build({ configFile, root, mode: 'production', build: { ...watchOptions } });
await build({ configFile, root, mode: 'content', build: { ...watchOptions } });

if (watch) {
  console.log('\n[QuickAnswer] Mode watch actif : dist/ est reconstruit à chaque modification.');
  console.log('[QuickAnswer] Pensez à cliquer sur "Recharger" dans chrome://extensions.\n');
} else {
  console.log('\n[QuickAnswer] Extension prête dans extension/dist — chargez ce dossier dans Chrome.\n');
}
