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

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
/** Pause d'un modèle en quota dépassé quand OpenRouter ne précise pas de délai. */
const MODEL_QUOTA_PAUSE_MS = 60_000;
/** Crédits insuffisants (402) : inutile de réessayer avant longtemps. */
const NO_CREDIT_PAUSE_MS = 60 * 60_000;

export type ReasoningLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high';
const NEXT_LEVEL: Record<ReasoningLevel, Exclude<ReasoningLevel, 'off'>> = {
  off: 'low',
  minimal: 'low',
  low: 'medium',
  medium: 'high',
  high: 'high',
};

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface OpenRouterOptions {
  apiKey?: string;
  /** Un modèle ou une liste séparée par des virgules (rotation sur quota). */
  model: string;
  /**
   * Raisonnement en temps normal : « off » = réponse directe (le plus rapide,
   * ex. Grok), « low », « medium »… Un arbitrage monte d'un cran.
   */
  reasoning?: ReasoningLevel;
  fetchImpl?: FetchLike;
  now?: () => number;
}

/** Modèles qui savent lire les images (d'après leur nom). */
export function isVisionModel(model: string): boolean {
  return /(-vl\b|-vl[:-]|vision|omni|gemma-4|gemini|gpt-4o|gpt-5|llama-4|pixtral|grok-4)/i.test(model);
}

/**
 * Fournisseur OpenRouter : une seule clé donne accès à des centaines de
 * modèles (dont des modèles gratuits « :free »). API compatible OpenAI,
 * appelée directement avec fetch (aucune dépendance supplémentaire).
 */
export class OpenRouterService implements AiProvider {
  readonly name = 'openrouter' as const;
  readonly models: string[];
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly modelPausedUntil = new Map<string, number>();
  private readonly now: () => number;
  private readonly reasoning: ReasoningLevel;

  constructor(options: OpenRouterOptions) {
    this.reasoning = options.reasoning ?? 'low';
    this.models = options.model
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);
    if (this.models.length === 0) this.models = ['openrouter/free'];
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? Date.now;
  }

  isConfigured(): boolean {
    return !!this.apiKey;
  }

  /** Modèle qui sera utilisé pour la prochaine question (premier non épuisé). */
  get model(): string {
    const now = this.now();
    return this.models.find((m) => (this.modelPausedUntil.get(m) ?? 0) <= now) ?? this.models[0]!;
  }

  get supportsImages(): boolean {
    return isVisionModel(this.model);
  }

  async generate(input: PromptInput, signal: AbortSignal): Promise<ModelOutput & { model: string }> {
    if (!this.apiKey) throw new ProviderError('openrouter', 'auth', 'Clé OPENROUTER_API_KEY absente.');
    const now = this.now();
    const ready = this.models.filter((m) => (this.modelPausedUntil.get(m) ?? 0) <= now);
    let lastError: ProviderError | undefined;
    for (const model of ready) {
      try {
        return { ...(await this.generateWith(model, input, signal)), model };
      } catch (err) {
        // Quota de CE modèle épuisé : on passe au modèle suivant sans attendre.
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
      'openrouter',
      'quota',
      'Quota OpenRouter épuisé pour tous les modèles.',
      Math.max(1000, next - this.now()),
      lastError?.httpStatus ?? 429,
    );
  }

  private async generateWith(model: string, input: PromptInput, signal: AbortSignal): Promise<ModelOutput> {
    const images = isVisionModel(model) ? (input.images ?? []) : [];
    const sendInput: PromptInput =
      input.images?.length && images.length === 0
        ? { ...input, images: undefined, unreadImages: input.images.length }
        : input;
    const userText = buildUserPrompt(sendInput);
    const body = {
      model,
      messages: [
        { role: 'system', content: SYSTEM_INSTRUCTION },
        {
          role: 'user',
          content: images.length
            ? [
                { type: 'text', text: userText },
                ...images.map((img) => ({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.data}` } })),
              ]
            : userText,
        },
      ],
      response_format: { type: 'json_object' },
      temperature: 0.1,
      max_tokens: input.review ? 4096 : 2048,
      // Raisonnement réglable en temps normal, plus poussé pour un arbitrage ;
      // le texte du raisonnement n'est pas renvoyé (seul le JSON compte).
      reasoning: reasoningParam(input.review ? NEXT_LEVEL[this.reasoning] : this.reasoning),
    };

    let response: Response;
    let payload: OpenRouterResponse | undefined;
    try {
      response = await this.fetchImpl(ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'X-Title': 'QuickAnswer AI',
        },
        body: JSON.stringify(body),
        signal,
      });
      payload = (await response.json().catch(() => undefined)) as OpenRouterResponse | undefined;
    } catch (err) {
      throw toProviderError(err, signal);
    }

    // OpenRouter peut répondre 200 avec une erreur du modèle sous-jacent.
    const status = !response.ok ? response.status : payload?.error ? Number(payload.error.code) || 502 : undefined;
    if (status !== undefined) {
      const kind = status === 402 ? 'quota' : kindFromStatus(status);
      const header = response.headers.get('retry-after');
      const retryAfterMs =
        status === 402
          ? NO_CREDIT_PAUSE_MS
          : kind === 'quota'
            ? header && Number.isFinite(Number(header))
              ? Number(header) * 1000
              : parseRetryAfterMs(payload?.error?.message)
            : undefined;
      throw new ProviderError('openrouter', kind, `OpenRouter a répondu HTTP ${status}.`, retryAfterMs, status);
    }

    const text = payload?.choices?.[0]?.message?.content;
    const output = parseModelOutput(typeof text === 'string' ? text : undefined, input.choices.length);
    if (!output) {
      throw new ProviderError('openrouter', 'invalid_response', 'Réponse OpenRouter non conforme au schéma JSON.');
    }
    return output;
  }
}

interface OpenRouterResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
  error?: { code?: number | string; message?: string };
}

function toProviderError(err: unknown, signal: AbortSignal): ProviderError {
  if (signal.aborted || isAbortError(err)) {
    const reason = signal.reason as { name?: string } | undefined;
    const kind = reason?.name === 'TimeoutError' ? 'timeout' : 'aborted';
    return new ProviderError('openrouter', kind, kind === 'timeout' ? 'Délai OpenRouter dépassé.' : 'Requête annulée.');
  }
  return new ProviderError('openrouter', 'unavailable', 'OpenRouter injoignable (erreur réseau).');
}

function reasoningParam(level: ReasoningLevel): { enabled: false } | { effort: string; exclude: true } {
  return level === 'off' ? { enabled: false } : { effort: level, exclude: true };
}
