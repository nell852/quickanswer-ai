import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { ProviderError } from '../src/services/ai/provider';
import { silentLogger } from '../src/utils/logger';
import { EXTENSION_ORIGIN, FakeProvider, quotaError, testConfig } from './helpers';

function setup(
  opts: { groq?: FakeProvider; gemini?: FakeProvider; openrouter?: FakeProvider; env?: Record<string, string> } = {},
) {
  const groq = opts.groq ?? new FakeProvider('groq');
  const gemini = opts.gemini ?? new FakeProvider('gemini');
  const instance = createApp({
    config: testConfig(opts.env),
    logger: silentLogger,
    providers: opts.openrouter ? [groq, gemini, opts.openrouter] : [groq, gemini],
    feedbackFile: null,
  });
  return { ...instance, groq, gemini };
}

const validBody = {
  requestId: 'req_1',
  question: 'Quelle est la capitale de la France ?',
  choices: ['Lyon', 'Paris', 'Marseille'],
  language: 'fr',
};

describe('POST /api/v1/answer', () => {
  it('renvoie une réponse validée et structurée', async () => {
    const { app, groq } = setup();
    const res = await request(app).post('/api/v1/answer').set('Origin', EXTENSION_ORIGIN).send(validBody);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      requestId: 'req_1',
      answer: 'Paris',
      status: 'success',
      provider: 'groq',
      cached: false,
      // "Paris" correspond à la 2e proposition : l'index est déduit.
      choiceIndex: 1,
    });
    // Double avis : les deux IA ont répondu « Paris », la confiance est renforcée.
    expect(res.body.confidence).toBe(1);
    expect(typeof res.body.latencyMs).toBe('number');
    expect(res.headers['access-control-allow-origin']).toBe(EXTENSION_ORIGIN);
    expect(groq.calls[0]).toMatchObject({ question: validBody.question, choices: validBody.choices, language: 'fr' });
  });

  it('sert les questions identiques depuis le cache (un seul appel IA)', async () => {
    const { app, groq } = setup();
    await request(app).post('/api/v1/answer').send(validBody).expect(200);
    const second = await request(app)
      .post('/api/v1/answer')
      .send({ ...validBody, requestId: 'req_2', question: '  quelle est la capitale de la France?  ' })
      .expect(200);
    expect(second.body.cached).toBe(true);
    expect(second.body.requestId).toBe('req_2');
    expect(groq.calls).toHaveLength(1);
  });

  it('mutualise deux requêtes identiques simultanées', async () => {
    const groq = new FakeProvider('groq').always({
      type: 'ok',
      delayMs: 100,
      output: { answer: 'Paris', confidence: 0.9, status: 'success', language: 'fr', choiceIndex: 1 },
    });
    const { app } = setup({ groq });
    const [a, b] = await Promise.all([
      request(app).post('/api/v1/answer').send(validBody),
      request(app).post('/api/v1/answer').send({ ...validBody, requestId: 'req_b' }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(groq.calls).toHaveLength(1);
  });

  it('bascule sur Gemini quand Groq a épuisé son quota, puis met Groq en pause', async () => {
    const groq = new FakeProvider('groq').always({ type: 'error', error: quotaError('groq', 30_000) });
    const gemini = new FakeProvider('gemini');
    const { app, router } = setup({ groq, gemini });

    const res = await request(app).post('/api/v1/answer').send(validBody).expect(200);
    expect(res.body.provider).toBe('gemini');
    expect(groq.calls).toHaveLength(1);

    // Groq est en pause : la requête suivante va directement chez Gemini.
    await request(app)
      .post('/api/v1/answer')
      .send({ ...validBody, question: 'Quel est le plus grand océan ?', choices: [] })
      .expect(200);
    expect(groq.calls).toHaveLength(1);
    expect(gemini.calls).toHaveLength(2);
    expect(router.health().find((p) => p.name === 'groq')?.available).toBe(false);
  });

  it('respecte l\'ordre AI_PROVIDERS (gemini en premier)', async () => {
    const groq = new FakeProvider('groq');
    const gemini = new FakeProvider('gemini');
    const instance = createApp({
      config: testConfig({ AI_PROVIDERS: 'gemini,groq', AI_CONSENSUS: 'false' }),
      logger: silentLogger,
      providers: [gemini, groq],
      feedbackFile: null,
    });
    const res = await request(instance.app).post('/api/v1/answer').send(validBody).expect(200);
    expect(res.body.provider).toBe('gemini');
    expect(groq.calls).toHaveLength(0);
  });

  it('renvoie 503 AI_UNAVAILABLE quand tous les fournisseurs sont en quota', async () => {
    const { app } = setup({
      groq: new FakeProvider('groq').always({ type: 'error', error: quotaError('groq') }),
      gemini: new FakeProvider('gemini').always({ type: 'error', error: quotaError('gemini', 12_000) }),
    });
    const res = await request(app).post('/api/v1/answer').send(validBody);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('AI_UNAVAILABLE');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('renvoie 503 NO_PROVIDER si aucune clé n\'est configurée', async () => {
    const { app } = setup({
      groq: new FakeProvider('groq', undefined, 'm', false),
      gemini: new FakeProvider('gemini', undefined, 'm', false),
    });
    const res = await request(app).post('/api/v1/answer').send(validBody);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('NO_PROVIDER');
  });

  it('renvoie 504 AI_TIMEOUT si aucun fournisseur ne répond à temps', async () => {
    const { app } = setup({
      groq: new FakeProvider('groq').always({ type: 'hang' }),
      gemini: new FakeProvider('gemini').always({ type: 'hang' }),
      env: { AI_TIMEOUT_MS: '1000', AI_ATTEMPT_TIMEOUT_MS: '500' },
    });
    const started = Date.now();
    const res = await request(app).post('/api/v1/answer').send(validBody);
    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe('AI_TIMEOUT');
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('ne renvoie jamais de réponse inventée si le modèle répond mal (502)', async () => {
    const invalid = new ProviderError('groq', 'invalid_response', 'bad json');
    const { app } = setup({
      groq: new FakeProvider('groq').always({ type: 'error', error: invalid }),
      gemini: new FakeProvider('gemini').always({
        type: 'error',
        error: new ProviderError('gemini', 'invalid_response', 'bad json'),
      }),
    });
    const res = await request(app).post('/api/v1/answer').send(validBody);
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('AI_INVALID_RESPONSE');
    expect(res.body.answer).toBeUndefined();
  });

  it('valide strictement les entrées', async () => {
    const { app } = setup();
    const cases = [
      { ...validBody, question: '' },
      { ...validBody, requestId: 'bad id with spaces' },
      { ...validBody, choices: Array.from({ length: 11 }, (_, i) => `choix ${i}`) },
      { ...validBody, language: 'français' },
      { ...validBody, extra: 'champ inconnu' },
      { question: 'Sans requestId ?' },
    ];
    for (const body of cases) {
      const res = await request(app).post('/api/v1/answer').send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('refuse un JSON malformé et un corps trop volumineux', async () => {
    const { app } = setup();
    const bad = await request(app)
      .post('/api/v1/answer')
      .set('Content-Type', 'application/json')
      .send('{"question": ');
    expect(bad.status).toBe(400);
    const big = await request(app)
      .post('/api/v1/answer')
      .send({ ...validBody, question: 'x'.repeat(3_200_000) });
    expect(big.status).toBe(413);
  });
});

describe('Sécurité', () => {
  it('refuse les origines non autorisées (403) sans en-tête CORS', async () => {
    const { app, groq } = setup();
    const res = await request(app).post('/api/v1/answer').set('Origin', 'https://evil.example').send(validBody);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN_ORIGIN');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(groq.calls).toHaveLength(0);
  });

  it('peut refuser les requêtes sans Origin (ALLOW_NO_ORIGIN=false)', async () => {
    const { app } = setup({ env: { ALLOW_NO_ORIGIN: 'false' } });
    await request(app).post('/api/v1/answer').send(validBody).expect(403);
    await request(app).post('/api/v1/answer').set('Origin', EXTENSION_ORIGIN).send(validBody).expect(200);
  });

  it('répond au pré-vol CORS de l\'extension', async () => {
    const { app } = setup();
    const res = await request(app)
      .options('/api/v1/answer')
      .set('Origin', EXTENSION_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(EXTENSION_ORIGIN);
  });

  it('limite le débit (429 + Retry-After)', async () => {
    const { app } = setup({ env: { RATE_LIMIT_MAX: '3', RATE_LIMIT_WINDOW_MS: '60000' } });
    for (let i = 0; i < 3; i++) {
      await request(app)
        .post('/api/v1/answer')
        .send({ ...validBody, requestId: `r${i}` })
        .expect(200);
    }
    const res = await request(app).post('/api/v1/answer').send(validBody);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(res.headers['retry-after']).toBeDefined();
  });

  it('applique les en-têtes de sécurité Helmet', async () => {
    const { app } = setup();
    const res = await request(app).get('/api/v1/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('renvoie une erreur 404 JSON homogène', async () => {
    const { app } = setup();
    const res = await request(app).get('/api/v1/inconnu');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});

describe('GET /api/v1/health et /config', () => {
  it('indique l\'état des fournisseurs', async () => {
    const { app } = setup();
    const res = await request(app).get('/api/v1/health').expect(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.providers.map((p: { name: string }) => p.name)).toEqual(['groq', 'gemini']);
  });

  it('passe en "degraded" quand un fournisseur est en pause, "down" quand aucun n\'est disponible', async () => {
    const { app } = setup({
      groq: new FakeProvider('groq').always({ type: 'error', error: quotaError('groq') }),
    });
    await request(app).post('/api/v1/answer').send(validBody).expect(200);
    expect((await request(app).get('/api/v1/health')).body.status).toBe('degraded');

    const none = setup({
      groq: new FakeProvider('groq', undefined, 'm', false),
      gemini: new FakeProvider('gemini', undefined, 'm', false),
    });
    const down = await request(none.app).get('/api/v1/health');
    expect(down.status).toBe(503);
    expect(down.body.status).toBe('down');
  });

  it('n\'expose aucune information sensible dans /config', async () => {
    const instance = createApp({
      config: testConfig({ GROQ_API_KEY: 'gsk_SECRET_KEY_123', GEMINI_API_KEY: 'AIza_SECRET_456' }),
      logger: silentLogger,
      feedbackFile: null,
    });
    const res = await request(instance.app).get('/api/v1/config').expect(200);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('SECRET');
    expect(res.body.providerOrder).toEqual(['groq', 'gemini']);
    expect(res.body.providers).toHaveLength(2);
    expect(res.body.limits.maxChoices).toBe(10);
  });
});

describe('POST /api/v1/feedback', () => {
  it('accepte un signalement valide sans donnée personnelle', async () => {
    const { app, feedback } = setup();
    await request(app)
      .post('/api/v1/feedback')
      .send({ requestId: 'req_1', questionHash: 'abc123def', answer: 'Paris', provider: 'groq', reason: 'incorrect' })
      .expect(202);
    expect(feedback.total).toBe(1);
  });

  it('refuse un signalement invalide', async () => {
    const { app } = setup();
    const res = await request(app)
      .post('/api/v1/feedback')
      .send({ requestId: 'req_1', questionHash: '<script>', answer: 'x', reason: 'spam' });
    expect(res.status).toBe(400);
  });
});

describe('Page de démonstration', () => {
  it('peut être intégrée en iframe par les origines locales (démo cadre), pas l’API', async () => {
    const { app } = createApp({ config: testConfig({ SERVE_DEMO: 'true' }), logger: silentLogger, providers: [], feedbackFile: null });
    const demo = await request(app).get('/demo/cadre.html');
    expect(demo.status).toBe(200);
    expect(demo.headers['x-frame-options']).toBeUndefined();
    expect(demo.headers['content-security-policy']).toContain("frame-ancestors 'self' http://localhost:* http://127.0.0.1:*");
    expect(demo.headers['content-security-policy']).toContain("frame-src 'self' http://localhost:* http://127.0.0.1:*");

    const api = await request(app).get('/api/v1/health');
    expect(api.headers['x-frame-options']).toBe('SAMEORIGIN');
  });
});

describe('Double avis et arbitrage', () => {
  const mcq = {
    requestId: 'req_c',
    question: "Quel protocole n'est PAS chiffré ?",
    choices: ['HTTPS', 'SSH', 'Telnet', 'SFTP'],
    language: 'fr',
  };
  const pick = (choiceIndex: number, confidence = 0.9) => ({
    answer: mcq.choices[choiceIndex]!,
    confidence,
    status: 'success' as const,
    language: 'fr',
    choiceIndex,
  });

  it('les deux IA sont interrogées en parallèle ; accord = une seule réponse, renforcée', async () => {
    const groq = new FakeProvider('groq', pick(2, 0.8)).always({ type: 'ok', delayMs: 40, output: pick(2, 0.8) });
    const gemini = new FakeProvider('gemini', pick(2, 0.85)).always({ type: 'ok', delayMs: 60, output: pick(2, 0.85) });
    const { app } = setup({ groq, gemini });
    const t0 = Date.now();
    const res = await request(app).post('/api/v1/answer').send(mcq).expect(200);
    expect(Date.now() - t0).toBeLessThan(250); // en parallèle, pas l'un après l'autre
    expect(res.body).toMatchObject({ answer: 'Telnet', choiceIndices: [2], status: 'success' });
    expect(res.body.confidence).toBeCloseTo(0.95);
    expect(groq.calls).toHaveLength(1);
    expect(gemini.calls).toHaveLength(1);
    expect(groq.calls[0]?.review).toBeUndefined();
  });

  it('avis divergents : un arbitre qui raisonne davantage tranche (majorité 2 contre 1)', async () => {
    const groq = new FakeProvider('groq', pick(0)).next({ type: 'ok', output: pick(0, 0.7) }).next({ type: 'ok', output: pick(2, 0.8) });
    const gemini = new FakeProvider('gemini', pick(2, 0.9));
    const { app } = setup({ groq, gemini });
    const res = await request(app).post('/api/v1/answer').send(mcq).expect(200);
    expect(res.body).toMatchObject({ answer: 'Telnet', choiceIndices: [2], status: 'success' });
    // Arbitrage confié au modèle à raisonnement (Groq), avec les deux avis.
    expect(groq.calls).toHaveLength(2);
    expect(groq.calls[1]?.review).toEqual([
      { answer: 'HTTPS', choiceIndices: [0] },
      { answer: 'Telnet', choiceIndices: [2] },
    ]);
    expect(gemini.calls).toHaveLength(1);
  });

  it("arbitre indisponible : l'avis le plus sûr est rendu, signalé comme incertain", async () => {
    const groq = new FakeProvider('groq')
      .next({ type: 'ok', output: pick(0, 0.6) })
      .next({ type: 'error', error: new ProviderError('groq', 'unavailable', 'panne') });
    const gemini = new FakeProvider('gemini', pick(2, 0.9))
      .next({ type: 'ok', output: pick(2, 0.9) })
      .always({ type: 'error', error: new ProviderError('gemini', 'unavailable', 'panne') });
    const { app } = setup({ groq, gemini });
    const res = await request(app).post('/api/v1/answer').send(mcq).expect(200);
    expect(res.body).toMatchObject({ answer: 'Telnet', status: 'uncertain' });
  });

  it("un seul avis exploitable (l'autre ne sait pas) : pas d'arbitrage inutile", async () => {
    const groq = new FakeProvider('groq', { answer: '', confidence: 0, status: 'unknown', language: 'fr', choiceIndex: null });
    const gemini = new FakeProvider('gemini', pick(2, 0.9));
    const { app } = setup({ groq, gemini });
    const res = await request(app).post('/api/v1/answer').send(mcq).expect(200);
    expect(res.body).toMatchObject({ answer: 'Telnet', provider: 'gemini' });
    expect(groq.calls).toHaveLength(1);
    expect(gemini.calls).toHaveLength(1);
  });

  it("second avis trop lent : la réponse part quand même dans le délai d'attente", async () => {
    const groq = new FakeProvider('groq', pick(2)).always({ type: 'ok', delayMs: 10, output: pick(2) });
    const gemini = new FakeProvider('gemini').always({ type: 'hang' });
    const { app } = setup({ groq, gemini, env: { AI_CONSENSUS_WAIT_MS: '300' } });
    const t0 = Date.now();
    const res = await request(app).post('/api/v1/answer').send(mcq).expect(200);
    const elapsed = Date.now() - t0;
    expect(res.body).toMatchObject({ answer: 'Telnet', provider: 'groq' });
    expect(elapsed).toBeGreaterThanOrEqual(280);
    expect(elapsed).toBeLessThan(1000);
    // Le second avis abandonné est annulé (économie de tokens).
    expect(gemini.signals[0]?.aborted).toBe(true);
  });

  it('un seul fournisseur disponible : réponse simple, sans attente', async () => {
    const groq = new FakeProvider('groq').always({ type: 'error', error: quotaError('groq', 60_000) });
    const gemini = new FakeProvider('gemini', pick(2));
    const { app } = setup({ groq, gemini });
    await request(app).post('/api/v1/answer').send(mcq).expect(200); // Groq passe en pause
    const res = await request(app).post('/api/v1/answer').send({ ...mcq, question: 'Quel port utilise Telnet ?' }).expect(200);
    expect(res.body.provider).toBe('gemini');
    expect(groq.calls).toHaveLength(1);
  });

  it('questions ouvertes : réponses équivalentes reconnues comme un accord', async () => {
    const open = { requestId: 'req_o', question: 'Combien font 17 × 23 ?', choices: [], language: 'fr' };
    const groq = new FakeProvider('groq', { answer: '391', confidence: 0.9, status: 'success', language: 'fr', choiceIndex: null });
    const gemini = new FakeProvider('gemini', { answer: '391.', confidence: 0.9, status: 'success', language: 'fr', choiceIndex: null });
    const { app } = setup({ groq, gemini });
    const res = await request(app).post('/api/v1/answer').send(open).expect(200);
    expect(res.body.answer).toBe('391');
    expect(groq.calls).toHaveLength(1); // pas d'arbitrage
  });
});

describe('Vote à trois (Gemini + Groq + OpenRouter)', () => {
  const mcq = {
    requestId: 'req_v',
    question: 'Quel port utilise SSH par défaut ?',
    choices: ['21', '22', '23', '443'],
    language: 'fr',
  };
  const pick = (choiceIndex: number, confidence = 0.8) => ({
    answer: mcq.choices[choiceIndex]!,
    confidence,
    status: 'success' as const,
    language: 'fr',
    choiceIndex,
  });

  it('majorité de 2 contre 1 : la réponse majoritaire est rendue, sans arbitrage', async () => {
    const groq = new FakeProvider('groq', pick(2)).always({ type: 'ok', delayMs: 10, output: pick(2) });
    const gemini = new FakeProvider('gemini', pick(1)).always({ type: 'ok', delayMs: 20, output: pick(1) });
    const openrouter = new FakeProvider('openrouter', pick(1)).always({ type: 'ok', delayMs: 30, output: pick(1) });
    const { app } = setup({ groq, gemini, openrouter });
    const res = await request(app).post('/api/v1/answer').send(mcq).expect(200);
    expect(res.body).toMatchObject({ answer: '22', choiceIndices: [1], status: 'success' });
    expect(groq.calls).toHaveLength(1); // aucun appel d'arbitrage
    expect(groq.calls.every((c) => !c.review)).toBe(true);
  });

  it("deux avis d'accord : on n'attend pas le troisième (plus lent), qui est annulé", async () => {
    const groq = new FakeProvider('groq', pick(1)).always({ type: 'ok', delayMs: 10, output: pick(1) });
    const gemini = new FakeProvider('gemini', pick(1)).always({ type: 'ok', delayMs: 20, output: pick(1) });
    const openrouter = new FakeProvider('openrouter').always({ type: 'hang' });
    const { app } = setup({ groq, gemini, openrouter });
    const t0 = Date.now();
    const res = await request(app).post('/api/v1/answer').send(mcq).expect(200);
    expect(Date.now() - t0).toBeLessThan(300);
    expect(res.body.answer).toBe('22');
    expect(openrouter.signals[0]?.aborted).toBe(true);
  });

  it('trois avis différents : arbitrage avec les trois propositions', async () => {
    const groq = new FakeProvider('groq', pick(0)).next({ type: 'ok', output: pick(0) }).next({ type: 'ok', output: pick(1, 0.9) });
    const gemini = new FakeProvider('gemini', pick(1));
    const openrouter = new FakeProvider('openrouter', pick(2));
    const { app } = setup({ groq, gemini, openrouter });
    const res = await request(app).post('/api/v1/answer').send(mcq).expect(200);
    expect(res.body).toMatchObject({ answer: '22', status: 'success' });
    expect(groq.calls[1]?.review).toHaveLength(3);
  });

  it("un votant d'appoint trop lent n'est plus sollicité (son quota est préservé)", async () => {
    const groq = new FakeProvider('groq', pick(0)).always({ type: 'ok', delayMs: 10, output: pick(0) });
    const gemini = new FakeProvider('gemini', pick(1)).always({ type: 'ok', delayMs: 10, output: pick(1) });
    const openrouter = new FakeProvider('openrouter').always({ type: 'hang' });
    const { app } = setup({ groq, gemini, openrouter, env: { AI_CONSENSUS_WAIT_MS: '200' } });
    await request(app).post('/api/v1/answer').send(mcq).expect(200);
    expect(openrouter.calls).toHaveLength(1);
    await request(app).post('/api/v1/answer').send({ ...mcq, question: 'Quel port utilise HTTPS ?' }).expect(200);
    expect(openrouter.calls).toHaveLength(1); // mesuré trop lent : écarté du vote suivant
  });
});
