// @vitest-environment node
/**
 * 8. Communication extension ↔ backend : le client HTTP de l'extension
 * dialogue avec le VRAI serveur Express (routes, validation, CORS, erreurs),
 * démarré sur un port local. Seul le fournisseur IA est remplacé par un
 * double de test (aucun appel externe).
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../server/src/app';
import { silentLogger } from '../../server/src/utils/logger';
import { FakeProvider, quotaError, testConfig } from '../../server/tests/helpers';
import { ApiClientError, checkHealth, requestAnswer } from '../src/services/api-client';

let server: Server;
let baseUrl: string;
const groq = new FakeProvider('groq', {
  answer: 'Océan Pacifique',
  confidence: 0.99,
  status: 'success',
  language: 'fr',
  choiceIndex: 1,
});
const gemini = new FakeProvider('gemini');

beforeAll(async () => {
  const { app } = createApp({
    config: testConfig({ RATE_LIMIT_MAX: '1000' }),
    logger: silentLogger,
    providers: [groq, gemini],
    feedbackFile: null,
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const body = {
  requestId: 'qa_it_1',
  question: 'Quel est le plus grand océan du monde ?',
  choices: ['Océan Atlantique', 'Océan Pacifique', 'Océan Indien'],
  language: 'fr',
};

describe('8. Extension ↔ backend (HTTP réel)', () => {
  it('obtient une réponse validée', async () => {
    const res = await requestAnswer(baseUrl, body, { timeoutMs: 5000 });
    expect(res).toMatchObject({ requestId: 'qa_it_1', answer: 'Océan Pacifique', choiceIndex: 1, provider: 'groq' });
  });

  it('lit l’état de santé', async () => {
    const health = await checkHealth(baseUrl);
    expect(health.online).toBe(true);
    expect(health.status).toBe('ok');
    expect(health.providers.map((p) => p.name)).toEqual(['groq', 'gemini']);
  });

  it('traduit une erreur de validation en BAD_REQUEST', async () => {
    const err = await requestAnswer(baseUrl, { ...body, question: '' }, { timeoutMs: 5000 }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.code).toBe('BAD_REQUEST');
  });

  it('traduit l’indisponibilité des IA en API_UNAVAILABLE (10)', async () => {
    // Pause très courte : les tests suivants retrouvent des fournisseurs disponibles.
    groq.next({ type: 'error', error: quotaError('groq', 1) });
    gemini.next({ type: 'error', error: quotaError('gemini', 1) });
    const err = await requestAnswer(baseUrl, { ...body, requestId: 'qa_q', question: 'Question inédite numéro 42 ?' }, { timeoutMs: 5000 }).catch((e) => e);
    expect(err.code).toBe('API_UNAVAILABLE');
    expect(err.status).toBe(503);
  });

  it('signale un serveur arrêté (NETWORK_ERROR) et un serveur hors ligne dans /health', async () => {
    const err = await requestAnswer('http://127.0.0.1:1', body, { timeoutMs: 1500, retries: 0 }).catch((e) => e);
    expect(err.code).toBe('NETWORK_ERROR');
    expect((await checkHealth('http://127.0.0.1:1', { timeoutMs: 1000 })).online).toBe(false);
  });

  it('respecte le délai maximal (TIMEOUT) et l’annulation (CANCELLED)', async () => {
    groq.next({ type: 'hang' });
    gemini.next({ type: 'hang' });
    const timeout = await requestAnswer(baseUrl, { ...body, requestId: 'qa_t', question: 'Question lente numéro 1 ?' }, { timeoutMs: 400 }).catch((e) => e);
    expect(timeout.code).toBe('TIMEOUT');

    groq.next({ type: 'hang' });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const cancelled = await requestAnswer(
      baseUrl,
      { ...body, requestId: 'qa_c', question: 'Question lente numéro 2 ?' },
      { timeoutMs: 5000, signal: controller.signal },
    ).catch((e) => e);
    expect(cancelled.code).toBe('CANCELLED');
  });

  it('rejette une réponse dont le requestId ne correspond pas', async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ ...body, requestId: 'autre', answer: 'x', confidence: 1, status: 'success', choiceIndex: null, provider: 'groq', model: 'm', cached: false, latencyMs: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const err = await requestAnswer(baseUrl, body, { timeoutMs: 1000, fetchImpl: fakeFetch }).catch((e) => e);
    expect(err.code).toBe('INVALID_RESPONSE');
  });
});
