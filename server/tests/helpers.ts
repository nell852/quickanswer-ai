import type { ProviderName } from '@quickanswer/shared';
import { type AppConfig, DEFAULT_EXTENSION_ORIGIN, loadConfig } from '../src/config/environment';
import { type AiProvider, ProviderError, type PromptInput } from '../src/services/ai/provider';
import type { ModelOutput } from '../src/validators/answer.schema';

export const EXTENSION_ORIGIN = DEFAULT_EXTENSION_ORIGIN;

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    NODE_ENV: 'test',
    AI_PROVIDERS: 'groq,gemini',
    AI_TIMEOUT_MS: '3000',
    AI_ATTEMPT_TIMEOUT_MS: '2000',
    SERVE_DEMO: 'false',
    LOG_LEVEL: 'error',
    ...overrides,
  });
}

type Behaviour =
  | { type: 'ok'; output: ModelOutput; delayMs?: number }
  | { type: 'error'; error: ProviderError }
  | { type: 'hang' };

/**
 * Fournisseur de test (double) : permet de simuler succès, quota, panne,
 * lenteur… sans appeler d'API externe. Utilisé uniquement par les tests.
 */
export class FakeProvider implements AiProvider {
  calls: PromptInput[] = [];
  /** Simule un modèle multimodal. */
  supportsImages = false;
  /** Signaux reçus (vérifie l'annulation des perdants). */
  signals: AbortSignal[] = [];
  private queue: Behaviour[] = [];
  private fallback: Behaviour;

  constructor(
    public readonly name: ProviderName,
    output: ModelOutput = { answer: 'Paris', confidence: 0.97, status: 'success', language: 'fr', choiceIndex: null },
    public readonly model = `${name}-test-model`,
    private configured = true,
  ) {
    this.fallback = { type: 'ok', output };
  }

  isConfigured() {
    return this.configured;
  }

  /** Comportement par défaut. */
  always(b: Behaviour) {
    this.fallback = b;
    return this;
  }

  /** Comportement pour le prochain appel uniquement. */
  next(b: Behaviour) {
    this.queue.push(b);
    return this;
  }

  async generate(input: PromptInput, signal: AbortSignal): Promise<ModelOutput> {
    this.calls.push(input);
    this.signals.push(signal);
    const b = this.queue.shift() ?? this.fallback;
    if (b.type === 'error') throw b.error;
    return new Promise<ModelOutput>((resolve, reject) => {
      const onAbort = () => {
        const reason = signal.reason as { name?: string } | undefined;
        reject(
          new ProviderError(this.name, reason?.name === 'TimeoutError' ? 'timeout' : 'aborted', 'aborted'),
        );
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      if (b.type === 'ok') {
        setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve(b.output);
        }, b.delayMs ?? 0);
      }
      // 'hang' : ne répond jamais (seule l'annulation termine la promesse).
    });
  }
}

export const quotaError = (name: ProviderName, retryAfterMs?: number) =>
  new ProviderError(name, 'quota', 'quota', retryAfterMs, 429);
