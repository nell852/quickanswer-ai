import type { ProviderHealth, ProviderName } from '@quickanswer/shared';
import type { ModelOutput } from '../validators/answer.schema';
import { AppError, Errors } from '../utils/app-error';
import type { Logger } from '../utils/logger';
import { type AiProvider, ProviderError, type PromptInput, deadlineSignal } from './ai/provider';

export interface AiRouterOptions {
  /** Délai total maximal (toutes tentatives). */
  timeoutMs: number;
  /** Délai maximal par tentative avant de basculer sur le fournisseur suivant. */
  attemptTimeoutMs: number;
  /** Pause appliquée à un fournisseur en quota dépassé (si l'API ne donne pas de délai). */
  quotaCooldownMs: number;
  /**
   * Requête de secours : si le fournisseur en cours n'a pas répondu après ce
   * délai, le suivant est interrogé EN PARALLÈLE et la première réponse valide
   * l'emporte (l'autre est annulée). 0 = désactivé (bascule séquentielle seule).
   */
  hedgeDelayMs?: number;
  /**
   * Budget de requêtes par minute et par fournisseur (0 ou absent = illimité).
   * Au-delà, le fournisseur n'est plus sollicité (ni en secours parallèle)
   * jusqu'à ce qu'une place se libère : on ne provoque jamais de 429.
   */
  rpm?: Partial<Record<ProviderName, number>>;
  /**
   * Double avis : après la première réponse, délai (depuis le début de la
   * question) pendant lequel on attend l'avis du second fournisseur.
   */
  consensusWaitMs?: number;
  /** Ordre strict : le premier fournisseur n'est jamais devancé pour cause de lenteur. */
  strictOrder?: boolean;
}

export interface GenerateOptions {
  /** Fournisseur à solliciter en premier (ex. l'arbitre qui raisonne le mieux). */
  prefer?: ProviderName;
  /** Pas de requête de secours en parallèle (appel coûteux, une seule réponse voulue). */
  noHedge?: boolean;
  /** Délai total accordé (par défaut : timeoutMs). */
  budgetMs?: number;
}

export interface RoutedOutput {
  output: ModelOutput;
  provider: ProviderName;
  model: string;
}

const AUTH_COOLDOWN_MS = 5 * 60_000;
/**
 * Pause après panne réseau / 5xx répétés. Courte, car sur un quiz rapide une
 * coupure Wi-Fi passagère (fréquente quand la recopie AirPlay et les appels IA
 * partagent le réseau) ne doit pas écarter un fournisseur plusieurs questions
 * de suite. Le compteur d'échecs se remet à zéro au premier succès.
 */
const OUTAGE_COOLDOWN_MS = 5_000;
const MIN_TIME_FOR_RETRY_MS = 1500;
const RPM_WINDOW_MS = 60_000;
/** Au-delà de cette latence récente, le fournisseur prioritaire cède sa place. */
const SLOW_MS = 1200;
/** Les mesures plus anciennes sont oubliées (le fournisseur a pu se rétablir). */
const LATENCY_MEMORY_MS = 5 * 60_000;
/** Si un fournisseur se libère dans ce délai, on patiente au lieu de refuser la question. */
const MAX_READY_WAIT_MS = 3000;
/** Après la première réponse, le second avis a toujours au moins ce délai. */
const MIN_SECOND_OPINION_MS = 500;

/**
 * Orchestration multi-fournisseurs (Groq, Gemini…) :
 *  - essaie les fournisseurs configurés dans l'ordre de priorité ;
 *  - bascule automatiquement sur le suivant en cas de quota (429), panne,
 *    délai dépassé ou réponse invalide ;
 *  - met en pause un fournisseur dont le quota est épuisé pour ne plus le
 *    solliciter inutilement (économie de tokens gratuits) ;
 *  - lance une requête de secours en parallèle si le premier fournisseur tarde
 *    (latence de queue maîtrisée : objectif < 2 s) ;
 *  - respecte un délai global et l'annulation par l'appelant.
 */
export class AiRouter {
  private readonly cooldownUntil = new Map<ProviderName, number>();
  private readonly consecutiveFailures = new Map<ProviderName, number>();
  /** Horodatage des appels récents (fenêtre glissante d'une minute). */
  private readonly recentCalls = new Map<ProviderName, number[]>();
  /** Latence récente lissée de chaque fournisseur. */
  private readonly latency = new Map<ProviderName, { ms: number; at: number }>();

  constructor(
    private readonly providers: AiProvider[],
    private readonly options: AiRouterOptions,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  configuredProviders(): AiProvider[] {
    return this.providers.filter((p) => p.isConfigured());
  }

  isAvailable(name: ProviderName): boolean {
    return (this.cooldownUntil.get(name) ?? 0) <= this.now();
  }

  private noteLatency(name: ProviderName, ms: number): void {
    const now = this.now();
    const prev = this.latency.get(name);
    const value = prev && now - prev.at < LATENCY_MEMORY_MS ? prev.ms * 0.6 + ms * 0.4 : ms;
    this.latency.set(name, { ms: value, at: now });
  }

  recentLatency(name: ProviderName): number | undefined {
    const entry = this.latency.get(name);
    return entry && this.now() - entry.at < LATENCY_MEMORY_MS ? entry.ms : undefined;
  }

  /** Vrai s'il reste de la place dans le budget de la minute en cours. */
  hasBudget(name: ProviderName): boolean {
    const limit = this.options.rpm?.[name] ?? 0;
    if (limit <= 0) return true;
    return this.callsInWindow(name).length < limit;
  }

  private callsInWindow(name: ProviderName): number[] {
    const since = this.now() - RPM_WINDOW_MS;
    const calls = (this.recentCalls.get(name) ?? []).filter((t) => t > since);
    this.recentCalls.set(name, calls);
    return calls;
  }

  private recordCall(name: ProviderName): void {
    if ((this.options.rpm?.[name] ?? 0) <= 0) return;
    this.callsInWindow(name).push(this.now());
  }

  private refundCall(name: ProviderName): void {
    const calls = this.recentCalls.get(name);
    if (calls?.length) calls.pop();
  }

  /** Secondes avant qu'un fournisseur redevienne utilisable (pause ou budget). */
  private secondsUntilReady(providers: AiProvider[]): number {
    const now = this.now();
    const waits = providers.map((p) => {
      const pause = (this.cooldownUntil.get(p.name) ?? 0) - now;
      const calls = this.callsInWindow(p.name);
      const budget = this.hasBudget(p.name) ? 0 : (calls[0] ?? now) + RPM_WINDOW_MS - now;
      return Math.max(pause, budget, 0);
    });
    return Math.max(1, Math.ceil(Math.min(...waits) / 1000));
  }

  health(): ProviderHealth[] {
    return this.providers.map((p) => {
      const until = this.cooldownUntil.get(p.name) ?? 0;
      const cooling = until > this.now();
      return {
        name: p.name,
        model: p.model,
        configured: p.isConfigured(),
        available: p.isConfigured() && !cooling,
        cooldownUntil: cooling ? until : null,
      };
    });
  }

  /** Fournisseurs disponibles ET dans leur budget (insister auprès d'un fournisseur en quota brûle des tokens). */
  private readyProviders(): AiProvider[] {
    return this.configuredProviders().filter((p) => this.isAvailable(p.name) && this.hasBudget(p.name));
  }

  /**
   * Attend qu'un fournisseur se libère si c'est l'affaire de quelques secondes
   * (budget de la minute) ; sinon refuse proprement (503 + délai conseillé).
   */
  private async waitForReady(input: PromptInput, signal: AbortSignal, budgetMs: number): Promise<AiProvider[]> {
    const configured = this.configuredProviders();
    if (configured.length === 0) throw Errors.noProvider();
    let ready = this.readyProviders();
    if (ready.length > 0) return ready;
    const waitMs = this.secondsUntilReady(configured) * 1000;
    if (waitMs <= Math.min(MAX_READY_WAIT_MS, budgetMs - MIN_TIME_FOR_RETRY_MS)) {
      this.logger.info('ai.wait_budget', { requestId: input.requestId, waitMs });
      await sleep(waitMs, signal);
      if (signal.aborted) throw Errors.cancelled();
      ready = this.readyProviders();
      if (ready.length > 0) return ready;
    }
    const retryAfter = this.secondsUntilReady(configured);
    this.logger.warn('ai.throttled', { requestId: input.requestId, retryAfterSec: retryAfter });
    throw Errors.aiUnavailable(retryAfter);
  }

  /**
   * Vote : jusqu'à `size` fournisseurs DIFFÉRENTS répondent EN PARALLÈLE à la
   * même question. Retourne les réponses obtenues (une seule si les autres sont
   * indisponibles, en échec ou trop lents). `decisive` permet de conclure sans
   * attendre les retardataires (ex. deux avis déjà d'accord). La comparaison
   * des réponses est faite par l'appelant.
   */
  async generatePanel(
    input: PromptInput,
    signal: AbortSignal,
    opts: { size?: number; decisive?: (answers: RoutedOutput[]) => boolean } = {},
  ): Promise<RoutedOutput[]> {
    const started = this.now();
    let ready = await this.waitForReady(input, signal, this.options.timeoutMs);
    // Seuls les modèles multimodaux voient les images : un avis « à l'aveugle » ne vaut rien.
    if (input.images?.length) ready = ready.filter((p) => p.supportsImages);
    const waitMs = this.options.consensusWaitMs ?? 2500;
    // Un votant d'appoint trop lent pour arriver à temps (modèles gratuits
    // engorgés…) n'est pas sollicité : il garderait son quota pour rien. Il reste
    // disponible en secours, et il est re-testé dès que sa mesure expire (5 min).
    const tooSlow = (p: AiProvider) => (this.recentLatency(p.name) ?? 0) > waitMs * 1.5;
    const panel = ready.filter((p, i) => i < 2 || !tooSlow(p)).slice(0, Math.max(1, opts.size ?? 3));
    if (panel.length < 2) {
      return [await this.generate(input, signal, { budgetMs: this.options.timeoutMs - (this.now() - started) })];
    }
    const deadline = deadlineSignal(Math.min(this.options.attemptTimeoutMs, this.options.timeoutMs));
    const overall = AbortSignal.any([signal, deadline.signal]);
    const controllers = panel.map(() => new AbortController());
    const starts = panel.map(() => this.now());
    const results: Array<RoutedOutput | undefined> = [];
    const errors: unknown[] = [];

    try {
      await new Promise<void>((resolve) => {
        let pending = panel.length;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = () => {
          clearTimeout(timer);
          overall.removeEventListener('abort', done);
          resolve();
        };
        overall.addEventListener('abort', done, { once: true });
        panel.forEach((provider, i) => {
          this.attempt(provider, input, AbortSignal.any([overall, controllers[i]!.signal])).then(
            (result) => {
              results[i] = result;
              if (--pending === 0) return done();
              const answers = results.filter((r): r is RoutedOutput => !!r);
              if (opts.decisive?.(answers)) return done();
              // Premier avis reçu : les autres ont encore un peu de temps, pas plus.
              if (!timer) {
                const left = Math.max(MIN_SECOND_OPINION_MS, waitMs - (this.now() - started));
                timer = setTimeout(done, left);
              }
            },
            (err: unknown) => {
              errors[i] = err;
              if (--pending === 0) done();
            },
          );
        });
      });
    } finally {
      deadline.clear();
      // Avis trop lents ou devenus inutiles : abandonnés (économie de tokens).
      panel.forEach((provider, i) => {
        if (results[i] || errors[i] !== undefined) return;
        const waited = this.now() - starts[i]!;
        if (waited > (this.recentLatency(provider.name) ?? 0)) this.noteLatency(provider.name, waited);
        controllers[i]!.abort(new DOMException('Avis non nécessaire.', 'AbortError'));
      });
    }

    if (signal.aborted) throw Errors.cancelled();
    const answers = results.filter((r): r is RoutedOutput => !!r);
    if (answers.length > 0) return answers;

    // Tous ont échoué : dernière chance via le routage classique s'il reste du temps.
    const left = this.options.timeoutMs - (this.now() - started);
    const lastError = errors.find((e) => e instanceof ProviderError) as ProviderError | undefined;
    // (Seulement après une panne passagère : relancer après un quota est inutile.)
    const transient = errors.some(
      (e) => e instanceof ProviderError && (e.kind === 'unavailable' || e.kind === 'invalid_response' || e.kind === 'timeout'),
    );
    if (transient && left > MIN_TIME_FOR_RETRY_MS && this.readyProviders().length > 0) {
      return [await this.generate(input, signal, { budgetMs: left })];
    }
    throw this.toAppError(lastError);
  }

  /** Compatibilité : vote à deux. */
  generatePair(input: PromptInput, signal: AbortSignal): Promise<RoutedOutput[]> {
    return this.generatePanel(input, signal, { size: 2 });
  }

  /** Un appel à un fournisseur, avec la comptabilité (budget, latence, pannes). */
  private async attempt(provider: AiProvider, input: PromptInput, signal: AbortSignal): Promise<RoutedOutput> {
    this.recordCall(provider.name);
    const start = this.now();
    try {
      const output = await provider.generate(inputFor(provider, input), signal);
      this.consecutiveFailures.set(provider.name, 0);
      this.noteLatency(provider.name, this.now() - start);
      const { model, ...rest } = output;
      return { output: rest, provider: provider.name, model: model ?? provider.model };
    } catch (err) {
      const error =
        err instanceof ProviderError ? err : new ProviderError(provider.name, 'unavailable', 'Erreur inattendue du fournisseur.');
      // Serveur surchargé (503) : la requête n'a pas été traitée, elle ne compte
      // pas dans le budget de la minute (sinon une surcharge bloque tout).
      if (error.kind === 'unavailable' && error.httpStatus !== undefined) this.refundCall(provider.name);
      if (!signal.aborted || error.kind === 'timeout') {
        this.registerFailure(provider.name, error);
        if (error.kind === 'unavailable' || error.kind === 'timeout') {
          this.noteLatency(provider.name, this.now() - start + 2000);
        }
        this.logger.warn('ai.attempt_failed', {
          requestId: input.requestId,
          provider: provider.name,
          kind: error.kind,
          httpStatus: error.httpStatus,
          ...(error.kind === 'bad_request' ? { detail: error.message } : {}),
          latencyMs: this.now() - start,
        });
      }
      throw error;
    }
  }

  async generate(input: PromptInput, signal: AbortSignal, opts: GenerateOptions = {}): Promise<RoutedOutput> {
    const budgetMs = Math.max(1, Math.min(opts.budgetMs ?? this.options.timeoutMs, this.options.timeoutMs));
    const ready = await this.waitForReady(input, signal, budgetMs);
    const queue = [...ready];
    const preferred = opts.prefer ? queue.findIndex((p) => p.name === opts.prefer) : -1;
    if (preferred > 0) queue.unshift(...queue.splice(preferred, 1));
    // Question avec images : les modèles qui savent les lire passent en premier.
    if (input.images?.length) {
      queue.sort((a, b) => Number(!!b.supportsImages) - Number(!!a.supportsImages));
      // Seul le modèle multimodal voit l'image : en cas de lenteur ou de 503
      // passagère, il est relancé en parallèle plutôt que de répondre à l'aveugle.
      if (queue[0]?.supportsImages) queue.splice(1, 0, queue[0]);
    } else if (queue.length >= 2 && preferred === -1 && !this.options.strictOrder) {
      // Le prioritaire est lent en ce moment (surcharge) : le plus rapide passe
      // devant, l'autre reste en secours parallèle. Objectif : réponse < 2 s.
      const first = this.recentLatency(queue[0]!.name);
      const second = this.recentLatency(queue[1]!.name);
      if (first !== undefined && first > SLOW_MS && (second === undefined || second < first)) {
        this.logger.info('ai.reorder', { requestId: input.requestId, slow: queue[0]!.name, slowMs: Math.round(first) });
        [queue[0], queue[1]] = [queue[1]!, queue[0]!];
      }
    }

    const startedAt = this.now();
    const deadline = deadlineSignal(budgetMs);
    const overall = AbortSignal.any([signal, deadline.signal]);
    const remaining = () => budgetMs - (this.now() - startedAt);

    try {
      // Ordre strict : aucune requête de secours parallèle ne peut devancer le
      // premier fournisseur ; les suivants ne servent qu'en cas d'échec.
      return await this.runQueue(
        queue,
        input,
        signal,
        overall,
        deadline.signal,
        remaining,
        opts.noHedge || this.options.strictOrder ? 0 : undefined,
      );
    } finally {
      deadline.clear();
    }
  }

  private runQueue(
    queue: AiProvider[],
    input: PromptInput,
    signal: AbortSignal,
    overall: AbortSignal,
    deadline: AbortSignal,
    remaining: () => number,
    hedgeOverride?: number,
  ): Promise<RoutedOutput> {
    return new Promise<RoutedOutput>((resolve, reject) => {
      const hedgeDelay = hedgeOverride ?? this.options.hedgeDelayMs ?? 0;
      const running = new Map<AbortController, { name: ProviderName; start: number }>();
      let lastError: ProviderError | undefined;
      let retried = false;
      let settled = false;
      let hedgeTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = (settle: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(hedgeTimer);
        signal.removeEventListener('abort', onCancel);
        // Les tentatives perdantes sont annulées (économie de tokens). Leur temps
        // d'attente compte comme latence minimale : un fournisseur lent est repéré.
        for (const [controller, run] of running) {
          // Borne basse : n'augmente l'estimation que si l'attente la dépasse
          // (un perdant interrompu tôt n'est pas « rapide » pour autant).
          const waited = this.now() - run.start;
          if (waited > (this.recentLatency(run.name) ?? 0)) this.noteLatency(run.name, waited);
          controller.abort(new DOMException('Réponse déjà obtenue.', 'AbortError'));
        }
        settle();
      };
      const onCancel = () => finish(() => reject(Errors.cancelled()));
      signal.addEventListener('abort', onCancel, { once: true });

      const failIfIdle = () => {
        if (!settled && running.size === 0 && queue.length === 0) {
          finish(() => reject(signal.aborted ? Errors.cancelled() : this.toAppError(lastError)));
        }
      };

      const launchNext = (hedged = false) => {
        if (settled) return;
        if (signal.aborted) return onCancel();
        if (deadline.aborted || remaining() <= 0) queue.length = 0;
        // Un fournisseur qui a épuisé son budget entre-temps est sauté.
        while (queue.length > 0 && (!this.hasBudget(queue[0]!.name) || !this.isAvailable(queue[0]!.name))) queue.shift();
        const provider = queue.shift();
        if (!provider) return failIfIdle();
        this.recordCall(provider.name);

        const controller = new AbortController();
        running.set(controller, { name: provider.name, start: this.now() });
        const attempt = deadlineSignal(Math.max(1, Math.min(this.options.attemptTimeoutMs, remaining())));
        const attemptSignal = AbortSignal.any([overall, attempt.signal, controller.signal]);
        const attemptStart = this.now();
        if (hedged) this.logger.info('ai.hedge', { requestId: input.requestId, provider: provider.name, afterMs: hedgeDelay });

        clearTimeout(hedgeTimer);
        // Pas de secours en parallèle vers un modèle sans vision pour une question à images
        // (il répondrait sans voir l'image) : il ne sert qu'en dernier recours, après un échec.
        const nextCanHedge = queue.length > 0 && (!input.images?.length || !!queue[0]?.supportsImages);
        if (hedgeDelay > 0 && nextCanHedge) {
          hedgeTimer = setTimeout(() => launchNext(true), Math.min(hedgeDelay, Math.max(0, remaining())));
        }

        provider
          .generate(inputFor(provider, input), attemptSignal)
          .then(
            (output) => {
              this.consecutiveFailures.set(provider.name, 0);
              running.delete(controller);
              this.noteLatency(provider.name, this.now() - attemptStart);
              this.logger.debug('ai.success', {
                requestId: input.requestId,
                provider: provider.name,
                latencyMs: this.now() - attemptStart,
                hedged,
              });
              const { model, ...rest } = output;
              finish(() => resolve({ output: rest, provider: provider.name, model: model ?? provider.model }));
            },
            (err: unknown) => {
              if (settled) return; // Perdant annulé : ce n'est pas une panne.
              const error =
                err instanceof ProviderError
                  ? err
                  : new ProviderError(provider.name, 'unavailable', 'Erreur inattendue du fournisseur.');
              lastError = error;
              if (signal.aborted) return onCancel();
              if (error.kind === 'unavailable' && error.httpStatus !== undefined) this.refundCall(provider.name);
              this.registerFailure(provider.name, error);
              // Panne ou surcharge (503, délai) : fortement pénalisé pour les prochaines questions.
              if (error.kind === 'unavailable' || error.kind === 'timeout') {
                this.noteLatency(provider.name, this.now() - attemptStart + 2000);
              }
              this.logger.warn('ai.attempt_failed', {
                requestId: input.requestId,
                provider: provider.name,
                kind: error.kind,
                httpStatus: error.httpStatus,
                ...(error.kind === 'bad_request' ? { detail: error.message } : {}),
                latencyMs: this.now() - attemptStart,
              });

              running.delete(controller);
              // Une seule nouvelle tentative sur le dernier fournisseur pour une erreur transitoire.
              const transient = error.kind === 'unavailable' || error.kind === 'invalid_response';
              if (queue.length === 0 && running.size === 0 && transient && !retried && remaining() > MIN_TIME_FOR_RETRY_MS) {
                retried = true;
                queue.push(provider);
                setTimeout(() => launchNext(), 200);
                return;
              }
              // Bascule immédiate sur le fournisseur suivant (s'il en reste).
              if (queue.length > 0) launchNext();
              else failIfIdle();
            },
          )
          .finally(() => {
            attempt.clear();
            running.delete(controller);
          });
      };

      launchNext();
    });
  }

  private registerFailure(name: ProviderName, error: ProviderError) {
    const now = this.now();
    if (error.kind === 'quota') {
      const pause = error.retryAfterMs ?? this.options.quotaCooldownMs;
      this.cooldownUntil.set(name, now + pause);
      this.logger.warn('ai.provider_paused', { provider: name, reason: 'quota', pauseMs: pause });
      return;
    }
    if (error.kind === 'auth') {
      this.cooldownUntil.set(name, now + AUTH_COOLDOWN_MS);
      this.logger.error('ai.provider_paused', {
        provider: name,
        reason: 'auth',
        hint: 'Vérifiez la clé API dans le fichier .env',
      });
      return;
    }
    if (error.kind === 'unavailable' || error.kind === 'timeout') {
      const count = (this.consecutiveFailures.get(name) ?? 0) + 1;
      this.consecutiveFailures.set(name, count);
      if (count >= 3) {
        this.cooldownUntil.set(name, now + OUTAGE_COOLDOWN_MS);
        this.consecutiveFailures.set(name, 0);
        this.logger.warn('ai.provider_paused', { provider: name, reason: 'outage', pauseMs: OUTAGE_COOLDOWN_MS });
      }
    }
  }

  private toAppError(error: ProviderError | undefined): AppError {
    if (!error) return Errors.aiTimeout();
    switch (error.kind) {
      case 'timeout':
      case 'aborted':
        return Errors.aiTimeout();
      case 'invalid_response':
        return Errors.aiInvalid();
      case 'quota': {
        const until = Math.min(
          ...this.configuredProviders().map((p) => this.cooldownUntil.get(p.name) ?? this.now()),
        );
        return Errors.aiUnavailable(Math.max(1, Math.ceil((until - this.now()) / 1000)));
      }
      default:
        return Errors.aiUnavailable();
    }
  }
}

/** Images retirées pour un modèle sans vision (il est prévenu qu'il en manque). */
function inputFor(provider: AiProvider, input: PromptInput): PromptInput {
  if (!input.images?.length || provider.supportsImages) return input;
  const { images, ...rest } = input;
  return { ...rest, unreadImages: images.length };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
