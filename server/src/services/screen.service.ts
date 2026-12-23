import { createHash } from 'node:crypto';
import type { ScreenResult, ScreenStatus } from '@quickanswer/shared';
import type { Logger } from '../utils/logger';
import type { ValidatedScreenRequest } from '../validators/answer.schema';
import type { ProviderOutput } from './ai/prompt';
import type { AiRouter } from './ai-router.service';
import type { CacheService } from './cache.service';
import { postProcess } from './question.service';

/** Résultat mis en cache (sans l'identifiant de requête ni le temps de traitement). */
export type CachedScreen = Omit<ScreenResult, 'requestId' | 'cached' | 'processingTimeMs'>;

const LETTERS = 'ABCDEFGHIJ';

/**
 * Mode « écran projeté » : une capture de l'écran du téléphone part vers un
 * modèle multimodal qui lit la question, ses propositions, et répond en un
 * seul appel (pas d'OCR séparé : plus rapide et plus fiable sur les polices
 * stylisées et les accents).
 *
 * Une capture identique (même octets) n'est jamais analysée deux fois.
 */
export class ScreenService {
  constructor(
    private readonly router: AiRouter,
    private readonly cache: CacheService<CachedScreen>,
    private readonly logger: Logger,
  ) {}

  async analyze(req: ValidatedScreenRequest, signal: AbortSignal): Promise<ScreenResult> {
    const started = Date.now();
    const key = createHash('sha256').update(req.language).update('\0').update(req.image.data).digest('hex');
    const hit = this.cache.get(key);
    if (hit) return { ...hit, requestId: req.requestId, cached: true, processingTimeMs: Date.now() - started };

    const { output, provider, model } = await this.router.generate(
      {
        requestId: req.requestId,
        question: '',
        choices: [],
        language: req.language,
        images: [{ mime: req.image.mime, data: req.image.data, label: "capture de l'écran du quiz" }],
        screen: true,
      },
      signal,
    );
    const value = toScreenResult(output as ProviderOutput, provider, model, req.language);
    // Écran sans question ou illisible : pas de cache (l'image suivante sera différente de toute façon).
    if (value.status === 'answered') this.cache.set(key, value);
    const processingTimeMs = Date.now() - started;
    this.logger.info('screen analyzed', {
      requestId: req.requestId,
      status: value.status,
      provider,
      choices: value.choices.length,
      ms: processingTimeMs,
    });
    return { ...value, requestId: req.requestId, cached: false, processingTimeMs };
  }
}

/** Assemble la réponse publique à partir de la sortie du modèle. */
export function toScreenResult(
  output: ProviderOutput,
  provider: ScreenResult['provider'],
  model: string,
  language: string,
): CachedScreen {
  const read = output.screen;
  const status: ScreenStatus = !read || read.reason === 'illisible' ? 'unreadable' : read.reason === 'aucune_question' ? 'no_question' : 'answered';
  if (!read || status !== 'answered') {
    return {
      status,
      question: '',
      choices: [],
      options: {},
      answer: '',
      answerText: '',
      choiceIndices: [],
      explanation: '',
      confidence: 0,
      answerStatus: 'unknown',
      provider,
      model,
    };
  }
  // Même cohérence texte / index que pour les quiz web (le texte cité fait foi).
  const fixed = postProcess(output, read.choices, provider, model, { multiple: read.multiple, language });
  const choices = read.choices.slice(0, LETTERS.length);
  const options = Object.fromEntries(choices.map((c, i) => [LETTERS[i]!, c]));
  const indices = fixed.choiceIndices.filter((i) => i < choices.length);
  return {
    status,
    question: read.question,
    choices,
    options,
    answer: indices.map((i) => LETTERS[i]).join(', '),
    answerText: fixed.answer,
    choiceIndices: indices,
    explanation: read.explanation,
    confidence: fixed.confidence,
    answerStatus: fixed.status,
    provider,
    model,
  };
}
