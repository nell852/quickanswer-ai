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

const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const XAI_ENDPOINT = 'https://api.x.ai/v1/chat/completions';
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

/** Réglages propres à une API compatible OpenAI (OpenRouter, xAI…). */
interface ApiFlavor {
  name: 'openrouter' | 'xai';
  label: string;
  endpoint: string;
  keyVar: string;
  defaultModel: string;
  /** Paramètre « reasoning » d'OpenRouter (xAI : le modèle choisi fait foi). */
  reasoningParam: boolean;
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
  readonly name: 'openrouter' | 'xai';
  readonly models: string[];
  private readonly flavor: ApiFlavor;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly modelPausedUntil = new Map<string, number>();
  private readonly now: () => number;
  private readonly reasoning: ReasoningLevel;

  constructor(
    options: OpenRouterOptions,
    flavor: ApiFlavor = {
      name: 'openrouter',
      label: 'OpenRouter',
      endpoint: OPENROUTER_ENDPOINT,
      keyVar: 'OPENROUTER_API_KEY',
      defaultModel: 'openrouter/free',
      reasoningParam: true,
    },
  ) {
    this.flavor = flavor;
    this.name = flavor.name;
    this.reasoning = options.reasoning ?? 'low';
    this.models = options.model
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);
    if (this.models.length === 0) this.models = [flavor.defaultModel];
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
    if (!this.apiKey) throw new ProviderError(this.name, 'auth', `Clé ${this.flavor.keyVar} absente.`);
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
      this.name,
      'quota',
      `Quota ${this.flavor.label} épuisé pour tous les modèles.`,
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
      ...(this.flavor.reasoningParam
        ? { reasoning: reasoningParam(input.review ? NEXT_LEVEL[this.reasoning] : this.reasoning) }
        : {}),
    };

    let response: Response;
    let payload: OpenRouterResponse | undefined;
    try {
      response = await this.fetchImpl(this.flavor.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          ...(this.flavor.name === 'openrouter' ? { 'X-Title': 'QuickAnswer AI' } : {}),
        },
        body: JSON.stringify(body),
        signal,
      });
      payload = (await response.json().catch(() => undefined)) as OpenRouterResponse | undefined;
    } catch (err) {
      throw toProviderError(this.name, this.flavor.label, err, signal);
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
      throw new ProviderError(this.name, kind, `${this.flavor.label} a répondu HTTP ${status}.`, retryAfterMs, status);
    }

    const text = payload?.choices?.[0]?.message?.content;
    const output = parseModelOutput(typeof text === 'string' ? text : undefined, input.choices.length);
    if (!output) {
      throw new ProviderError(this.name, 'invalid_response', `Réponse ${this.flavor.label} non conforme au schéma JSON.`);
    }
    return output;
  }
}

interface OpenRouterResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
  error?: { code?: number | string; message?: string };
}

function toProviderError(name: 'openrouter' | 'xai', label: string, err: unknown, signal: AbortSignal): ProviderError {
  if (signal.aborted || isAbortError(err)) {
    const reason = signal.reason as { name?: string } | undefined;
    const kind = reason?.name === 'TimeoutError' ? 'timeout' : 'aborted';
    return new ProviderError(name, kind, kind === 'timeout' ? `Délai ${label} dépassé.` : 'Requête annulée.');
  }
  return new ProviderError(name, 'unavailable', `${label} injoignable (erreur réseau).`);
}

/**
 * Grok en direct chez xAI (API compatible OpenAI), facturé sur le compte xAI.
 * La vitesse se règle par le choix du modèle (variante « non-reasoning »).
 */
export class XaiService extends OpenRouterService {
  constructor(options: OpenRouterOptions) {
    super(options, {
      name: 'xai',
      label: 'Grok (xAI)',
      endpoint: XAI_ENDPOINT,
      keyVar: 'XAI_API_KEY',
      defaultModel: 'grok-4.20-non-reasoning',
      reasoningParam: false,
    });
  }
}

function reasoningParam(level: ReasoningLevel): { enabled: false } | { effort: string; exclude: true } {
  return level === 'off' ? { enabled: false } : { effort: level, exclude: true };
}
