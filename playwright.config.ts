import { defineConfig } from '@playwright/test';

/**
 * Tests de bout en bout : Chromium (Playwright) charge l'extension compilée
 * (extension/dist) et visite la page de démonstration servie par le backend.
 * Lancement : npm run test:e2e (compile l'extension au préalable).
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  outputDir: './test-results',
});
