import type { ModelOutput } from '../validators/answer.schema';
import {
  type AiProvider,
  ProviderError,
  type PromptInput,
  isAbortError,
  kindFromStatus,
  parseRetryAfterMs,
} from './ai/provider';
import { buildUserPrompt, parseProviderOutput, systemFor } from './ai/prompt';

const ENDPOINT = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2023-06-01';
/** Pause quand Anthropic signale un quota sans préciser de délai. */
const QUOTA_PAUSE_MS = 30_000;
/** Crédit Anthropic épuisé : nouvel essai dans une heure (le temps de recharger). */
const NO_CREDIT_PAUSE_MS = 60 * 60_000;

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface AnthropicOptions {
  apiKey?: string;
  /** Modèle Claude, ex. « claude-sonnet-5-5 » ou « claude-haiku-5-5 ». */
  model: string;
  fetchImpl?: FetchLike;
}

interface AnthropicResponse {
  content?: Array<{ type?: string; text?: string }>;
  stop_reason?: string;
  error?: { type?: string; message?: string };
}

/**
 * Fournisseur Anthropic (Claude), API Messages appelée directement avec fetch.
 * Tous les modèles Claude récents lisent les images.
 */
export class AnthropicService implements AiProvider {
  readonly name = 'anthropic' as const;
  readonly model: string;
  readonly supportsImages = true;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: FetchLike;

  constructor(options: AnthropicOptions) {
    this.model = options.model.trim() || 'claude-opus-5-6';
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  isConfigured(): boolean {
    return !!this.apiKey;
  }

  async generate(input: PromptInput, signal: AbortSignal): Promise<ModelOutput> {
    if (!this.apiKey) throw new ProviderError('anthropic', 'auth', 'Clé ANTHROPIC_API_KEY absente.');
    const text = buildUserPrompt(input);
    const images = input.images ?? [];
    const body = {
      model: this.model,
      system: systemFor(input),
      max_tokens: 1024,
      // Pas de « temperature » : les modèles Claude récents la refusent (400).
      messages: [
        {
          role: 'user',
          content: [
            // Les images d'abord, puis la question (ordre conseillé par Anthropic).
            ...images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.data } })),
            { type: 'text', text },
          ],
        },
      ],
    };

    let response: Response;
    let payload: AnthropicResponse | undefined;
    try {
      response = await this.fetchImpl(ENDPOINT, {
        method: 'POST',
        headers: {
          'x-api-key': this.apiKey,
          'anthropic-version': API_VERSION,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
      payload = (await response.json().catch(() => undefined)) as AnthropicResponse | undefined;
    } catch (err) {
      throw toProviderError(err, signal);
    }

    if (!response.ok) {
      // 529 = surcharge momentanée d'Anthropic : traitée comme une panne passagère.
      // Crédit épuisé : Anthropic répond 400 « credit balance is too low ». Ce n'est
      // pas une requête invalide : on met Claude en pause (pas de nouvel essai inutile).
      const noCredit = /credit balance/i.test(payload?.error?.message ?? '');
      const kind = response.status === 529 ? 'unavailable' : noCredit ? 'quota' : kindFromStatus(response.status);
      const header = response.headers.get('retry-after');
      const retryAfterMs =
        kind === 'quota'
          ? header && Number.isFinite(Number(header))
            ? Number(header) * 1000
            : noCredit
              ? NO_CREDIT_PAUSE_MS
              : (parseRetryAfterMs(payload?.error?.message) ?? QUOTA_PAUSE_MS)
          : undefined;
      // Le message d'erreur de l'API (jamais la clé) aide à diagnostiquer un refus (400).
      const detail = typeof payload?.error?.message === 'string' ? ` ${payload.error.message.slice(0, 200)}` : '';
      throw new ProviderError('anthropic', kind, `Anthropic a répondu HTTP ${response.status}.${detail}`, retryAfterMs, response.status);
    }

    const out = (payload?.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('');
    const output = parseProviderOutput(out, input);
    if (!output) {
      throw new ProviderError('anthropic', 'invalid_response', 'Réponse Claude non conforme au schéma JSON.');
    }
    return output;
  }
}

function toProviderError(err: unknown, signal: AbortSignal): ProviderError {
  if (signal.aborted || isAbortError(err)) {
    const reason = signal.reason as { name?: string } | undefined;
    const kind = reason?.name === 'TimeoutError' ? 'timeout' : 'aborted';
    return new ProviderError('anthropic', kind, kind === 'timeout' ? 'Délai Anthropic dépassé.' : 'Requête annulée.');
  }
  return new ProviderError('anthropic', 'unavailable', 'Anthropic injoignable (erreur réseau).');
}
