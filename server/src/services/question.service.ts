import type { AnswerResult, ProviderName } from '@quickanswer/shared';
import type { ModelOutput, ValidatedAnswerRequest } from '../validators/answer.schema';
import { Errors } from '../utils/app-error';
import type { Logger } from '../utils/logger';
import { canonicalize, questionCacheKey } from '../utils/text';
import type { AiRouter, RoutedOutput } from './ai-router.service';
import type { PromptInput } from './ai/provider';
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
/** Temps minimal restant pour lancer un arbitrage (sinon on garde le meilleur avis). */
const MIN_ARBITRATION_MS = 1500;
/** Durée maximale d'un arbitrage (la question entière doit tenir en ~6 s). */
const MAX_ARBITRATION_MS = 4500;
/** Objectif de durée totale d'une question (le joueur a ~8 s pour cliquer). */
const TARGET_TOTAL_MS = 6500;
/** Fournisseur arbitre préféré : modèle à raisonnement (gpt-oss). */
const ARBITER: ProviderName = 'groq';

export interface QuestionServiceOptions {
  /**
   * Double avis : deux IA répondent en parallèle ; si elles divergent, un
   * arbitre qui raisonne davantage tranche. Une seule réponse finale est renvoyée.
   */
  consensus?: boolean;
  /** Délai total accordé à une question (par défaut 10 s). */
  timeoutMs?: number;
}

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
    private readonly options: QuestionServiceOptions = {},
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
      const input: PromptInput = {
        requestId: req.requestId,
        question: req.question,
        choices: req.choices,
        language: req.language,
        context: req.context,
        multiple: req.multiple,
        images: req.images,
      };
      const promise = (this.options.consensus ? this.consensus(input, controller.signal) : this.single(input, controller.signal))
        .then((value) => {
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

  private async single(input: PromptInput, signal: AbortSignal): Promise<CachedAnswer> {
    const { output, provider, model } = await this.router.generate(input, signal);
    return postProcess(output, input.choices, provider, model, { multiple: input.multiple, language: input.language });
  }

  /**
   * Double avis + arbitrage. Deux modèles différents qui donnent la même réponse
   * se trompent rarement ensemble ; s'ils divergent, un troisième appel avec
   * davantage de réflexion tranche. Une seule réponse finale est renvoyée :
   * jamais de réponse provisoire qui serait corrigée ensuite.
   */
  private async consensus(input: PromptInput, signal: AbortSignal): Promise<CachedAnswer> {
    const started = performance.now();
    const isMcq = input.choices.length > 0;
    const opts = { multiple: input.multiple, language: input.language };
    const toOpinion = (r: RoutedOutput) => postProcess(r.output, input.choices, r.provider, r.model, opts);
    const opinions = (
      await this.router.generatePanel(input, signal, {
        // Deux avis déjà d'accord : la majorité est acquise, inutile d'attendre le troisième.
        decisive: (answers) => tally(answers.map(toOpinion), isMcq).kind === 'agree',
      })
    ).map(toOpinion);
    if (opinions.length === 1) {
      this.logger.info('answer.consensus', { requestId: input.requestId, outcome: 'single', provider: opinions[0]!.provider });
      return opinions[0]!;
    }
    const verdict = tally(opinions, isMcq);
    if (verdict.kind !== 'conflict') {
      this.logger.info('answer.consensus', {
        requestId: input.requestId,
        outcome: verdict.kind,
        voters: opinions.map((o) => o.provider).join(','),
        ...(verdict.kind === 'agree' && verdict.dissent ? { dissent: verdict.dissent } : {}),
      });
      return verdict.value;
    }
    const contenders = verdict.contenders;

    // Avis divergents : arbitrage avec réflexion approfondie.
    const elapsed = performance.now() - started;
    const left = Math.min((this.options.timeoutMs ?? 10_000) - elapsed, TARGET_TOTAL_MS - elapsed);
    // À défaut d'arbitrage : l'avis le plus sûr, mais signalé comme incertain.
    const fallback: CachedAnswer = { ...contenders.reduce(bestOf), status: 'uncertain' };
    if (left < MIN_ARBITRATION_MS) {
      this.logger.warn('answer.consensus', { requestId: input.requestId, outcome: 'conflict_no_time' });
      return fallback;
    }
    try {
      const review = contenders.map((o) => ({ answer: o.answer, choiceIndices: o.choiceIndices }));
      const arbiter = await this.router.generate({ ...input, review }, signal, {
        prefer: ARBITER,
        noHedge: true,
        budgetMs: Math.min(left, MAX_ARBITRATION_MS),
      });
      const value = postProcess(arbiter.output, input.choices, arbiter.provider, arbiter.model, opts);
      const sides = contenders.filter((o) => sameAnswer(o, value, isMcq));
      this.logger.info('answer.consensus', {
        requestId: input.requestId,
        outcome: 'arbitrated',
        arbiter: arbiter.provider,
        sidedWith: sides.map((o) => o.provider).join(',') || 'aucun',
      });
      if (value.status === 'unknown' || !value.answer) return fallback;
      // L'arbitre rejoint l'un des deux avis : majorité de 2 contre 1.
      if (sides.length > 0) {
        const confidence = Math.max(value.confidence, ...sides.map((o) => o.confidence));
        return { ...value, confidence: round2(confidence), status: confidence >= UNCERTAIN_THRESHOLD ? 'success' : 'uncertain' };
      }
      return value;
    } catch (err) {
      if (signal.aborted) throw err;
      this.logger.warn('answer.consensus', { requestId: input.requestId, outcome: 'arbiter_failed' });
      return fallback;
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
    // Proposition(s) citée(s) en toutes lettres dans "answer" (texte exact et sans doublon).
    const parts = options.multiple ? answer.split(/\s*[;\n]\s*/) : [answer];
    const fromText = parts.map((p) => {
      const c = canonicalize(p);
      return canonicalChoices.filter((x) => x === c).length === 1 ? canonicalChoices.indexOf(c) : -1;
    });
    const textIndices = fromText.every((i) => i !== -1) ? [...new Set(fromText)].sort((a, b) => a - b) : [];
    if (indices.length === 0) {
      // Index absent : on retrouve la (les) proposition(s) à partir du texte.
      indices = fromText.filter((i) => i !== -1);
    } else if (
      textIndices.length > 0 &&
      textIndices.join(',') !== [...new Set(indices)].sort((a, b) => a - b).join(',')
    ) {
      // Le modèle a écrit la bonne proposition mais un index incohérent (décalage
      // d'une case, comptage à partir de 1…) : le texte, explicite, fait foi.
      indices = textIndices;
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

type Verdict =
  | { kind: 'agree'; value: CachedAnswer; dissent?: string }
  | { kind: 'one_known'; value: CachedAnswer }
  | { kind: 'conflict'; contenders: CachedAnswer[] };

/** Deux avis donnent-ils la même réponse ? */
export function sameAnswer(a: CachedAnswer, b: CachedAnswer, isMcq: boolean): boolean {
  if (isMcq && a.choiceIndices.length > 0 && b.choiceIndices.length > 0) {
    return a.choiceIndices.join(',') === b.choiceIndices.join(',');
  }
  const x = canonicalize(a.answer);
  const y = canonicalize(b.answer);
  if (!x || !y) return false;
  if (x === y) return true;
  // Nombres : « 391 » = « 391,0 » = « 391 m² ».
  const nx = numberIn(x);
  const ny = numberIn(y);
  if (nx !== null && ny !== null) return nx === ny;
  // Réponse courte contenue dans l'autre (« Paris » / « la ville de Paris »).
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 3 && new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(short)}([^\\p{L}\\p{N}]|$)`, 'u').test(long);
}

/** Compare deux avis : accord, un seul avis exploitable, ou conflit à arbitrer. */
export function compareOpinions(a: CachedAnswer, b: CachedAnswer, isMcq: boolean): Verdict {
  return tally([a, b], isMcq);
}

/**
 * Dépouille un vote : la réponse donnée par au moins deux modèles l'emporte
 * (majorité) ; un seul avis exploitable = cet avis ; tous différents = conflit.
 */
export function tally(opinions: CachedAnswer[], isMcq: boolean): Verdict {
  const known = opinions.filter((o) => o.status !== 'unknown' && !!o.answer && (!isMcq || o.choiceIndices.length > 0));
  if (known.length === 0) return { kind: 'one_known', value: opinions[0]! };
  if (known.length === 1) return { kind: 'one_known', value: known[0]! };
  // Regroupe les avis identiques.
  const groups: CachedAnswer[][] = [];
  for (const o of known) {
    const group = groups.find((g) => sameAnswer(g[0]!, o, isMcq));
    if (group) group.push(o);
    else groups.push([o]);
  }
  groups.sort((x, y) => y.length - x.length);
  const top = groups[0]!;
  if (top.length < 2 || groups[1]?.length === top.length) {
    return { kind: 'conflict', contenders: groups.map((g) => g.reduce(bestOf)) };
  }
  // Plusieurs modèles indépendants d'accord : la confiance est renforcée.
  const best = top.reduce(bestOf);
  const dissenters = groups.slice(1).flat();
  const bonus = dissenters.length === 0 ? 0.1 * (top.length - 1) : 0.05;
  const confidence = Math.min(1, Math.max(...top.map((o) => o.confidence)) + bonus);
  const allDoubt = top.every((o) => o.status !== 'success');
  const status: CachedAnswer['status'] =
    best.status === 'ambiguous' && allDoubt ? 'ambiguous' : confidence >= UNCERTAIN_THRESHOLD ? 'success' : 'uncertain';
  return {
    kind: 'agree',
    value: { ...best, confidence: round2(confidence), status },
    ...(dissenters.length ? { dissent: dissenters.map((o) => o.provider).join(',') } : {}),
  };
}

/** L'avis le plus sûr de lui. */
function bestOf(a: CachedAnswer, b: CachedAnswer): CachedAnswer {
  const rank = (o: CachedAnswer) => (o.status === 'success' ? 1 : 0) + o.confidence;
  return rank(b) > rank(a) ? b : a;
}

function numberIn(text: string): number | null {
  const m = /^[^\d-]*(-?\d+(?:[.,]\d+)?)\D*$/.exec(text);
  return m ? Number(m[1]!.replace(',', '.')) : null;
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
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
