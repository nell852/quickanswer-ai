/**
 * Précision et vitesse : requête de secours en parallèle, routage des images,
 * rotation des modèles Groq, QCM à réponses multiples, contexte de la page.
 */
import Groq from 'groq-sdk';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { AiRouter } from '../src/services/ai-router.service';
import { buildUserPrompt, parseModelOutput } from '../src/services/ai/prompt';
import { GroqService } from '../src/services/groq.service';
import { postProcess } from '../src/services/question.service';
import { silentLogger } from '../src/utils/logger';
import { questionCacheKey, sanitizeMultiline } from '../src/utils/text';
import { EXTENSION_ORIGIN, FakeProvider, quotaError, testConfig } from './helpers';

const options = { timeoutMs: 3000, attemptTimeoutMs: 2000, quotaCooldownMs: 60_000, hedgeDelayMs: 50 };
const input = { requestId: 'r1', question: 'Quelle est la capitale du Japon ?', choices: ['Kyoto', 'Tokyo'], language: 'fr' };
const out = (answer: string) => ({ answer, confidence: 0.95, status: 'success' as const, language: 'fr', choiceIndex: null });
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('Requête de secours en parallèle (latence < 2 s)', () => {
  it('interroge le 2e fournisseur si le 1er tarde, garde la 1re réponse et annule l’autre', async () => {
    const gemini = new FakeProvider('gemini', out('Tokyo (lent)')).always({ type: 'ok', output: out('Tokyo (lent)'), delayMs: 400 });
    const groq = new FakeProvider('groq', out('Tokyo')).always({ type: 'ok', output: out('Tokyo'), delayMs: 20 });
    const router = new AiRouter([gemini, groq], options, silentLogger);
    const started = Date.now();
    const res = await router.generate(input, new AbortController().signal);
    expect(res.provider).toBe('groq');
    expect(Date.now() - started).toBeLessThan(300);
    expect(gemini.signals[0]!.aborted).toBe(true); // perdant annulé
  });

  it('ne déclenche pas de secours si le 1er répond avant le délai', async () => {
    const gemini = new FakeProvider('gemini').always({ type: 'ok', output: out('Tokyo'), delayMs: 5 });
    const groq = new FakeProvider('groq');
    await new AiRouter([gemini, groq], options, silentLogger).generate(input, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 80));
    expect(groq.calls).toHaveLength(0);
  });

  it('bascule immédiatement en cas d’échec, sans attendre le délai de secours', async () => {
    const gemini = new FakeProvider('gemini').next({ type: 'error', error: quotaError('gemini') });
    const groq = new FakeProvider('groq', out('Tokyo'));
    const router = new AiRouter([gemini, groq], { ...options, hedgeDelayMs: 5000 }, silentLogger);
    const started = Date.now();
    expect((await router.generate(input, new AbortController().signal)).provider).toBe('groq');
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe('Questions avec images', () => {
  const withImage = { ...input, images: [{ mime: 'image/png', data: PNG }] };

  it('envoie l’image au modèle multimodal en priorité, sans secours vers un modèle sans vision', async () => {
    const groq = new FakeProvider('groq');
    const gemini = new FakeProvider('gemini', out('Tokyo')).always({ type: 'ok', output: out('Tokyo'), delayMs: 150 });
    gemini.supportsImages = true;
    const res = await new AiRouter([groq, gemini], options, silentLogger).generate(withImage, new AbortController().signal);
    expect(res.provider).toBe('gemini');
    expect(gemini.calls[0]!.images).toHaveLength(1);
    expect(groq.calls).toHaveLength(0);
  });

  it('en dernier recours, un modèle sans vision reçoit la question sans l’image et en est prévenu', async () => {
    const gemini = new FakeProvider('gemini').next({ type: 'error', error: quotaError('gemini') });
    gemini.supportsImages = true;
    const groq = new FakeProvider('groq');
    await new AiRouter([gemini, groq], options, silentLogger).generate(withImage, new AbortController().signal);
    expect(groq.calls[0]!.images).toBeUndefined();
    expect(groq.calls[0]!.unreadImages).toBe(1);
    expect(buildUserPrompt(groq.calls[0]!)).toContain('"imagesNonLues":1');
  });

  it('accepte des images valides et refuse un contenu non base64', async () => {
    const gemini = new FakeProvider('gemini', out('Tokyo'));
    gemini.supportsImages = true;
    const { app } = createApp({ config: testConfig({ AI_PROVIDERS: 'gemini' }), logger: silentLogger, providers: [gemini], feedbackFile: null });
    const body = { requestId: 'img_1', question: 'Quel drapeau est affiché ?', choices: ['France', 'Italie'], language: 'fr' };
    const ok = await request(app)
      .post('/api/v1/answer')
      .set('Origin', EXTENSION_ORIGIN)
      .send({ ...body, images: [{ mime: 'image/png', data: PNG, label: 'image de la question' }] });
    expect(ok.status).toBe(200);
    expect(gemini.calls[0]!.images?.[0]?.data).toBe(PNG);
    const bad = await request(app)
      .post('/api/v1/answer')
      .set('Origin', EXTENSION_ORIGIN)
      .send({ ...body, requestId: 'img_2', images: [{ mime: 'image/png', data: '<script>alert(1)</script>' }] });
    expect(bad.status).toBe(400);
  });
});

describe('Rotation des modèles Groq (quota par modèle)', () => {
  const rateLimit = () =>
    new Groq.RateLimitError(429, { message: 'RPD' }, 'Rate limit reached', new Headers({ 'retry-after': '600' }) as never);

  it('passe au modèle suivant quand le quota du premier est épuisé, et s’en souvient', async () => {
    const create = vi.fn(async (params: { model: string }) => {
      if (params.model === 'openai/gpt-oss-120b') throw rateLimit();
      return { choices: [{ message: { content: JSON.stringify({ answer: 'Tokyo', choiceIndices: [1], confidence: 0.9, status: 'success' }) } }] };
    });
    const groq = new GroqService({ model: 'openai/gpt-oss-120b, openai/gpt-oss-20b', client: { chat: { completions: { create } } } as never });
    const res = await groq.generate(input, new AbortController().signal);
    expect(res.model).toBe('openai/gpt-oss-20b');
    expect(groq.model).toBe('openai/gpt-oss-20b');
    await groq.generate(input, new AbortController().signal);
    // Le modèle épuisé n'est plus sollicité (pas d'aller-retour inutile).
    expect(create.mock.calls.map(([p]) => p.model)).toEqual(['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'openai/gpt-oss-20b']);
  });

  it('signale un quota global quand tous les modèles sont épuisés', async () => {
    const create = vi.fn(async () => {
      throw rateLimit();
    });
    const groq = new GroqService({ model: 'a,b', client: { chat: { completions: { create } } } as never });
    const err = await groq.generate(input, new AbortController().signal).catch((e) => e);
    expect(err.kind).toBe('quota');
    expect(err.retryAfterMs).toBeGreaterThan(500_000);
  });
});

describe('QCM à réponses multiples et contexte', () => {
  it('garde toutes les bonnes propositions d’un QCM multiple, une seule sinon', () => {
    const choices = ['2', '9', '11', '15', '17'];
    const model = { answer: '2 ; 11 ; 17', confidence: 0.9, status: 'success' as const, choiceIndices: [4, 0, 2] };
    const multi = postProcess(model, choices, 'gemini', 'm', { multiple: true });
    expect(multi.choiceIndices).toEqual([0, 2, 4]);
    expect(multi.answer).toBe('17 ; 2 ; 11');
    const single = postProcess({ ...model, choiceIndex: 4 }, choices, 'gemini', 'm', { multiple: false });
    expect(single.choiceIndices).toEqual([4]);
    expect(single.answer).toBe('17');
  });

  it('retrouve les propositions à partir du texte quand le modèle omet les index', () => {
    const res = postProcess(
      { answer: 'HTTPS ; SSH', confidence: 0.9, status: 'success' },
      ['HTTPS', 'Telnet', 'SSH'],
      'groq',
      'm',
      { multiple: true },
    );
    expect(res.choiceIndices).toEqual([0, 2]);
  });

  it('valide choiceIndices du modèle (hors limites ignorés)', () => {
    const parsed = parseModelOutput(JSON.stringify({ answer: 'x', choiceIndices: [1, 7, 1], confidence: 1, status: 'success' }), 3);
    expect(parsed?.choiceIndices).toEqual([1]);
    expect(parsed?.choiceIndex).toBe(1);
  });

  it('transmet le contexte au modèle et l’inclut dans la clé de cache', () => {
    const prompt = buildUserPrompt({ ...input, context: 'x = 10\nprint(x)', multiple: true });
    expect(prompt).toContain('"context":"x = 10\\nprint(x)"');
    expect(prompt).toContain('"multiple":true');
    expect(questionCacheKey('Qu’affiche ce code ?', [], 'fr', 'print(1)')).not.toBe(
      questionCacheKey('Qu’affiche ce code ?', [], 'fr', 'print(2)'),
    );
  });

  it('conserve les retours à la ligne et l’indentation du code', () => {
    expect(sanitizeMultiline('def f():\r\n\treturn  1\n\n\n\nprint( f() )')).toBe('def f():\n    return 1\n\nprint( f() )');
  });
});
