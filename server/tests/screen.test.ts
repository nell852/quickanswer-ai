import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderName } from '@quickanswer/shared';
import { createApp } from '../src/app';
import { type ProviderOutput, SCREEN_INSTRUCTION, buildUserPrompt, parseProviderOutput, parseScreenOutput, systemFor } from '../src/services/ai/prompt';
import type { AiProvider, PromptInput } from '../src/services/ai/provider';
import { AnthropicService } from '../src/services/anthropic.service';
import type { WebSearcher } from '../src/services/screen.service';
import { silentLogger } from '../src/utils/logger';
import { EXTENSION_ORIGIN, testConfig } from './helpers';

/** Fournisseur multimodal de test : renvoie le JSON brut fourni, analysé comme un vrai modèle. */
class ScreenProvider implements AiProvider {
  readonly supportsImages: boolean;
  readonly calls: PromptInput[] = [];
  constructor(
    readonly name: ProviderName,
    private readonly raw: () => string,
    vision = true,
    readonly model = `${name}-vision`,
  ) {
    this.supportsImages = vision;
  }
  isConfigured() {
    return true;
  }
  async generate(input: PromptInput): Promise<ProviderOutput> {
    this.calls.push(input);
    const out = parseProviderOutput(this.raw(), input);
    if (!out) throw new Error('invalid');
    return out;
  }
}

const READ = {
  lisible: true,
  raison: 'ok',
  question: 'Lequel de ces animaux N’est PAS un mammifère ?',
  choices: ['Dauphin', 'Chauve-souris', 'Requin', 'Baleine'],
  multiple: false,
  answer: 'Requin',
  choiceIndices: [2],
  explication: 'Le requin est un poisson cartilagineux.',
  confidence: 0.96,
  status: 'success',
};

const IMAGE = { mime: 'image/jpeg', data: Buffer.from('fausse capture jpeg').toString('base64') };

function setup(raw: () => string, extra: AiProvider[] = [], searcher: WebSearcher | null = null) {
  const vision = new ScreenProvider('anthropic', raw);
  const instance = createApp({
    config: testConfig({ AI_PROVIDERS: 'anthropic', AI_CONSENSUS: 'false', AI_RPM_ANTHROPIC: '0' }),
    logger: silentLogger,
    providers: [...extra, vision],
    searcher,
    feedbackFile: null,
  });
  return { ...instance, vision };
}

/** Double de recherche web : renvoie la sortie fournie (ou lève). */
class FakeSearcher implements WebSearcher {
  readonly model = 'gemini-recherche';
  readonly calls: PromptInput[] = [];
  constructor(private readonly behaviour: () => ProviderOutput & { model: string }) {}
  isConfigured() {
    return true;
  }
  async generateGrounded(input: PromptInput): Promise<ProviderOutput & { model: string }> {
    this.calls.push(input);
    return this.behaviour();
  }
}

describe('Mode écran : lecture de la sortie du modèle', () => {
  it('écran lisible : question, propositions, réponse et explication', () => {
    const out = parseScreenOutput(JSON.stringify(READ));
    expect(out).toMatchObject({ answer: 'Requin', choiceIndex: 2, choiceIndices: [2], status: 'success' });
    expect(out?.screen).toEqual({
      reason: 'ok',
      question: READ.question,
      choices: READ.choices,
      multiple: false,
      explanation: READ.explication,
    });
  });

  it('écran illisible ou sans question : aucune réponse inventée', () => {
    for (const raison of ['illisible', 'aucune_question'] as const) {
      const out = parseScreenOutput(JSON.stringify({ ...READ, lisible: false, raison }));
      expect(out).toMatchObject({ answer: '', confidence: 0, status: 'unknown', choiceIndices: [] });
      expect(out?.screen).toMatchObject({ reason: raison, question: '', choices: [] });
    }
    // « lisible » mais sans question exploitable => illisible.
    expect(parseScreenOutput(JSON.stringify({ ...READ, question: '' }))?.screen?.reason).toBe('illisible');
  });

  it('index hors limites ignorés, JSON invalide rejeté', () => {
    expect(parseScreenOutput(JSON.stringify({ ...READ, choiceIndices: [9] }))?.choiceIndices).toEqual([]);
    expect(parseScreenOutput('pas du json')).toBeNull();
    expect(parseScreenOutput(JSON.stringify({ question: 'x' }))).toBeNull();
  });

  it('consigne dédiée et données minimales dans le message', () => {
    const input = { requestId: 'r', question: '', choices: [], language: 'fr', screen: true };
    expect(systemFor(input)).toBe(SCREEN_INSTRUCTION);
    expect(buildUserPrompt(input)).toContain('"language":"fr"');
    expect(SCREEN_INSTRUCTION).toMatch(/N'INVENTE JAMAIS/);
  });
});

describe('POST /api/v1/screen', () => {
  it('analyse la capture et renvoie le format structuré', async () => {
    const { app, vision } = setup(() => JSON.stringify(READ));
    const res = await request(app)
      .post('/api/v1/screen')
      .set('Origin', EXTENSION_ORIGIN)
      .send({ requestId: 'scr_1', image: IMAGE, language: 'auto' })
      .expect(200);
    expect(res.body).toMatchObject({
      requestId: 'scr_1',
      status: 'answered',
      question: READ.question,
      options: { A: 'Dauphin', B: 'Chauve-souris', C: 'Requin', D: 'Baleine' },
      answer: 'C',
      answerText: 'Requin',
      explanation: READ.explication,
      confidence: 0.96,
      provider: 'anthropic',
      cached: false,
    });
    expect(typeof res.body.processingTimeMs).toBe('number');
    expect(vision.calls[0]).toMatchObject({ screen: true, images: [{ mime: 'image/jpeg', data: IMAGE.data }] });
  });

  it('le texte cité fait foi si l’index est incohérent', async () => {
    const { app } = setup(() => JSON.stringify({ ...READ, choiceIndices: [1] }));
    const res = await request(app).post('/api/v1/screen').send({ requestId: 'scr_2', image: IMAGE, language: 'fr' }).expect(200);
    expect(res.body.answer).toBe('C');
  });

  it('la même capture n’est jamais analysée deux fois', async () => {
    const { app, vision } = setup(() => JSON.stringify(READ));
    await request(app).post('/api/v1/screen').send({ requestId: 'a', image: IMAGE, language: 'auto' }).expect(200);
    const second = await request(app).post('/api/v1/screen').send({ requestId: 'b', image: IMAGE, language: 'auto' }).expect(200);
    expect(second.body).toMatchObject({ requestId: 'b', cached: true, answer: 'C' });
    expect(vision.calls).toHaveLength(1);
  });

  it('écran illisible : statut « unreadable », réponse vide, pas de cache', async () => {
    const { app, vision } = setup(() => JSON.stringify({ ...READ, lisible: false, raison: 'illisible' }));
    const res = await request(app).post('/api/v1/screen').send({ requestId: 'c', image: IMAGE, language: 'auto' }).expect(200);
    expect(res.body).toMatchObject({ status: 'unreadable', answer: '', answerText: '', choiceIndices: [], confidence: 0 });
    await request(app).post('/api/v1/screen').send({ requestId: 'd', image: IMAGE, language: 'auto' }).expect(200);
    expect(vision.calls).toHaveLength(2);
  });

  it('seuls les modèles qui lisent les images sont sollicités', async () => {
    const blind = new ScreenProvider('groq', () => JSON.stringify(READ), false);
    const { app, vision } = setup(() => JSON.stringify(READ), [blind]);
    await request(app).post('/api/v1/screen').send({ requestId: 'e', image: IMAGE, language: 'auto' }).expect(200);
    expect(blind.calls).toHaveLength(0);
    expect(vision.calls).toHaveLength(1);
  });

  it('refuse une image invalide ou des champs inconnus', async () => {
    const { app } = setup(() => JSON.stringify(READ));
    await request(app).post('/api/v1/screen').send({ requestId: 'f', image: { mime: 'image/gif', data: IMAGE.data }, language: 'auto' }).expect(400);
    await request(app).post('/api/v1/screen').send({ requestId: 'g', image: { mime: 'image/jpeg', data: '<script>' }, language: 'auto' }).expect(400);
    await request(app).post('/api/v1/screen').send({ requestId: 'h', image: IMAGE, language: 'auto', question: 'x' }).expect(400);
  });
});

describe('Mode écran : recherche web de secours', () => {
  // Lecture d'écran incertaine : la question est lue mais la réponse n'est pas sûre.
  const UNCERTAIN = {
    ...READ,
    question: 'Qui a gagné Secret Story saison 11 ?',
    choices: ['Perrine', 'Mélanie', 'Adrien', 'Noré'],
    answer: 'Perrine',
    choiceIndices: [0],
    confidence: 0.4,
    status: 'uncertain',
  };

  it('réponse incertaine : la recherche web tranche et devient la réponse', async () => {
    const searcher = new FakeSearcher(() => ({
      answer: 'Mélanie',
      choiceIndices: [1],
      confidence: 0.95,
      status: 'success',
      language: 'fr',
      choiceIndex: 1,
      model: 'gemini-recherche',
    }));
    const { app, vision } = setup(() => JSON.stringify(UNCERTAIN), [], searcher);
    const res = await request(app).post('/api/v1/screen').send({ requestId: 's1', image: IMAGE, language: 'fr' }).expect(200);
    expect(searcher.calls[0]).toMatchObject({ question: UNCERTAIN.question, choices: UNCERTAIN.choices });
    expect(res.body).toMatchObject({ answer: 'B', answerText: 'Mélanie', answerStatus: 'success', provider: 'gemini' });
    expect(res.body.model).toContain('recherche web');
    expect(vision.calls).toHaveLength(1);
  });

  it('réponse sûre : aucune recherche web (vitesse préservée)', async () => {
    const searcher = new FakeSearcher(() => {
      throw new Error('ne doit pas être appelée');
    });
    const { app } = setup(() => JSON.stringify(READ), [], searcher);
    await request(app).post('/api/v1/screen').send({ requestId: 's2', image: IMAGE, language: 'fr' }).expect(200);
    expect(searcher.calls).toHaveLength(0);
  });

  it('recherche moins sûre : on garde la réponse de mémoire', async () => {
    const searcher = new FakeSearcher(() => ({
      answer: 'Adrien',
      choiceIndices: [2],
      confidence: 0.2,
      status: 'unknown',
      language: 'fr',
      choiceIndex: 2,
      model: 'gemini-recherche',
    }));
    const { app } = setup(() => JSON.stringify(UNCERTAIN), [], searcher);
    const res = await request(app).post('/api/v1/screen').send({ requestId: 's3', image: IMAGE, language: 'fr' }).expect(200);
    expect(searcher.calls).toHaveLength(1);
    expect(res.body).toMatchObject({ answer: 'A', answerText: 'Perrine', provider: 'anthropic' });
  });

  it('échec de la recherche : la réponse de mémoire est conservée', async () => {
    const searcher = new FakeSearcher(() => {
      throw new Error('réseau');
    });
    const { app } = setup(() => JSON.stringify(UNCERTAIN), [], searcher);
    const res = await request(app).post('/api/v1/screen').send({ requestId: 's4', image: IMAGE, language: 'fr' }).expect(200);
    expect(res.body).toMatchObject({ answer: 'A', provider: 'anthropic' });
  });
});

describe('Claude : crédit épuisé', () => {
  it('« credit balance is too low » met Claude en pause une heure (pas de nouvel essai inutile)', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const service = new AnthropicService({ apiKey: 'k', model: 'm', fetchImpl });
    await expect(
      service.generate({ requestId: 'r', question: 'Question ?', choices: [], language: 'fr' }, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'quota', retryAfterMs: 3_600_000 });
  });
});
