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
}

export interface RoutedOutput {
  output: ModelOutput;
  provider: ProviderName;
  model: string;
}

const AUTH_COOLDOWN_MS = 5 * 60_000;
const OUTAGE_COOLDOWN_MS = 15_000;
const MIN_TIME_FOR_RETRY_MS = 1500;
const RPM_WINDOW_MS = 60_000;
/** Au-delà de cette latence récente, le fournisseur prioritaire cède sa place. */
const SLOW_MS = 1200;
/** Les mesures plus anciennes sont oubliées (le fournisseur a pu se rétablir). */
const LATENCY_MEMORY_MS = 5 * 60_000;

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

  async generate(input: PromptInput, signal: AbortSignal): Promise<RoutedOutput> {
    const configured = this.configuredProviders();
    if (configured.length === 0) throw Errors.noProvider();

    // Seuls les fournisseurs disponibles ET dans leur budget sont sollicités :
    // insister auprès d'un fournisseur en quota ne fait que brûler des tokens.
    const ready = configured.filter((p) => this.isAvailable(p.name) && this.hasBudget(p.name));
    if (ready.length === 0) {
      const retryAfter = this.secondsUntilReady(configured);
      this.logger.warn('ai.throttled', { requestId: input.requestId, retryAfterSec: retryAfter });
      throw Errors.aiUnavailable(retryAfter);
    }
    const queue = [...ready];
    // Question avec images : les modèles qui savent les lire passent en premier.
    if (input.images?.length) {
      queue.sort((a, b) => Number(!!b.supportsImages) - Number(!!a.supportsImages));
      // Seul le modèle multimodal voit l'image : en cas de lenteur ou de 503
      // passagère, il est relancé en parallèle plutôt que de répondre à l'aveugle.
      if (queue[0]?.supportsImages) queue.splice(1, 0, queue[0]);
    } else if (queue.length >= 2) {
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
    const deadline = deadlineSignal(this.options.timeoutMs);
    const overall = AbortSignal.any([signal, deadline.signal]);
    const remaining = () => this.options.timeoutMs - (this.now() - startedAt);

    try {
      return await this.runQueue(queue, input, signal, overall, deadline.signal, remaining);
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
  ): Promise<RoutedOutput> {
    return new Promise<RoutedOutput>((resolve, reject) => {
      const hedgeDelay = this.options.hedgeDelayMs ?? 0;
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
