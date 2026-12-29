import { createHash } from 'node:crypto';
import type { ScreenResult, ScreenStatus } from '@quickanswer/shared';
import type { Logger } from '../utils/logger';
import type { ValidatedScreenRequest } from '../validators/answer.schema';
import type { ProviderOutput } from './ai/prompt';
import type { PromptInput } from './ai/provider';
import type { AiRouter } from './ai-router.service';
import type { CacheService } from './cache.service';
import { postProcess } from './question.service';

/** Résultat mis en cache (sans l'identifiant de requête ni le temps de traitement). */
export type CachedScreen = Omit<ScreenResult, 'requestId' | 'cached' | 'processingTimeMs'>;

/**
 * Fournisseur de recherche web (Gemini + Google Search). Utilisé en secours
 * quand la lecture d'écran produit une réponse de mémoire incertaine.
 */
export interface WebSearcher {
  readonly model: string;
  isConfigured(): boolean;
  generateGrounded(input: PromptInput, signal: AbortSignal): Promise<ProviderOutput & { model: string }>;
}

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
    /** Recherche web de secours (null = désactivée). */
    private readonly searcher: WebSearcher | null = null,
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
    const read = (output as ProviderOutput).screen;
    let value = toScreenResult(output as ProviderOutput, provider, model, req.language);

    // Réponse de mémoire incertaine : on relance une recherche web pour trancher.
    if (
      this.searcher?.isConfigured() &&
      value.status === 'answered' &&
      value.answerStatus !== 'success' &&
      value.question.length >= 3
    ) {
      const grounded = await this.search(req, value, read?.multiple === true, signal);
      if (grounded) value = grounded;
    }

    // Écran sans question ou illisible : pas de cache (l'image suivante sera différente de toute façon).
    if (value.status === 'answered') this.cache.set(key, value);
    const processingTimeMs = Date.now() - started;
    this.logger.info('screen analyzed', {
      requestId: req.requestId,
      status: value.status,
      provider: value.provider,
      choices: value.choices.length,
      ms: processingTimeMs,
    });
    return { ...value, requestId: req.requestId, cached: false, processingTimeMs };
  }

  /**
   * Interroge la recherche web avec la question déjà lue. On ne remplace la
   * réponse de mémoire que si la recherche est plus sûre (statut « success »
   * ou confiance supérieure), sinon on garde la lecture d'origine.
   */
  private async search(
    req: ValidatedScreenRequest,
    base: CachedScreen,
    multiple: boolean,
    signal: AbortSignal,
  ): Promise<CachedScreen | null> {
    const started = Date.now();
    try {
      const grounded = await this.searcher!.generateGrounded(
        {
          requestId: req.requestId,
          question: base.question,
          choices: base.choices,
          language: req.language,
          multiple,
        },
        signal,
      );
      const better = grounded.status === 'success' || grounded.confidence > base.confidence;
      this.logger.info('screen web search', {
        requestId: req.requestId,
        before: base.answerStatus,
        after: grounded.status,
        used: better,
        ms: Date.now() - started,
      });
      if (!better) return null;
      // On réinjecte la lecture d'écran (question/propositions/explication) pour
      // réutiliser le même assemblage que la réponse de mémoire.
      grounded.screen = {
        reason: 'ok',
        question: base.question,
        choices: base.choices,
        multiple,
        explanation: base.explanation,
      };
      return toScreenResult(grounded, 'gemini', `${grounded.model} + recherche web`, req.language);
    } catch (err) {
      // La recherche est un secours : en cas d'échec on conserve la réponse de mémoire.
      this.logger.warn('screen web search failed', {
        requestId: req.requestId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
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
