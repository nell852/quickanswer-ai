import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnswerRequest, AnswerResult, DetectedQuestion } from '@quickanswer/shared';
import { AnswerCache } from '../src/background/answer-cache';
import { CONTENT_SCRIPT_ID, createScriptSyncQueue, syncContentScripts } from '../src/background/content-scripts';
import { createMessageHandler } from '../src/background/message-handler';
import { ApiClientError } from '../src/services/api-client';
import { messaging } from '../src/services/messaging';
import { originPatternsFor, storage } from '../src/services/storage';
import type { ChromeMock } from './chrome-mock';

const EXT_ID = 'testextensionid';
const chromeMock = () => (globalThis as unknown as { chrome: ChromeMock }).chrome;

const question = (over: Partial<DetectedQuestion> = {}): DetectedQuestion => ({
  requestId: 'qa_req_1',
  hash: 'abcdef123456',
  question: 'Quelle est la capitale du Japon ?',
  choices: ['Kyoto', 'Tokyo', 'Osaka'],
  language: 'fr',
  detectedAt: 1,
  ...over,
});

const result = (req: AnswerRequest, over: Partial<AnswerResult> = {}): AnswerResult => ({
  requestId: req.requestId,
  answer: 'Tokyo',
  confidence: 0.98,
  status: 'success',
  language: 'fr',
  choiceIndex: 1,
  choiceIndices: [1],
  provider: 'groq',
  model: 'llama-3.3-70b-versatile',
  cached: false,
  latencyMs: 420,
  ...over,
});

const tabSender = (tabId = 7, url = 'https://quiz.example.com/play'): chrome.runtime.MessageSender => ({
  id: EXT_ID,
  tab: { id: tabId } as chrome.tabs.Tab,
  url,
});

function makeHandler(api: Partial<Parameters<typeof createMessageHandler>[0]['api']> = {}) {
  const requestAnswer = vi.fn(async (_url: string, body: AnswerRequest) => result(body));
  const fullApi = {
    requestAnswer,
    checkHealth: vi.fn(async () => ({ online: true, status: 'ok' as const, providers: [], checkedAt: Date.now(), latencyMs: 3 })),
    sendFeedback: vi.fn(async () => undefined),
    ...api,
  };
  const handler = createMessageHandler({
    extensionId: EXT_ID,
    getSettings: () => storage.getSettings(),
    addHistory: (e) => storage.addHistory(e),
    syncScripts: async () => undefined,
    cache: new AnswerCache(chrome.storage.session),
    api: fullApi as never,
  });
  return { handler, api: fullApi };
}

beforeEach(async () => {
  await storage.upsertSite('quiz.example.com');
});

describe('7. Communication content script ↔ service worker', () => {
  it('achemine une question via chrome.runtime.sendMessage jusqu’au backend et renvoie la réponse', async () => {
    const { handler, api } = makeHandler();
    // Relie la messagerie réelle du content script au gestionnaire du service worker.
    chromeMock().runtime.sendMessage.mockImplementation((msg: unknown) => handler.handle(msg, tabSender()));

    const res = await messaging.requestAnswer(question());
    expect(res).toMatchObject({ ok: true, fromCache: false, result: { answer: 'Tokyo', choiceIndex: 1 } });
    expect(api.requestAnswer).toHaveBeenCalledWith(
      'http://localhost:3000',
      { requestId: 'qa_req_1', question: 'Quelle est la capitale du Japon ?', choices: ['Kyoto', 'Tokyo', 'Osaka'], language: 'fr' },
      expect.objectContaining({ timeoutMs: 12000 }),
    );
    // Historique enregistré localement.
    const history = await storage.getHistory();
    expect(history[0]).toMatchObject({ answer: 'Tokyo', host: 'quiz.example.com' });
  });

  it('sert une question déjà traitée depuis le cache, sans appel réseau', async () => {
    const { handler, api } = makeHandler();
    await handler.handle({ type: 'QA_ANSWER', payload: question() }, tabSender());
    const second = await handler.handle({ type: 'QA_ANSWER', payload: question({ requestId: 'qa_req_2' }) }, tabSender());
    expect(second).toMatchObject({ ok: true, fromCache: true, result: { requestId: 'qa_req_2', answer: 'Tokyo' } });
    expect(api.requestAnswer).toHaveBeenCalledTimes(1);
  });

  it('annule la requête obsolète quand une nouvelle question arrive sur le même onglet', async () => {
    const signals: AbortSignal[] = [];
    const { handler } = makeHandler({
      requestAnswer: vi.fn(async (_u: string, body: AnswerRequest, opts: { signal?: AbortSignal }) => {
        signals.push(opts.signal!);
        if (body.requestId === 'qa_old') {
          await new Promise((_, reject) =>
            opts.signal!.addEventListener('abort', () => reject(new ApiClientError('CANCELLED', 'annulée'))),
          );
        }
        return result(body);
      }) as never,
    });
    const old = handler.handle({ type: 'QA_ANSWER', payload: question({ requestId: 'qa_old', hash: 'aaaaaa111111' }) }, tabSender());
    await new Promise((r) => setTimeout(r, 10));
    const fresh = await handler.handle({ type: 'QA_ANSWER', payload: question({ requestId: 'qa_new', hash: 'bbbbbb222222' }) }, tabSender());
    expect(await old).toMatchObject({ ok: false, error: { code: 'CANCELLED' } });
    expect(fresh).toMatchObject({ ok: true, result: { requestId: 'qa_new' } });
    expect(signals[0]!.aborted).toBe(true);
    expect(handler.inflightCount).toBe(0);
  });

  it('refuse les expéditeurs étrangers, les messages invalides et les sites non autorisés', async () => {
    const { handler, api } = makeHandler();
    expect(await handler.handle({ type: 'QA_ANSWER', payload: question() }, { ...tabSender(), id: 'autre-extension' })).toMatchObject({
      ok: false,
      error: { code: 'FORBIDDEN' },
    });
    expect(await handler.handle({ type: 'QA_ANSWER', payload: { question: 'x' } }, tabSender())).toMatchObject({
      ok: false,
      error: { code: 'BAD_REQUEST' },
    });
    expect(await handler.handle({ type: 'QA_EVAL', code: 'alert(1)' }, tabSender())).toMatchObject({ ok: false });
    expect(
      await handler.handle({ type: 'QA_ANSWER', payload: question() }, tabSender(7, 'https://evil.example/')),
    ).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    expect(api.requestAnswer).not.toHaveBeenCalled();
  });

  it('respecte l’interrupteur global', async () => {
    await storage.saveSettings({ enabled: false });
    const { handler } = makeHandler();
    expect(await handler.handle({ type: 'QA_ANSWER', payload: question() }, tabSender())).toMatchObject({
      ok: false,
      error: { code: 'DISABLED' },
    });
  });

  it('relaie les erreurs du backend sans inventer de réponse (10)', async () => {
    const { handler } = makeHandler({
      requestAnswer: vi.fn(async () => {
        throw new ApiClientError('API_UNAVAILABLE', 'Les fournisseurs IA sont temporairement indisponibles.', 503);
      }) as never,
    });
    const res = await handler.handle({ type: 'QA_ANSWER', payload: question() }, tabSender());
    expect(res).toEqual({
      ok: false,
      error: { code: 'API_UNAVAILABLE', message: 'Les fournisseurs IA sont temporairement indisponibles.' },
    });
    expect(await storage.getHistory()).toEqual([]);
  });

  it('met en cache l’état de santé quelques secondes', async () => {
    const { handler, api } = makeHandler();
    await handler.handle({ type: 'QA_HEALTH' }, { id: EXT_ID });
    await handler.handle({ type: 'QA_HEALTH' }, { id: EXT_ID });
    expect(api.checkHealth).toHaveBeenCalledTimes(1);
  });

  it('réessaie si le service worker est en train de redémarrer', async () => {
    const { handler } = makeHandler();
    let calls = 0;
    chromeMock().runtime.sendMessage.mockImplementation(async (msg: unknown) => {
      calls++;
      if (calls === 1) throw new Error('Could not establish connection. Receiving end does not exist.');
      return handler.handle(msg, tabSender());
    });
    const res = await messaging.requestAnswer(question());
    expect(res.ok).toBe(true);
    expect(calls).toBe(2);
  });

  it('signale un contexte invalidé (extension rechargée)', async () => {
    chromeMock().runtime.id = undefined;
    const res = await messaging.requestAnswer(question());
    expect(res).toMatchObject({ ok: false, error: { code: 'CONTEXT_INVALIDATED' } });
  });
});

describe('14. Redémarrage du service worker', () => {
  it('retrouve le cache des réponses après redémarrage (chrome.storage.session)', async () => {
    const first = makeHandler();
    await first.handler.handle({ type: 'QA_ANSWER', payload: question() }, tabSender());

    // Nouveau worker : nouvelle instance, mémoire vide, même stockage de session.
    const restarted = makeHandler();
    const res = await restarted.handler.handle({ type: 'QA_ANSWER', payload: question({ requestId: 'qa_after' }) }, tabSender());
    expect(res).toMatchObject({ ok: true, fromCache: true, result: { answer: 'Tokyo', requestId: 'qa_after' } });
    expect(restarted.api.requestAnswer).not.toHaveBeenCalled();
  });

  it('ré-enregistre le content script pour les seuls sites autorisés et accordés', async () => {
    await storage.upsertSite('localhost');
    const matches = await syncContentScripts(await storage.getSettings());
    // quiz.example.com n'a pas de permission accordée : il est exclu.
    expect(matches).toEqual(['http://localhost/*']);
    expect(chromeMock().scripting.registered.get(CONTENT_SCRIPT_ID)?.matches).toEqual(['http://localhost/*']);

    // Permission accordée ensuite (popup) : mise à jour sans doublon.
    await chrome.permissions.request({ origins: originPatternsFor('quiz.example.com') });
    const sync = createScriptSyncQueue(() => storage.getSettings());
    await Promise.all([sync(), sync()]);
    expect(chromeMock().scripting.registered.get(CONTENT_SCRIPT_ID)?.matches).toEqual([
      'https://quiz.example.com/*',
      'http://quiz.example.com/*',
      'http://localhost/*',
    ]);

    // Régression : Chrome refuse « *://hôte/* » (non inclus dans une seule entrée du manifest).
    await expect(chrome.permissions.request({ origins: ['*://quiz.example.com/*'] })).rejects.toThrow(
      'Only permissions specified in the manifest may be requested.',
    );

    // Extension désactivée : plus aucun script enregistré.
    await storage.saveSettings({ enabled: false });
    expect(await syncContentScripts(await storage.getSettings())).toEqual([]);
    expect(chromeMock().scripting.registered.size).toBe(0);
  });
});
