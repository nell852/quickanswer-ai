/**
 * Test de bout en bout dans un vrai navigateur :
 *   Chromium + extension compilée + backend Express réel + page de démo.
 *
 * Seul le fournisseur IA est remplacé par un double déterministe (aucun
 * appel externe, aucune clé nécessaire). Le test vérifie que, sans aucune
 * action de l'utilisateur, chaque nouvelle question de la page est détectée
 * et que sa réponse s'affiche dans le panneau flottant.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, type Worker, chromium, expect, test } from '@playwright/test';
import { createApp } from '../server/src/app';
import type { AiProvider, PromptInput } from '../server/src/services/ai/provider';
import { silentLogger } from '../server/src/utils/logger';
import { testConfig } from '../server/tests/helpers';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION_PATH = resolve(root, 'extension', 'dist');
const EXTENSION_ID = 'ejodhobdanckpjdgjplpdbgbacojjioj';
const SHOTS = resolve(root, 'test-results', 'screenshots');

/** Fournisseur IA de test : connaît les réponses de la page de démo. */
class DemoProvider implements AiProvider {
  readonly name = 'groq' as const;
  readonly model = 'demo-model';
  /** Double de test « multimodal » : reçoit les images comme Gemini. */
  readonly supportsImages = true;
  readonly calls: PromptInput[] = [];
  private readonly answers: Array<[RegExp, string]> = [
    [/capitale de l'Australie/, 'Canberra'],
    [/symbole « O »/, 'Oxygène'],
    [/Nineteen Eighty-Four/, 'George Orwell'],
    [/affiche ce programme/, '6'],
    [/nombres sont premiers/, '2 ; 7'],
    [/ce drapeau/, 'France'],
  ];
  isConfigured() {
    return true;
  }
  async generate(input: PromptInput) {
    this.calls.push(input);
    await new Promise((r) => setTimeout(r, 150));
    const answer = this.answers.find(([re]) => re.test(input.question))?.[1] ?? 'Inconnu';
    const indices = answer
      .split(' ; ')
      .map((a) => input.choices.indexOf(a))
      .filter((i) => i >= 0);
    return {
      answer,
      confidence: 0.97,
      status: 'success' as const,
      language: 'fr',
      choiceIndex: indices[0] ?? null,
      choiceIndices: indices,
    };
  }
}

let server: Server;
let baseUrl: string;
let context: BrowserContext;
let worker: Worker;
const provider = new DemoProvider();

test.beforeAll(async () => {
  const { app } = createApp({
    config: testConfig({ SERVE_DEMO: 'true', AI_PROVIDERS: 'groq', RATE_LIMIT_MAX: '1000', AI_RPM_GROQ: '0' }),
    logger: silentLogger,
    providers: [provider],
    feedbackFile: null,
  });
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', () => r());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1280, height: 820 },
    args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
});

test.afterAll(async () => {
  await context?.close();
  await new Promise<void>((r) => server?.close(() => r()));
});

test('l’extension se charge avec un ID fixe et un service worker actif', async () => {
  expect(worker.url()).toBe(`chrome-extension://${EXTENSION_ID}/service-worker.js`);
});

test('détecte et répond automatiquement aux questions successives de la page', async () => {
  // Configuration équivalente à « Autoriser ce site » dans la popup.
  await worker.evaluate(async (backendUrl) => {
    await chrome.storage.local.set({
      qa_settings: {
        enabled: true,
        theme: 'light',
        panelSize: 'comfortable',
        preferredLanguage: 'auto',
        backendUrl,
        timeoutMs: 10000,
        allowedSites: [{ host: '127.0.0.1', autoStart: true, addedAt: Date.now() }],
      },
    });
  }, baseUrl);
  await expect
    .poll(() => worker.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.matches)))
    .toEqual([['http://127.0.0.1/*']]);

  const page = await context.newPage();
  const started = Date.now();
  await page.goto(`${baseUrl}/demo/`);

  // Le panneau (Shadow DOM) apparaît et la première réponse s'affiche seule.
  const answer = page.locator('quickanswer-ai [data-testid="qa-answer"]');
  await expect(answer).toHaveText('Canberra');
  const firstLatency = Date.now() - started;
  await expect(page.locator('quickanswer-ai [data-testid="qa-question"]')).toHaveText("Quelle est la capitale de l'Australie ?");
  await expect(page.locator('quickanswer-ai [data-correct]')).toContainText('Canberra');
  expect(provider.calls[0]).toMatchObject({
    question: "Quelle est la capitale de l'Australie ?",
    choices: ['Sydney', 'Melbourne', 'Canberra', 'Perth'],
    language: 'fr',
  });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/1-panneau-clair.png` });

  // Question suivante (sans point d'interrogation) : aucune action sur l'extension.
  await page.click('#next');
  await expect(answer).toHaveText('Oxygène');
  expect(provider.calls[1]?.choices).toEqual(['Or', 'Oxygène', 'Osmium']);

  // Question ouverte en anglais.
  await page.click('#next');
  await expect(answer).toHaveText('George Orwell');
  expect(provider.calls[2]?.language).toBe('en');

  // Ni la question cachée ni le bandeau cookies n'ont été envoyés.
  const sent = provider.calls.map((c) => c.question).join(' | ');
  expect(sent).not.toContain('Henri IV');
  expect(sent).not.toContain('cookies');
  expect(provider.calls).toHaveLength(3);

  // Mode sombre appliqué en direct depuis les paramètres.
  await worker.evaluate(async () => {
    const { qa_settings } = await chrome.storage.local.get('qa_settings');
    await chrome.storage.local.set({ qa_settings: { ...qa_settings, theme: 'dark' } });
  });
  await expect(page.locator('quickanswer-ai [data-testid="qa-root"]')).toHaveAttribute('data-theme', 'dark');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/2-panneau-sombre.png` });

  // Réduction en pastille puis réouverture.
  await page.locator('quickanswer-ai button[aria-label="Réduire"]').click();
  await expect(page.locator('quickanswer-ai [data-testid="qa-floating-button"]')).toBeVisible();
  await page.locator('quickanswer-ai [data-testid="qa-floating-button"]').click();
  await expect(page.locator('quickanswer-ai [data-testid="qa-panel"]')).toBeVisible();

  // Historique local.
  const history = await worker.evaluate(async () => (await chrome.storage.local.get('qa_history')).qa_history);
  expect(history).toHaveLength(3);

  console.log(`Première réponse affichée ${firstLatency} ms après l'ouverture de la page (fournisseur simulé à 150 ms).`);
  await page.close();
});

test('la popup affiche l’état du serveur et des fournisseurs', async () => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${EXTENSION_ID}/src/popup/popup.html`);
  await expect(page.getByTestId('qa-backend-status')).toHaveText('Connecté');
  await expect(page.getByText('demo-model')).toBeVisible();
  await expect(page.getByText('127.0.0.1', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 380, height: 900 });
  await page.screenshot({ path: `${SHOTS}/3-popup.png`, fullPage: true });
  await page.close();
});

/** Autorise des hôtes (équivalent popup) et attend l'enregistrement du content script. */
async function allowHosts(hosts: string[]) {
  await worker.evaluate(
    async ({ backendUrl, hosts }) => {
      const { qa_settings } = await chrome.storage.local.get('qa_settings');
      await chrome.storage.local.set({
        qa_settings: {
          ...qa_settings,
          enabled: true,
          theme: 'light',
          backendUrl,
          allowedSites: hosts.map((host) => ({ host, autoStart: true, addedAt: Date.now() })),
        },
      });
    },
    { backendUrl: baseUrl, hosts },
  );
  const expected = hosts.flatMap((h) => [`https://${h}/*`, `http://${h}/*`]).filter((p) => p.startsWith('http://'));
  await expect
    .poll(async () =>
      worker.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).flatMap((s) => s.matches ?? []).sort()),
    )
    .toEqual(expected.sort());
}

test('quiz dans une iframe d’une autre origine : réponse affichée dans le panneau de la page', async () => {
  // Page sur 127.0.0.1, quiz intégré servi par localhost (autre origine).
  await allowHosts(['127.0.0.1', 'localhost']);
  const page = await context.newPage();
  await page.goto(`${baseUrl}/demo/cadre.html`);
  const frame = page.frameLocator('#quiz-frame');

  const answer = page.locator('quickanswer-ai [data-testid="qa-answer"]');
  await expect(answer).toHaveText('Canberra');
  await expect(page.locator('quickanswer-ai [data-testid="qa-question"]')).toHaveText("Quelle est la capitale de l'Australie ?");
  // Aucun panneau concurrent dans l'iframe.
  await expect(frame.locator('quickanswer-ai [data-testid="qa-panel"]')).toHaveCount(0);

  // Question suivante, cliquée DANS l'iframe : le panneau de la page suit.
  await frame.locator('#next').click();
  await expect(answer).toHaveText('Oxygène');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/4-iframe-relais.png` });
  await page.close();
});

test('seule l’iframe est autorisée : le panneau s’affiche dans le cadre intégré', async () => {
  await allowHosts(['localhost']);
  const page = await context.newPage();
  await page.goto(`${baseUrl}/demo/cadre.html`);
  const frame = page.frameLocator('#quiz-frame');
  await expect(frame.locator('quickanswer-ai [data-testid="qa-answer"]')).toHaveText('Canberra');
  // La page elle-même (127.0.0.1, non autorisée) n'est pas lue.
  await expect(page.locator('quickanswer-ai')).toHaveCount(0);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/5-iframe-locale.png` });
  await page.close();
});

/** Centre de la boîte `inner` à l'intérieur de `outer` (halo posé sur la proposition). */
function covers(outer: { x: number; y: number; width: number; height: number }, inner: { x: number; y: number; width: number; height: number }) {
  const cx = inner.x + inner.width / 2;
  const cy = inner.y + inner.height / 2;
  return cx > outer.x && cx < outer.x + outer.width && cy > outer.y && cy < outer.y + outer.height;
}

test('lit le code, les cases à cocher et l’image, puis fait briller la bonne réponse', async () => {
  await allowHosts(['127.0.0.1']);
  const page = await context.newPage();
  const answer = page.locator('quickanswer-ai [data-testid="qa-answer"]');
  const glow = page.locator('quickanswer-ai [data-testid="qa-glow"]');

  // 1. Question dont la réponse dépend du code affiché au-dessus.
  provider.calls.length = 0;
  await page.goto(`${baseUrl}/demo/?q=7`);
  await expect(answer).toHaveText('6');
  expect(provider.calls[0]?.context).toContain('print(len(x) * 2)');
  await expect(glow).toHaveCount(1);
  const good = page.locator('#answers button', { hasText: '6' });
  expect(covers((await glow.boundingBox())!, (await good.boundingBox())!)).toBe(true);
  // Le site n'est pas modifié : aucune classe ni sélection ajoutée.
  await expect(good).not.toHaveClass(/good|bad/);
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/6-halo-code.png` });

  // 2. Plusieurs bonnes réponses : deux cases brillent, aucune n'est cochée.
  await page.click('#next');
  await expect(answer).toHaveText('2 ; 7');
  expect(provider.calls[1]?.multiple).toBe(true);
  await expect(glow).toHaveCount(2);
  await expect(page.locator('quickanswer-ai [data-testid="qa-multiple"]')).toBeVisible();
  expect(await page.locator('#answers input:checked').count()).toBe(0);
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/7-halo-multiple.png` });

  // 3. Question illustrée : l'image est lue et transmise au modèle multimodal.
  await page.click('#next');
  await expect(answer).toHaveText('France');
  const images = provider.calls[2]?.images ?? [];
  expect(images).toHaveLength(1);
  expect(images[0]?.mime).toBe('image/jpeg');
  expect(images[0]?.data.length).toBeGreaterThan(200);
  await expect(page.locator('quickanswer-ai [data-testid="qa-images"]')).toHaveText('1');
  await expect(glow).toHaveCount(1);
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/8-halo-image.png` });
  await page.close();
});
