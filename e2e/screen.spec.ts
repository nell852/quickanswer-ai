/**
 * Mode « écran projeté », de bout en bout dans un vrai Chromium :
 *   extension compilée (panneau latéral ouvert dans un onglet)
 *   + capture réelle via getDisplayMedia (onglet de la démo « téléphone »)
 *   + backend Express réel (POST /api/v1/screen).
 *
 * Le sélecteur de partage de Chrome est validé automatiquement par
 * --auto-select-tab-capture-source-by-title (option de test de Chromium).
 * Seule l'IA est remplacée par un double : elle reçoit la vraie capture JPEG.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, type Page, chromium, expect, test } from '@playwright/test';
import { createApp } from '../server/src/app';
import { type ProviderOutput, parseScreenOutput } from '../server/src/services/ai/prompt';
import type { AiProvider, PromptInput } from '../server/src/services/ai/provider';
import { silentLogger } from '../server/src/utils/logger';
import { testConfig } from '../server/tests/helpers';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION_PATH = resolve(root, 'extension', 'dist');
const EXTENSION_ID = 'ejodhobdanckpjdgjplpdbgbacojjioj';
const SHOTS = resolve(root, 'test-results', 'screenshots');
const PHONE_TITLE = 'Démo QuickAnswer — Téléphone projeté';

const READS = {
  canada: {
    question: 'Quelle est la capitale du Canada ?',
    choices: ['Toronto', 'Vancouver', 'Ottawa', 'Montréal'],
    answer: 'Ottawa',
    choiceIndices: [2],
  },
  calcul: { question: 'Combien font 7 × 8 − 6 ?', choices: ['48', '50', '52', '56'], answer: '50', choiceIndices: [1] },
} as const;

/** IA de test multimodale : reçoit la vraie capture, répond la lecture choisie par le test. */
class ScreenDouble implements AiProvider {
  readonly name = 'anthropic' as const;
  readonly model = 'vision-double';
  readonly supportsImages = true;
  readonly calls: PromptInput[] = [];
  current: keyof typeof READS = 'canada';
  isConfigured() {
    return true;
  }
  async generate(input: PromptInput): Promise<ProviderOutput> {
    this.calls.push(input);
    await new Promise((r) => setTimeout(r, 120));
    const read = READS[this.current];
    return parseScreenOutput(
      JSON.stringify({
        lisible: true,
        raison: 'ok',
        multiple: false,
        explication: 'Explication courte.',
        confidence: 0.95,
        status: 'success',
        ...read,
      }),
    )!;
  }
}

let server: Server;
let baseUrl: string;
let context: BrowserContext;
const ai = new ScreenDouble();

test.beforeAll(async () => {
  const { app } = createApp({
    config: testConfig({ SERVE_DEMO: 'true', AI_PROVIDERS: 'anthropic', AI_CONSENSUS: 'false', RATE_LIMIT_MAX: '1000', AI_RPM_ANTHROPIC: '0' }),
    logger: silentLogger,
    providers: [ai],
    feedbackFile: null,
  });
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', () => r());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    viewport: { width: 900, height: 900 },
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      // Correspondance sur une partie du titre ; ASCII seulement (arguments non-ASCII mal transmis sous Windows).
      '--auto-select-tab-capture-source-by-title=phone projet',
    ],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  await worker.evaluate(async (backendUrl) => {
    await chrome.storage.local.set({
      qa_settings: {
        enabled: true,
        theme: 'light',
        panelSize: 'comfortable',
        preferredLanguage: 'auto',
        backendUrl,
        timeoutMs: 10000,
        allowedSites: [],
      },
    });
  }, baseUrl);
});

test.afterAll(async () => {
  await context?.close();
  await new Promise<void>((r) => server?.close(() => r()));
});

async function openPanel(): Promise<Page> {
  const panel = await context.newPage();
  await panel.setViewportSize({ width: 400, height: 900 });
  await panel.goto(`chrome-extension://${EXTENSION_ID}/src/sidepanel/sidepanel.html`);
  await expect(panel.getByTestId('qa-server-status')).toContainText('Serveur local connecté');
  return panel;
}

test('capture l’onglet du téléphone, lit la question et affiche la réponse ; pas d’envoi en double', async () => {
  const phone = await context.newPage();
  await phone.goto(`${baseUrl}/demo/telephone.html?start=0&delay=1&pause=999999`);
  await expect(phone).toHaveTitle(PHONE_TITLE);

  const panel = await openPanel();
  const started = Date.now();
  await panel.getByTestId('qa-start').click();
  await expect(panel.getByTestId('qa-capture-active')).toContainText('Onglet Chrome');

  // Réponse affichée dans le panneau, avec la question et les propositions.
  await expect(panel.getByTestId('qa-answer')).toHaveText('C — Ottawa');
  const firstMs = Date.now() - started;
  await expect(panel.getByTestId('qa-question')).toHaveText(READS.canada.question);
  await expect(panel.locator('[data-correct]')).toContainText('Ottawa');
  await expect(panel.getByTestId('qa-explanation')).toHaveText('Explication courte.');
  await expect(panel.getByTestId('qa-confidence')).toHaveText('Confiance 95 %');

  // La vraie capture est arrivée au serveur : JPEG recadré et réduit.
  const first = ai.calls[0]!;
  expect(first.screen).toBe(true);
  expect(first.images?.[0]?.mime).toBe('image/jpeg');
  const jpeg = Buffer.from(first.images![0]!.data, 'base64');
  expect(jpeg.subarray(0, 2).toString('hex')).toBe('ffd8');
  expect(jpeg.length).toBeLessThan(1_000_000);

  // Écran immobile (seuls le minuteur et la barre défilent) : aucun nouvel envoi.
  const callsAfterFirst = ai.calls.length;
  await panel.waitForTimeout(3500);
  expect(ai.calls.length).toBe(callsAfterFirst);

  // Question suivante sur le téléphone.
  ai.current = 'calcul';
  const switched = Date.now();
  await phone.goto(`${baseUrl}/demo/telephone.html?start=3&delay=1&pause=999999`);
  await expect(panel.getByTestId('qa-answer')).toHaveText('B — 50');
  const secondMs = Date.now() - switched;
  expect(ai.calls.length - callsAfterFirst).toBeLessThanOrEqual(3);

  // Historique et temps moyen.
  await expect(panel.getByTestId('qa-history').locator('li')).toHaveCount(2);
  await expect(panel.getByTestId('qa-average')).toContainText('moyenne');
  await panel.screenshot({ path: resolve(SHOTS, 'screen-mode-panel.png'), fullPage: true });
  console.log(`[mode écran] 1re réponse ${firstMs} ms (sélection de la source comprise), question suivante ${secondMs} ms, ${ai.calls.length} appels IA`);

  // Écran noir (application protégée / écran éteint) : signalé, rien n'est envoyé.
  const before = ai.calls.length;
  await phone.setContent('<title>noir</title><body style="margin:0;background:#000;height:100vh"></body>');
  await expect(panel.getByTestId('qa-watch-state')).toHaveAttribute('data-state', 'black', { timeout: 8000 });
  expect(ai.calls.length).toBe(before);

  await panel.getByTestId('qa-stop').click();
  await expect(panel.getByTestId('qa-start')).toBeVisible();
  await panel.close();
  await phone.close();
});

test('saisie manuelle (application qui bloque la capture) : réponse via /answer', async () => {
  const panel = await openPanel();
  await panel.getByRole('button', { name: /Saisie manuelle/ }).click();
  await panel.getByTestId('qa-manual-input').fill('Quelle est la capitale du Canada ?\nA. Toronto\nB. Ottawa');
  ai.current = 'canada';
  await panel.getByTestId('qa-manual-submit').click();
  // Le double répond « Ottawa » : le serveur retrouve la proposition B.
  await expect(panel.getByTestId('qa-answer')).toContainText('Ottawa');
  await expect(panel.getByTestId('qa-question')).toHaveText('Quelle est la capitale du Canada ?');
  await panel.close();
});
