/**
 * Prise en charge des iframes : une question détectée dans un cadre intégré
 * est confiée au panneau du cadre principal ; à défaut, l'iframe affiche le sien.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnswerResponse, ContentCommand, DetectedQuestion, FrameQuestion } from '@quickanswer/shared';
import { AnswerCache } from '../src/background/answer-cache';
import { CONTENT_SCRIPT_ID, syncContentScripts } from '../src/background/content-scripts';
import { createMessageHandler } from '../src/background/message-handler';
import { QuickAnswerController } from '../src/content/controller';
import { isVisibleByStyle } from '../src/content/visibility';
import { storage } from '../src/services/storage';
import type { ChromeMock } from './chrome-mock';

const EXT_ID = 'testextensionid';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const chromeMock = () => (globalThis as unknown as { chrome: ChromeMock }).chrome;

const frameSender = (frameId: number, url = 'https://quiz.example.com/embed'): chrome.runtime.MessageSender => ({
  id: EXT_ID,
  tab: { id: 7 } as chrome.tabs.Tab,
  frameId,
  url,
});

function makeHandler(sendToFrame: (tabId: number, frameId: number, m: ContentCommand) => Promise<unknown>) {
  return createMessageHandler({
    extensionId: EXT_ID,
    getSettings: () => storage.getSettings(),
    addHistory: async () => undefined,
    syncScripts: async () => undefined,
    cache: new AnswerCache(chrome.storage.session),
    sendToFrame,
    api: {} as never,
  });
}

const frameQuestion: FrameQuestion = { question: 'Quelle est la capitale du Japon ?', choices: ['Kyoto', 'Tokyo'] };

function okResponse(q: DetectedQuestion): AnswerResponse {
  return {
    ok: true,
    fromCache: false,
    result: {
      requestId: q.requestId,
      answer: 'Tokyo',
      confidence: 0.97,
      status: 'success',
      language: 'fr',
      choiceIndex: 1,
      choiceIndices: [1],
      provider: 'groq',
      model: 'test',
      cached: false,
      latencyMs: 100,
    },
  };
}

function makeController(relay?: (q: FrameQuestion) => Promise<boolean>) {
  const requestAnswer = vi.fn(async (q: DetectedQuestion) => okResponse(q));
  const controller = new QuickAnswerController({
    doc: document,
    host: 'quiz.example.com',
    storage,
    messaging: {
      requestAnswer,
      cancel: vi.fn(async () => undefined),
      checkHealth: vi.fn(async () => null),
      sendFeedback: vi.fn(async () => ({ ok: true as const })),
    },
    isVisible: isVisibleByStyle,
    relay,
    debounceMs: 20,
    settleMs: 0,
    minGapMs: 0,
    healthIntervalMs: 60_000,
  });
  return { controller, requestAnswer };
}

const QUIZ = `<div class="quiz"><h2>Quelle est la capitale du Japon ?</h2>
  <div><button>Kyoto</button><button>Tokyo</button><button>Osaka</button></div></div>`;

beforeEach(async () => {
  await storage.upsertSite('quiz.example.com');
});

describe('15. Iframes : service worker', () => {
  it('relaie la question d’une iframe vers le cadre principal (frameId 0) avec l’hôte du cadre', async () => {
    const sendToFrame = vi.fn(async () => ({ ok: true }));
    const res = await makeHandler(sendToFrame).handle({ type: 'QA_FRAME_QUESTION', payload: frameQuestion }, frameSender(3));
    expect(res).toEqual({ ok: true, relayed: true });
    expect(sendToFrame).toHaveBeenCalledWith(7, 0, {
      type: 'QA_RELAYED_QUESTION',
      payload: { ...frameQuestion, frameHost: 'quiz.example.com', frameId: 3 },
    });
  });

  it('signale l’absence de cadre principal actif (pas de content script) sans erreur', async () => {
    const sendToFrame = vi.fn(async () => {
      throw new Error('Could not establish connection. Receiving end does not exist.');
    });
    const handler = makeHandler(sendToFrame);
    expect(await handler.handle({ type: 'QA_FRAME_QUESTION', payload: frameQuestion }, frameSender(3))).toEqual({ ok: true, relayed: false });
    // Le cadre principal lui-même ne relaie jamais.
    expect(await handler.handle({ type: 'QA_FRAME_QUESTION', payload: frameQuestion }, frameSender(0))).toEqual({ ok: true, relayed: false });
  });

  it('refuse le relais depuis une iframe d’un site non autorisé et les messages invalides', async () => {
    const sendToFrame = vi.fn(async () => ({ ok: true }));
    const handler = makeHandler(sendToFrame);
    const res = await handler.handle(
      { type: 'QA_FRAME_QUESTION', payload: frameQuestion },
      frameSender(3, 'https://ads.tracker.example/frame'),
    );
    expect(res).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    const bad = await handler.handle({ type: 'QA_FRAME_QUESTION', payload: { question: 'x'.repeat(2000), choices: [] } }, frameSender(3));
    expect(bad).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    expect(sendToFrame).not.toHaveBeenCalled();
  });

  it('enregistre le content script dans toutes les frames des sites autorisés', async () => {
    await storage.upsertSite('localhost');
    await syncContentScripts(await storage.getSettings());
    expect(chromeMock().scripting.registered.get(CONTENT_SCRIPT_ID)?.allFrames).toBe(true);
  });
});

describe('15. Iframes : content script', () => {
  it('dans une iframe, confie la question au cadre principal sans afficher de panneau ni appeler l’IA', async () => {
    document.body.innerHTML = QUIZ;
    const relay = vi.fn(async () => true);
    const { controller, requestAnswer } = makeController(relay);
    await controller.start();
    await wait(30);
    expect(relay).toHaveBeenCalledWith({
      question: 'Quelle est la capitale du Japon ?',
      choices: ['Kyoto', 'Tokyo', 'Osaka'],
      key: expect.stringMatching(/^[a-f0-9]{6,64}$/),
    });
    expect(requestAnswer).not.toHaveBeenCalled();
    expect(controller.relaying).toBe(true);
    expect(controller.store.getState().visible).toBe(false);
    controller.show(); // commande de la popup : reste invisible, le cadre principal répond
    expect(controller.store.getState().visible).toBe(false);
    controller.destroy();
  });

  it('sans cadre principal disponible, bascule sur un panneau dans l’iframe', async () => {
    document.body.innerHTML = QUIZ;
    const { controller, requestAnswer } = makeController(async () => false);
    await controller.start();
    await wait(40);
    expect(controller.relaying).toBe(false);
    expect(requestAnswer).toHaveBeenCalledTimes(1);
    expect(controller.store.getState()).toMatchObject({ visible: true, phase: 'answered' });
    controller.destroy();
  });

  it('dans le cadre principal, traite la question relayée et l’affiche dans le panneau', async () => {
    document.body.innerHTML = '<main><p>Bienvenue sur la plateforme</p></main>';
    const { controller, requestAnswer } = makeController();
    await controller.start();
    await wait(30);
    expect(controller.receiveRelayed(frameQuestion)).toBe(true);
    await wait(10);
    expect(requestAnswer).toHaveBeenCalledTimes(1);
    expect(requestAnswer.mock.calls[0]![0]).toMatchObject({ ...frameQuestion, language: 'fr' });
    expect(controller.store.getState()).toMatchObject({ visible: true, phase: 'answered' });
    // Même question relayée à nouveau (re-rendu de l'iframe) : pas de nouvel appel.
    controller.receiveRelayed(frameQuestion);
    await wait(10);
    expect(requestAnswer).toHaveBeenCalledTimes(1);
    controller.destroy();
  });

  it('en pause, accepte la question relayée sans la traiter (pas de panneau concurrent dans l’iframe)', async () => {
    document.body.innerHTML = '<main></main>';
    const { controller, requestAnswer } = makeController();
    await controller.start();
    controller.actions.stopMonitoring();
    expect(controller.receiveRelayed(frameQuestion)).toBe(true);
    await wait(10);
    expect(requestAnswer).not.toHaveBeenCalled();
    controller.destroy();
  });
});
