import { ApiError, GoogleGenAI, ThinkingLevel, Type, type GenerateContentConfig, type GenerateContentParameters } from '@google/genai';
import type { ModelOutput } from '../validators/answer.schema';
import {
  type AiProvider,
  ProviderError,
  type PromptInput,
  isAbortError,
  kindFromStatus,
  parseRetryAfterMs,
} from './ai/provider';
import { buildUserPrompt, parseProviderOutput, systemFor, SEARCH_SYSTEM_INSTRUCTION, type ProviderOutput } from './ai/prompt';

/** Sous-ensemble du client @google/genai utilisé (facilite les tests). */
export interface GeminiClientLike {
  models: {
    generateContent(params: GenerateContentParameters): Promise<{ text?: string | undefined }>;
  };
}

export interface GeminiOptions {
  apiKey?: string;
  model: string;
  /** Budget de réflexion (modèles 2.5). 0 = désactivé, -1 = dynamique. */
  thinkingBudget: number;
  /** Client injectable (tests). */
  client?: GeminiClientLike;
}

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    answer: { type: Type.STRING },
    choiceIndices: { type: Type.ARRAY, items: { type: Type.INTEGER } },
    confidence: { type: Type.NUMBER },
    status: { type: Type.STRING, enum: ['success', 'uncertain', 'ambiguous', 'unknown'] },
  },
  required: ['answer', 'choiceIndices', 'confidence', 'status'],
  propertyOrdering: ['answer', 'choiceIndices', 'confidence', 'status'],
};

/** Fournisseur Google Gemini (SDK officiel @google/genai). */
export class GeminiService implements AiProvider {
  readonly name = 'gemini' as const;
  readonly model: string;
  readonly supportsImages = true;
  private readonly client: GeminiClientLike | null;
  private readonly thinkingBudget: number;

  constructor(options: GeminiOptions) {
    this.model = options.model;
    this.thinkingBudget = options.thinkingBudget;
    this.client =
      options.client ?? (options.apiKey ? new GoogleGenAI({ apiKey: options.apiKey }) : null);
  }

  isConfigured(): boolean {
    return this.client !== null;
  }

  async generate(input: PromptInput, signal: AbortSignal): Promise<ModelOutput> {
    if (!this.client) throw new ProviderError('gemini', 'auth', 'Clé GEMINI_API_KEY absente.');

    const params: GenerateContentParameters = {
      model: this.model,
      contents: input.images?.length
        ? [
            {
              role: 'user',
              parts: [
                { text: buildUserPrompt(input) },
                ...input.images.map((img) => ({ inlineData: { mimeType: img.mime, data: img.data } })),
              ],
            },
          ]
        : buildUserPrompt(input),
      config: {
        systemInstruction: systemFor(input),
        responseMimeType: 'application/json',
        responseSchema: RESPONSE_SCHEMA,
        temperature: 0.1,
        // Marge pour les modèles qui "réfléchissent" (tokens de réflexion comptés).
        maxOutputTokens: input.review ? 2048 : 1024,
        abortSignal: signal,
        ...thinkingFor(this.model, this.thinkingBudget, !!input.review),
      },
    };

    let text: string | undefined;
    try {
      const response = await this.client.models.generateContent(params);
      text = response.text;
    } catch (err) {
      throw toProviderError(err, signal);
    }

    const output = parseProviderOutput(text, input);
    if (!output) {
      throw new ProviderError('gemini', 'invalid_response', 'Réponse Gemini non conforme au schéma JSON.');
    }
    return output;
  }

  /**
   * Recherche web (Google Search) : la question est déjà connue mais la réponse
   * de mémoire est incertaine. Gemini interroge Google pour vérifier avant de
   * trancher. L'outil de recherche est incompatible avec responseSchema : on
   * demande un JSON en texte libre et on le valide ensuite.
   */
  async generateGrounded(input: PromptInput, signal: AbortSignal): Promise<ProviderOutput & { model: string }> {
    if (!this.client) throw new ProviderError('gemini', 'auth', 'Clé GEMINI_API_KEY absente.');

    // Mode texte pur : pas d'écran, pas d'images, pas d'arbitrage.
    const search: PromptInput = { ...input, screen: false, images: undefined, review: undefined };
    const params: GenerateContentParameters = {
      model: this.model,
      contents: buildUserPrompt(search),
      config: {
        systemInstruction: SEARCH_SYSTEM_INSTRUCTION,
        tools: [{ googleSearch: {} }],
        temperature: 0.1,
        maxOutputTokens: 2048,
        abortSignal: signal,
        ...thinkingFor(this.model, this.thinkingBudget, true),
      },
    };

    let text: string | undefined;
    try {
      const response = await this.client.models.generateContent(params);
      text = response.text;
    } catch (err) {
      throw toProviderError(err, signal);
    }

    const output = parseProviderOutput(text, search);
    if (!output) {
      throw new ProviderError('gemini', 'invalid_response', 'Réponse Gemini (recherche web) non conforme au schéma JSON.');
    }
    return { ...output, model: this.model };
  }
}

function toProviderError(err: unknown, signal: AbortSignal): ProviderError {
  if (signal.aborted || isAbortError(err)) {
    const reason = signal.reason as { name?: string } | undefined;
    const kind = reason?.name === 'TimeoutError' ? 'timeout' : 'aborted';
    return new ProviderError('gemini', kind, kind === 'timeout' ? 'Délai Gemini dépassé.' : 'Requête annulée.');
  }
  if (err instanceof ApiError) {
    const kind = kindFromStatus(err.status);
    return new ProviderError(
      'gemini',
      kind,
      `Gemini a répondu HTTP ${err.status}.`,
      kind === 'quota' ? parseRetryAfterMs(err.message) : undefined,
      err.status,
    );
  }
  return new ProviderError('gemini', 'unavailable', 'Gemini injoignable (erreur réseau).');
}

/**
 * Réflexion : réduite au minimum pour une réponse rapide ; plus poussée pour
 * un arbitrage (deux avis divergents), où la justesse prime.
 */
function thinkingFor(model: string, budget: number, deliberate: boolean): Pick<GenerateContentConfig, 'thinkingConfig'> {
  if (/gemini-2\.5/.test(model)) {
    return { thinkingConfig: { thinkingBudget: deliberate ? Math.max(budget, 1024) : budget } };
  }
  if (deliberate && /gemini-3/.test(model)) return { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } };
  return {};
}
