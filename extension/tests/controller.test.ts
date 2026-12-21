import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnswerResponse, DetectedQuestion } from '@quickanswer/shared';
import { QuickAnswerController } from '../src/content/controller';
import { isVisibleByStyle } from '../src/content/visibility';
import { storage } from '../src/services/storage';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function okResponse(q: DetectedQuestion, answer = 'Tokyo', confidence = 0.97): AnswerResponse {
  return {
    ok: true,
    fromCache: false,
    result: {
      requestId: q.requestId,
      answer,
      confidence,
      status: 'success',
      language: 'fr',
      choiceIndex: q.choices.indexOf(answer) >= 0 ? q.choices.indexOf(answer) : null,
      choiceIndices: q.choices.indexOf(answer) >= 0 ? [q.choices.indexOf(answer)] : [],
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      cached: false,
      latencyMs: 300,
    },
  };
}

function setup(
  responder: (q: DetectedQuestion) => Promise<AnswerResponse> | AnswerResponse = (q) => okResponse(q),
  overrides: Partial<ConstructorParameters<typeof QuickAnswerController>[0]> = {},
) {
  const requestAnswer = vi.fn(async (q: DetectedQuestion) => responder(q));
  const messaging = {
    requestAnswer,
    cancel: vi.fn(async () => undefined),
    checkHealth: vi.fn(async () => ({
      ok: true as const,
      status: { online: true, status: 'ok' as const, providers: [], checkedAt: Date.now(), latencyMs: 2 },
    })),
    sendFeedback: vi.fn(async () => ({ ok: true as const })),
  };
  const controller = new QuickAnswerController({
    doc: document,
    host: 'quiz.example.com',
    storage,
    messaging,
    isVisible: isVisibleByStyle,
    debounceMs: 20,
    settleMs: 0,
    minGapMs: 0,
    healthIntervalMs: 60_000,
    ...overrides,
  });
  return { controller, requestAnswer, messaging };
}

beforeEach(async () => {
  await storage.upsertSite('quiz.example.com');
});

describe('Contrôleur : détection → réponse automatique', () => {
  it('détecte la question présente, la transmet et affiche la réponse sans intervention', async () => {
    document.body.innerHTML = `
      <div class="quiz"><h2 id="q">Quelle est la capitale du Japon ?</h2>
      <div><button>Kyoto</button><button>Tokyo</button><button>Osaka</button></div></div>`;
    const { controller, requestAnswer } = setup();
    await controller.start();
    await wait(30);

    expect(requestAnswer).toHaveBeenCalledTimes(1);
    const sent = requestAnswer.mock.calls[0]![0];
    expect(sent).toMatchObject({
      question: 'Quelle est la capitale du Japon ?',
      choices: ['Kyoto', 'Tokyo', 'Osaka'],
      language: 'fr',
    });
    const state = controller.store.getState();
    expect(state.phase).toBe('answered');
    expect(state.answer?.answer).toBe('Tokyo');
    expect(state.totalLatencyMs).not.toBeNull();
    controller.destroy();
  });

  it('enchaîne automatiquement les questions successives et ignore les re-rendus identiques', async () => {
    document.body.innerHTML = `<main id="app"><p id="q">Who discovered penicillin?</p><input></main>`;
    const { controller, requestAnswer } = setup((q) => okResponse(q, 'Alexander Fleming'));
    await controller.start();
    await wait(100);
    expect(requestAnswer).toHaveBeenCalledTimes(1);

    // Re-rendu à l'identique (framework) : aucune nouvelle requête.
    document.getElementById('app')!.innerHTML = '<p id="q">Who discovered penicillin?</p><input>';
    await wait(200);
    expect(requestAnswer).toHaveBeenCalledTimes(1);

    // Nouvelle question.
    document.getElementById('q')!.textContent = 'Who painted The Starry Night?';
    await wait(200);
    expect(requestAnswer).toHaveBeenCalledTimes(2);
    expect(requestAnswer.mock.calls[1]![0].question).toBe('Who painted The Starry Night?');
    controller.destroy();
  });

  it('ignore une réponse obsolète arrivée après une nouvelle question', async () => {
    document.body.innerHTML = `<div><p id="q">Quel est le symbole chimique de l'or ?</p><input></div>`;
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const { controller } = setup(async (q) => {
      if (q.question.includes("l'or")) {
        await slow;
        return okResponse(q, 'ANCIENNE');
      }
      return okResponse(q, 'Ag');
    });
    await controller.start();
    await wait(10);
    expect(controller.store.getState().phase).toMatch(/detected|analyzing/);

    document.getElementById('q')!.textContent = "Quel est le symbole chimique de l'argent ?";
    await wait(80);
    release();
    await wait(10);
    expect(controller.store.getState().answer?.answer).toBe('Ag');
    controller.destroy();
  });

  it('passe en "erreur réseau" ou "API indisponible" sans afficher de réponse', async () => {
    document.body.innerHTML = `<div><p>Combien de continents compte la Terre ?</p><input></div>`;
    const { controller } = setup(() => ({
      ok: false,
      error: { code: 'NETWORK_ERROR', message: 'Serveur QuickAnswer injoignable.' },
    }));
    await controller.start();
    await wait(20);
    expect(controller.store.getState().phase).toBe('network_error');
    expect(controller.store.getState().answer).toBeNull();

    // Quotas atteints : l'extension patiente et réessaie calmement (2 fois) avant d'afficher l'erreur.
    const second = setup(() => ({ ok: false, error: { code: 'API_UNAVAILABLE', message: 'Quota atteint.' } }), {
      quotaRetryMs: 30,
    });
    await second.controller.start();
    await wait(20);
    expect(second.controller.store.getState().phase).toBe('analyzing');
    expect(second.controller.store.getState().error).toBeNull();
    await wait(150);
    expect(second.requestAnswer).toHaveBeenCalledTimes(3);
    expect(second.controller.store.getState().phase).toBe('api_unavailable');
    controller.destroy();
    second.controller.destroy();
  });

  it('marque une réponse peu sûre comme incertaine', async () => {
    document.body.innerHTML = `<div><p>Quel est le nom du chien de Tintin ?</p><input></div>`;
    const { controller } = setup((q) => okResponse(q, 'Milou ?', 0.4));
    await controller.start();
    await wait(20);
    expect(controller.store.getState().phase).toBe('uncertain');
    controller.destroy();
  });

  it('ne démarre pas sans démarrage automatique, sauf activation manuelle', async () => {
    await storage.upsertSite('quiz.example.com', { autoStart: false });
    document.body.innerHTML = `<div><p>Quelle est la capitale du Chili ?</p><input></div>`;
    const auto = setup();
    await auto.controller.start(false);
    await wait(20);
    expect(auto.controller.store.getState().phase).toBe('paused');
    expect(auto.requestAnswer).not.toHaveBeenCalled();

    auto.controller.actions.startMonitoring();
    await wait(20);
    expect(auto.requestAnswer).toHaveBeenCalledTimes(1);
    auto.controller.destroy();
  });

  it('s’arrête quand l’extension est désactivée puis reprend à la réactivation', async () => {
    document.body.innerHTML = `<div id="app"><p>Quelle est la capitale de l'Égypte ?</p><input></div>`;
    const { controller, requestAnswer } = setup();
    await controller.start();
    await wait(20);
    await storage.saveSettings({ enabled: false });
    await wait(5);
    expect(controller.store.getState().phase).toBe('disabled');

    document.getElementById('app')!.innerHTML = "<p>Quelle est la capitale du Maroc ?</p><input>";
    await wait(60);
    expect(requestAnswer).toHaveBeenCalledTimes(1);

    await storage.saveSettings({ enabled: true });
    await wait(40);
    expect(requestAnswer).toHaveBeenCalledTimes(2);
    controller.destroy();
  });

  it('réaffiche instantanément la réponse d’une question déjà vue dans la page', async () => {
    document.body.innerHTML = `<div id="app"><p>Quel est le plus long fleuve de France ?</p><input></div>`;
    const { controller, requestAnswer } = setup((q) => okResponse(q, 'La Loire'));
    await controller.start();
    await wait(20);
    const app = document.getElementById('app')!;
    app.innerHTML = '<p>Quel est le plus haut sommet de France ?</p><input>';
    await wait(60);
    // Au-delà de la fenêtre anti-clignotement, la première question revient.
    await wait(1500);
    app.innerHTML = '<p>Quel est le plus long fleuve de France ?</p><input>';
    await wait(60);
    expect(requestAnswer).toHaveBeenCalledTimes(2);
    expect(controller.store.getState()).toMatchObject({ fromCache: true, answer: { answer: 'La Loire' } });
    controller.destroy();
  });
});
