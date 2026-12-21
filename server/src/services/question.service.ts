import type { AnswerResult, ProviderName } from '@quickanswer/shared';
import type { ModelOutput, ValidatedAnswerRequest } from '../validators/answer.schema';
import { Errors } from '../utils/app-error';
import type { Logger } from '../utils/logger';
import { canonicalize, questionCacheKey } from '../utils/text';
import type { AiRouter } from './ai-router.service';
import type { CacheService } from './cache.service';

export interface CachedAnswer {
  answer: string;
  confidence: number;
  status: AnswerResult['status'];
  language: string;
  choiceIndex: number | null;
  choiceIndices: number[];
  provider: ProviderName;
  model: string;
}

interface InFlight {
  promise: Promise<CachedAnswer>;
  controller: AbortController;
  waiters: number;
}

/** Seuil sous lequel une réponse "success" est requalifiée en "uncertain". */
const UNCERTAIN_THRESHOLD = 0.5;

/**
 * Traitement métier d'une question :
 * cache → mutualisation des requêtes identiques simultanées → routeur IA →
 * post-traitement (cohérence QCM, confiance) → mise en cache.
 */
export class QuestionService {
  private readonly inflight = new Map<string, InFlight>();

  constructor(
    private readonly router: AiRouter,
    private readonly cache: CacheService<CachedAnswer>,
    private readonly logger: Logger,
  ) {}

  async answer(req: ValidatedAnswerRequest, signal: AbortSignal): Promise<AnswerResult> {
    const started = performance.now();
    const key = questionCacheKey(req.question, req.choices, req.language, req.context, req.multiple, req.images);

    const hit = this.cache.get(key);
    if (hit) {
      this.logger.info('answer.cache_hit', { requestId: req.requestId });
      return this.toResult(req.requestId, hit, true, started);
    }

    let entry = this.inflight.get(key);
    if (!entry) {
      const controller = new AbortController();
      const promise = this.router
        .generate(
          {
            requestId: req.requestId,
            question: req.question,
            choices: req.choices,
            language: req.language,
            context: req.context,
            multiple: req.multiple,
            images: req.images,
          },
          controller.signal,
        )
        .then(({ output, provider, model }) => {
          const value = postProcess(output, req.choices, provider, model, {
            multiple: req.multiple,
            language: req.language,
          });
          if (value.status !== 'unknown') this.cache.set(key, value);
          return value;
        })
        .finally(() => this.inflight.delete(key));
      entry = { promise, controller, waiters: 0 };
      this.inflight.set(key, entry);
    }

    entry.waiters++;
    const current = entry;
    try {
      const value = await raceWithSignal(current.promise, signal, () => {
        // Si plus personne n'attend cette réponse, on annule l'appel IA (économie de tokens).
        current.waiters--;
        if (current.waiters <= 0) current.controller.abort();
      });
      return this.toResult(req.requestId, value, false, started);
    } finally {
      if (!signal.aborted) current.waiters--;
    }
  }

  private toResult(requestId: string, v: CachedAnswer, cached: boolean, started: number): AnswerResult {
    return {
      requestId,
      answer: v.answer,
      confidence: v.confidence,
      status: v.status,
      language: v.language,
      choiceIndex: v.choiceIndex,
      choiceIndices: v.choiceIndices,
      provider: v.provider,
      model: v.model,
      cached,
      latencyMs: Math.round(performance.now() - started),
    };
  }
}

export function postProcess(
  output: ModelOutput,
  choices: string[],
  provider: ProviderName,
  model: string,
  options: { multiple?: boolean; language?: string } = {},
): CachedAnswer {
  let indices = output.choiceIndices ?? (output.choiceIndex != null ? [output.choiceIndex] : []);
  let answer = output.answer;

  if (choices.length > 0) {
    const canonicalChoices = choices.map(canonicalize);
    if (indices.length === 0) {
      // Index absent : on retrouve la (les) proposition(s) à partir du texte.
      const parts = options.multiple ? answer.split(/\s*[;\n]\s*/) : [answer];
      indices = parts.map((p) => canonicalChoices.indexOf(canonicalize(p))).filter((i) => i !== -1);
    }
    // QCM à réponse unique : une seule proposition, celle que le modèle a citée en premier.
    if (!options.multiple && indices.length > 1) {
      indices = [output.choiceIndex ?? indices[0]!];
    }
    indices = [...new Set(indices)].filter((i) => i >= 0 && i < choices.length);
    // Texte affiché = texte exact des propositions (le modèle reformule parfois).
    const placeholder = /^…(?: ; …)*$/.test(answer);
    if (indices.length > 0 && (placeholder || output.status === 'success' || output.status === 'uncertain')) {
      answer = indices.map((i) => choices[i]).join(' ; ');
    }
  } else {
    indices = [];
  }

  let status = output.status;
  if (status === 'success' && output.confidence < UNCERTAIN_THRESHOLD) status = 'uncertain';

  const language =
    output.language && output.language !== 'und' ? output.language : options.language && options.language !== 'auto' ? options.language : 'und';

  return {
    answer,
    confidence: Math.round(output.confidence * 100) / 100,
    status,
    language,
    choiceIndex: indices[0] ?? null,
    choiceIndices: [...indices].sort((a, b) => a - b),
    provider,
    model,
  };
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal, onAbort: () => void): Promise<T> {
  if (signal.aborted) {
    onAbort();
    return Promise.reject(Errors.cancelled());
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      onAbort();
      reject(Errors.cancelled());
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', abort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', abort);
        reject(e);
      },
    );
  });
}
