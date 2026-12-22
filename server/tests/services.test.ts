import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/environment';
import { AiRouter } from '../src/services/ai-router.service';
import { ProviderError, deadlineSignal } from '../src/services/ai/provider';
import { CacheService } from '../src/services/cache.service';
import { type CachedAnswer, compareOpinions, postProcess, sameAnswer } from '../src/services/question.service';
import { questionCacheKey } from '../src/utils/text';
import { silentLogger } from '../src/utils/logger';
import { FakeProvider, quotaError } from './helpers';

const input = { requestId: 'r1', question: 'Qui a peint la Joconde ?', choices: [], language: 'fr' };
const routerOptions = { timeoutMs: 2000, attemptTimeoutMs: 1000, quotaCooldownMs: 60_000 };

describe('AiRouter', () => {
  it('retente une fois sur le dernier fournisseur en cas d\'erreur transitoire', async () => {
    const groq = new FakeProvider('groq').next({
      type: 'error',
      error: new ProviderError('groq', 'unavailable', '503'),
    });
    const router = new AiRouter([groq], routerOptions, silentLogger);
    const res = await router.generate(input, new AbortController().signal);
    expect(res.provider).toBe('groq');
    expect(groq.calls).toHaveLength(2);
  });

  it('bascule après un délai par tentative dépassé', async () => {
    const groq = new FakeProvider('groq').always({ type: 'hang' });
    const gemini = new FakeProvider('gemini');
    const router = new AiRouter([groq, gemini], { ...routerOptions, attemptTimeoutMs: 200 }, silentLogger);
    const res = await router.generate(input, new AbortController().signal);
    expect(res.provider).toBe('gemini');
  });

  it('réessaie un fournisseur en pause quand plus aucun autre n\'est disponible', async () => {
    let now = 1_000_000;
    const groq = new FakeProvider('groq').next({ type: 'error', error: quotaError('groq', 10_000) });
    const router = new AiRouter([groq], routerOptions, silentLogger, () => now);
    await expect(router.generate(input, new AbortController().signal)).rejects.toMatchObject({
      code: 'AI_UNAVAILABLE',
    });
    expect(router.isAvailable('groq')).toBe(false);
    now += 11_000;
    expect(router.isAvailable('groq')).toBe(true);
    const ok = await router.generate(input, new AbortController().signal);
    expect(ok.provider).toBe('groq');
  });

  it('respecte le budget par minute : bascule, puis refuse sans appeler personne', async () => {
    let now = 1_000_000;
    const gemini = new FakeProvider('gemini');
    const groq = new FakeProvider('groq');
    const router = new AiRouter([gemini, groq], { ...routerOptions, rpm: { gemini: 2, groq: 1 } }, silentLogger, () => now);
    const signal = new AbortController().signal;
    expect((await router.generate(input, signal)).provider).toBe('gemini');
    expect((await router.generate(input, signal)).provider).toBe('gemini');
    expect((await router.generate(input, signal)).provider).toBe('groq');
    // Plus aucun budget : réponse immédiate « réessayez dans X s », aucun appel (pas de 429).
    await expect(router.generate(input, signal)).rejects.toMatchObject({ code: 'AI_UNAVAILABLE', retryAfterSec: 60 });
    expect(gemini.calls).toHaveLength(2);
    expect(groq.calls).toHaveLength(1);
    now += 61_000;
    expect((await router.generate(input, signal)).provider).toBe('gemini');
  });

  it('budget épuisé pour quelques secondes seulement : patiente au lieu de refuser', async () => {
    let now = 1_000_000;
    const gemini = new FakeProvider('gemini');
    const router = new AiRouter([gemini], { ...routerOptions, timeoutMs: 5000, rpm: { gemini: 1 } }, silentLogger, () => now);
    const signal = new AbortController().signal;
    await router.generate(input, signal);
    // La place se libère dans ~1 s : la question attend (horloge avancée pendant l'attente).
    now += 59_000;
    const pending = router.generate(input, signal);
    now += 1_100;
    await expect(pending).resolves.toMatchObject({ provider: 'gemini' });
    expect(gemini.calls).toHaveLength(2);
  });

  it('fournisseur prioritaire surchargé : le plus rapide passe devant pour les questions suivantes', async () => {
    const gemini = new FakeProvider('gemini').next({ type: 'hang' });
    const groq = new FakeProvider('groq');
    const router = new AiRouter([gemini, groq], { ...routerOptions, timeoutMs: 5000, hedgeDelayMs: 1300 }, silentLogger);
    const signal = new AbortController().signal;
    // Gemini ne répond pas en 1,3 s : Groq (secours parallèle) l'emporte.
    expect((await router.generate(input, signal)).provider).toBe('groq');
    expect(router.recentLatency('gemini')).toBeGreaterThan(1200);
    // Question suivante : Groq est interrogé en premier, sans attendre Gemini.
    expect((await router.generate(input, signal)).provider).toBe('groq');
    expect(gemini.calls).toHaveLength(1);
    expect(groq.calls).toHaveLength(2);
  });

  it('question à image : le modèle multimodal est relancé avant de répondre à l’aveugle', async () => {
    const gemini = new FakeProvider('gemini').next({ type: 'error', error: new ProviderError('gemini', 'unavailable', '503', undefined, 503) });
    gemini.supportsImages = true;
    const groq = new FakeProvider('groq');
    const router = new AiRouter([gemini, groq], routerOptions, silentLogger);
    const image = { mime: 'image/jpeg' as const, data: 'A'.repeat(64) };
    const res = await router.generate({ ...input, images: [image] }, new AbortController().signal);
    expect(res.provider).toBe('gemini');
    expect(gemini.calls).toHaveLength(2);
    expect(groq.calls).toHaveLength(0);
  });

  it('n’insiste pas auprès d’un fournisseur en pause pour quota', async () => {
    const now = 1_000_000;
    const groq = new FakeProvider('groq').next({ type: 'error', error: quotaError('groq', 10_000) });
    const router = new AiRouter([groq], routerOptions, silentLogger, () => now);
    const signal = new AbortController().signal;
    await expect(router.generate(input, signal)).rejects.toMatchObject({ code: 'AI_UNAVAILABLE' });
    await expect(router.generate(input, signal)).rejects.toMatchObject({ code: 'AI_UNAVAILABLE', retryAfterSec: 10 });
    expect(groq.calls).toHaveLength(1);
  });

  it('propage l\'annulation par l\'appelant', async () => {
    const groq = new FakeProvider('groq').always({ type: 'hang' });
    const router = new AiRouter([groq], routerOptions, silentLogger);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(router.generate(input, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('deadlineSignal', () => {
  it('annule avec une raison TimeoutError, et clear() empêche l’annulation', async () => {
    const fired = deadlineSignal(30);
    const cleared = deadlineSignal(30);
    cleared.clear();
    await new Promise((r) => setTimeout(r, 60));
    expect(fired.signal.aborted).toBe(true);
    expect((fired.signal.reason as Error).name).toBe('TimeoutError');
    expect(cleared.signal.aborted).toBe(false);
  });
});

describe('postProcess', () => {
  it('déduit l\'index du QCM à partir du texte', () => {
    const out = postProcess(
      { answer: 'pacifique', confidence: 0.9, status: 'success', language: 'fr', choiceIndex: null },
      ['Atlantique', 'Pacifique'],
      'groq',
      'm',
    );
    expect(out.choiceIndex).toBe(1);
  });

  it('remplace une reformulation par le texte exact de la proposition', () => {
    const out = postProcess(
      { answer: "L'océan Pacifique", confidence: 0.9, status: 'success', language: 'fr', choiceIndex: 1 },
      ['Atlantique', 'Pacifique'],
      'groq',
      'm',
    );
    expect(out.answer).toBe('Pacifique');
  });

  it('requalifie une faible confiance en réponse incertaine', () => {
    const out = postProcess(
      { answer: 'Peut-être 1789', confidence: 0.3, status: 'success', language: 'fr', choiceIndex: null },
      [],
      'gemini',
      'm',
    );
    expect(out.status).toBe('uncertain');
  });
});

describe('CacheService', () => {
  it('expire les entrées et évince la plus ancienne (LRU)', () => {
    let now = 0;
    const cache = new CacheService<string>(2, 1000, () => now);
    cache.set('a', 'A');
    cache.set('b', 'B');
    cache.get('a'); // a devient la plus récente
    cache.set('c', 'C'); // évince b
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('A');
    now = 2000;
    expect(cache.get('a')).toBeUndefined();
  });

  it('produit des clés insensibles à la casse et aux espaces', () => {
    expect(questionCacheKey('Quelle est la capitale ?', [], 'fr')).toBe(
      questionCacheKey('  quelle   est la CAPITALE?', [], 'fr'),
    );
    expect(questionCacheKey('Q ?', ['a', 'b'], 'fr')).not.toBe(questionCacheKey('Q ?', ['b', 'a'], 'fr'));
  });
});

describe('Configuration', () => {
  it('applique des valeurs par défaut raisonnables', () => {
    const c = loadConfig({});
    expect(c.port).toBe(3000);
    expect(c.host).toBe('127.0.0.1');
    expect(c.providers.order).toEqual(['xai', 'gemini', 'groq', 'openrouter']);
    expect(c.providers.groq.apiKey).toBeUndefined();
  });

  it('traite les clés vides comme absentes et refuse un fournisseur inconnu', () => {
    expect(loadConfig({ GROQ_API_KEY: '   ' }).providers.groq.apiKey).toBeUndefined();
    expect(() => loadConfig({ AI_PROVIDERS: 'openai' })).toThrow(/Configuration invalide/);
  });
});

describe('Comparaison de deux avis', () => {
  const op = (answer: string, choiceIndices: number[] = [], extra: Partial<CachedAnswer> = {}): CachedAnswer => ({
    answer,
    confidence: 0.8,
    status: 'success',
    language: 'fr',
    choiceIndex: choiceIndices[0] ?? null,
    choiceIndices,
    provider: 'groq',
    model: 'm',
    ...extra,
  });

  it('QCM : même(s) proposition(s) = accord, sinon conflit', () => {
    expect(sameAnswer(op('A', [0, 2]), op('A ; C', [0, 2]), true)).toBe(true);
    expect(sameAnswer(op('A', [0]), op('A ; C', [0, 2]), true)).toBe(false);
    expect(compareOpinions(op('A', [0]), op('B', [1]), true).kind).toBe('conflict');
  });

  it('questions ouvertes : casse, ponctuation, nombres et réponse contenue', () => {
    expect(sameAnswer(op('Léonard de Vinci'), op('léonard de vinci.'), false)).toBe(true);
    expect(sameAnswer(op('391'), op('391,0'), false)).toBe(true);
    expect(sameAnswer(op('Paris'), op('La ville de Paris'), false)).toBe(true);
    expect(sameAnswer(op('Été'), op('Pétéré'), false)).toBe(false);
    expect(sameAnswer(op('IPv4'), op('IPv6'), false)).toBe(false);
    expect(sameAnswer(op('1789'), op('1792'), false)).toBe(false);
  });

  it('accord : confiance renforcée ; un « je ne sais pas » ne déclenche pas d\'arbitrage', () => {
    const agree = compareOpinions(op('B', [1], { confidence: 0.45, status: 'uncertain' }), op('B', [1], { confidence: 0.6 }), true);
    expect(agree).toMatchObject({ kind: 'agree', value: { status: 'success', confidence: 0.7 } });
    const unknown = op('Réponse introuvable', [], { status: 'unknown', confidence: 0 });
    expect(compareOpinions(unknown, op('B', [1]), true)).toMatchObject({ kind: 'one_known', value: { answer: 'B' } });
  });
});

describe('Budget et surcharge', () => {
  it("une erreur 503 (serveur surchargé) ne consomme pas le budget de la minute", async () => {
    const gemini = new FakeProvider('gemini')
      .next({ type: 'error', error: new ProviderError('gemini', 'unavailable', '503', undefined, 503) })
      .next({ type: 'error', error: new ProviderError('gemini', 'unavailable', '503', undefined, 503) });
    const router = new AiRouter([gemini], { ...routerOptions, rpm: { gemini: 1 } }, silentLogger);
    // 1re tentative en 503, nouvelle tentative en 503 : échec, mais budget intact.
    await expect(router.generate(input, new AbortController().signal)).rejects.toBeTruthy();
    expect(router.hasBudget('gemini')).toBe(true);
    await expect(router.generate(input, new AbortController().signal)).resolves.toMatchObject({ provider: 'gemini' });
  });
});

describe('Cohérence texte / index', () => {
  it("le texte exact d'une proposition l'emporte sur un index incohérent", () => {
    const v = postProcess(
      { answer: '3', confidence: 0.9, status: 'success', language: 'fr', choiceIndex: 2, choiceIndices: [2] },
      ['2', '3', '4', '5'],
      'openrouter',
      'm',
    );
    expect(v).toMatchObject({ answer: '3', choiceIndex: 1, choiceIndices: [1] });
  });

  it('plusieurs réponses : idem ; texte reformulé ou ambigu : index conservé', () => {
    const multi = postProcess(
      { answer: 'HTTPS ; SSH', confidence: 0.9, status: 'success', language: 'fr', choiceIndex: null, choiceIndices: [1, 2] },
      ['FTP', 'HTTPS', 'SSH', 'Telnet'],
      'groq',
      'm',
      { multiple: true },
    );
    expect(multi.choiceIndices).toEqual([1, 2]);
    const shifted = postProcess(
      { answer: 'HTTPS ; SSH', confidence: 0.9, status: 'success', language: 'fr', choiceIndex: null, choiceIndices: [2, 3] },
      ['FTP', 'HTTPS', 'SSH', 'Telnet'],
      'groq',
      'm',
      { multiple: true },
    );
    expect(shifted.choiceIndices).toEqual([1, 2]);
    const reworded = postProcess(
      { answer: 'Le protocole SSH', confidence: 0.9, status: 'success', language: 'fr', choiceIndex: 2, choiceIndices: [2] },
      ['FTP', 'HTTPS', 'SSH', 'Telnet'],
      'groq',
      'm',
    );
    expect(reworded.choiceIndices).toEqual([2]);
  });
});

describe('Ordre strict (un seul fournisseur décide)', () => {
  it('le premier fournisseur répond même s\'il est plus lent : pas de secours parallèle ni de réordonnancement', async () => {
    const anthropic = new FakeProvider('anthropic').always({
      type: 'ok',
      delayMs: 150,
      output: { answer: 'Léonard de Vinci', confidence: 0.95, status: 'success', language: 'fr', choiceIndex: null },
    });
    const xai = new FakeProvider('xai');
    const router = new AiRouter([anthropic, xai], { ...routerOptions, hedgeDelayMs: 20, strictOrder: true }, silentLogger);
    const signal = new AbortController().signal;
    for (let i = 0; i < 3; i++) expect((await router.generate(input, signal)).provider).toBe('anthropic');
    expect(xai.calls).toHaveLength(0);
  });

  it('le suivant ne sert que si le premier échoue', async () => {
    const anthropic = new FakeProvider('anthropic').next({ type: 'error', error: new ProviderError('anthropic', 'quota', 'quota', 30_000, 429) });
    const xai = new FakeProvider('xai');
    const router = new AiRouter([anthropic, xai], { ...routerOptions, hedgeDelayMs: 20, strictOrder: true }, silentLogger);
    expect((await router.generate(input, new AbortController().signal)).provider).toBe('xai');
  });
});
