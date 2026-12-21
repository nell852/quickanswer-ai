import Groq from 'groq-sdk';
import type { ModelOutput } from '../validators/answer.schema';
import {
  type AiProvider,
  ProviderError,
  type PromptInput,
  isAbortError,
  kindFromStatus,
  parseRetryAfterMs,
} from './ai/provider';
import { SYSTEM_INSTRUCTION, buildUserPrompt, parseModelOutput } from './ai/prompt';

export interface GroqChatParams {
  model: string;
  messages: Array<{ role: 'system' | 'user'; content: string }>;
  response_format: { type: 'json_object' };
  temperature: number;
  max_tokens: number;
  /** Modèles à raisonnement (gpt-oss, qwen3…) : effort minimal = latence minimale. */
  reasoning_effort?: 'none' | 'default' | 'low' | 'medium' | 'high';
}

/** Effort de raisonnement le plus faible accepté par chaque famille de modèles Groq. */
export function reasoningEffortFor(model: string, deliberate = false): GroqChatParams['reasoning_effort'] {
  // Arbitrage (avis divergents) : le modèle prend le temps de raisonner.
  if (/^openai\/gpt-oss/i.test(model)) return deliberate ? 'medium' : 'low';
  if (/^qwen\/qwen3/i.test(model)) return deliberate ? 'default' : 'none';
  return undefined;
}

/** Sous-ensemble du client groq-sdk utilisé (facilite les tests). */
export interface GroqClientLike {
  chat: {
    completions: {
      create(
        params: GroqChatParams,
        options: { signal: AbortSignal },
      ): Promise<{ choices: Array<{ message?: { content?: string | null } | null }> }>;
    };
  };
}

export interface GroqOptions {
  apiKey?: string;
  /**
   * Un modèle ou une liste séparée par des virgules. Chaque modèle Groq a son
   * propre quota gratuit (ex. 100 requêtes/jour) : quand l'un est épuisé, le
   * suivant prend le relais automatiquement.
   */
  model: string;
  client?: GroqClientLike;
  now?: () => number;
}

/** Pause d'un modèle en quota dépassé quand Groq ne précise pas de délai. */
const MODEL_QUOTA_PAUSE_MS = 60_000;

/** Fournisseur Groq (SDK officiel groq-sdk, API compatible OpenAI). */
export class GroqService implements AiProvider {
  readonly name = 'groq' as const;
  /** Modèles texte (gpt-oss, qwen) : les images ne sont pas transmises. */
  readonly supportsImages = false;
  readonly models: string[];
  private readonly client: GroqClientLike | null;
  private readonly modelPausedUntil = new Map<string, number>();
  private readonly now: () => number;

  constructor(options: GroqOptions) {
    this.models = options.model
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);
    if (this.models.length === 0) this.models = ['openai/gpt-oss-120b'];
    this.now = options.now ?? Date.now;
    this.client =
      options.client ??
      (options.apiKey
        ? // Les nouvelles tentatives sont gérées par notre routeur (bascule de fournisseur).
          (new Groq({ apiKey: options.apiKey, maxRetries: 0 }) as unknown as GroqClientLike)
        : null);
  }

  isConfigured(): boolean {
    return this.client !== null;
  }

  /** Modèle qui sera utilisé pour la prochaine question (premier non épuisé). */
  get model(): string {
    const now = this.now();
    return this.models.find((m) => (this.modelPausedUntil.get(m) ?? 0) <= now) ?? this.models[0]!;
  }

  async generate(input: PromptInput, signal: AbortSignal): Promise<ModelOutput & { model: string }> {
    if (!this.client) throw new ProviderError('groq', 'auth', 'Clé GROQ_API_KEY absente.');
    const now = this.now();
    const ready = this.models.filter((m) => (this.modelPausedUntil.get(m) ?? 0) <= now);
    if (ready.length === 0) {
      const next = Math.min(...this.models.map((m) => this.modelPausedUntil.get(m) ?? now));
      throw new ProviderError('groq', 'quota', 'Quota Groq épuisé pour tous les modèles.', Math.max(1000, next - now), 429);
    }
    let lastError: ProviderError | undefined;
    for (const model of ready) {
      try {
        return { ...(await this.generateWith(model, input, signal)), model };
      } catch (err) {
        // Quota de CE modèle épuisé : on passe au modèle Groq suivant sans attendre.
        if (err instanceof ProviderError && err.kind === 'quota' && !signal.aborted) {
          this.modelPausedUntil.set(model, this.now() + (err.retryAfterMs ?? MODEL_QUOTA_PAUSE_MS));
          lastError = err;
          continue;
        }
        throw err;
      }
    }
    const next = Math.min(...this.models.map((m) => this.modelPausedUntil.get(m) ?? this.now()));
    throw new ProviderError(
      'groq',
      'quota',
      'Quota Groq épuisé pour tous les modèles.',
      Math.max(1000, next - this.now()),
      lastError?.httpStatus ?? 429,
    );
  }

  private async generateWith(model: string, input: PromptInput, signal: AbortSignal): Promise<ModelOutput> {
    const client = this.client!;

    let text: string | null | undefined;
    try {
      const completion = await client.chat.completions.create(
        {
          model,
          messages: [
            { role: 'system', content: SYSTEM_INSTRUCTION },
            { role: 'user', content: buildUserPrompt(input) },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.1,
          // Les tokens de raisonnement sont comptés : marge suffisante pour ne pas tronquer le JSON.
          max_tokens: input.review ? 2048 : 1024,
          ...(reasoningEffortFor(model, !!input.review) ? { reasoning_effort: reasoningEffortFor(model, !!input.review) } : {}),
        },
        { signal },
      );
      text = completion.choices[0]?.message?.content;
    } catch (err) {
      throw toProviderError(err, signal);
    }

    const output = parseModelOutput(text, input.choices.length);
    if (!output) {
      throw new ProviderError('groq', 'invalid_response', 'Réponse Groq non conforme au schéma JSON.');
    }
    return output;
  }
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  const v = (headers as Record<string, unknown>)[name];
  return typeof v === 'string' ? v : undefined;
}

function toProviderError(err: unknown, signal: AbortSignal): ProviderError {
  if (signal.aborted || isAbortError(err) || err instanceof Groq.APIUserAbortError) {
    const reason = signal.reason as { name?: string } | undefined;
    const kind = reason?.name === 'TimeoutError' ? 'timeout' : 'aborted';
    return new ProviderError('groq', kind, kind === 'timeout' ? 'Délai Groq dépassé.' : 'Requête annulée.');
  }
  if (err instanceof Groq.APIConnectionTimeoutError) {
    return new ProviderError('groq', 'timeout', 'Délai Groq dépassé.');
  }
  if (err instanceof Groq.APIError && typeof err.status === 'number') {
    const kind = kindFromStatus(err.status);
    let retryAfterMs: number | undefined;
    if (kind === 'quota') {
      const header = readHeader(err.headers, 'retry-after');
      retryAfterMs =
        header && Number.isFinite(Number(header)) ? Number(header) * 1000 : parseRetryAfterMs(err.message);
    }
    return new ProviderError('groq', kind, `Groq a répondu HTTP ${err.status}.`, retryAfterMs, err.status);
  }
  return new ProviderError('groq', 'unavailable', 'Groq injoignable (erreur réseau).');
}
