import type { ProviderName } from '@quickanswer/shared';
import type { ModelOutput } from '../../validators/answer.schema';

export interface PromptInput {
  requestId: string;
  question: string;
  choices: string[];
  language: string;
  /** Texte de la page autour de la question. */
  context?: string;
  /** QCM à plusieurs bonnes réponses. */
  multiple?: boolean;
  /** Images de la question (fournisseurs multimodaux uniquement). */
  images?: Array<{ mime: string; data: string; label?: string }>;
  /** Nombre d'images non transmises (fournisseur sans vision) : le modèle doit en tenir compte. */
  unreadImages?: number;
  /**
   * Arbitrage : réponses divergentes proposées par d'autres modèles. Le modèle
   * reprend le raisonnement complet (réflexion plus poussée) pour trancher.
   */
  review?: Array<{ answer: string; choiceIndices: number[] }>;
  /**
   * Mode « écran projeté » : la question et ses propositions ne sont pas
   * connues, le modèle les lit lui-même sur la capture jointe (`images`).
   */
  screen?: boolean;
}

export type ProviderErrorKind =
  /** Quota / limite de débit du fournisseur atteint (HTTP 429). */
  | 'quota'
  /** Délai dépassé. */
  | 'timeout'
  /** Annulé par l'appelant (client parti, requête obsolète). */
  | 'aborted'
  /** Panne temporaire (5xx, réseau). */
  | 'unavailable'
  /** Clé invalide / accès refusé. */
  | 'auth'
  /** Requête refusée par le fournisseur (modèle inconnu, paramètre invalide…). */
  | 'bad_request'
  /** Le modèle a répondu, mais pas avec un JSON valide. */
  | 'invalid_response';

export class ProviderError extends Error {
  constructor(
    public readonly provider: ProviderName,
    public readonly kind: ProviderErrorKind,
    message: string,
    public readonly retryAfterMs?: number,
    public readonly httpStatus?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** Contrat commun à tous les fournisseurs IA. */
export interface AiProvider {
  readonly name: ProviderName;
  readonly model: string;
  /** Le modèle sait analyser des images (multimodal). */
  readonly supportsImages?: boolean;
  isConfigured(): boolean;
  /**
   * Interroge le modèle et renvoie une sortie validée par Zod.
   * Doit lever un ProviderError en cas d'échec.
   */
  generate(input: PromptInput, signal: AbortSignal): Promise<ModelOutput & { model?: string }>;
}

/** Convertit un statut HTTP en catégorie d'erreur. */
export function kindFromStatus(status: number | undefined): ProviderErrorKind {
  if (status === undefined) return 'unavailable';
  if (status === 429) return 'quota';
  if (status === 401 || status === 403) return 'auth';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'unavailable';
  if (status >= 400) return 'bad_request';
  return 'unavailable';
}

/** Extrait un délai "retry-after" d'un message d'erreur (ex. "retry in 23.5s", "retryDelay":"23s"). */
export function parseRetryAfterMs(text: string | undefined | null): number | undefined {
  if (!text) return undefined;
  // Gemini : "retryDelay": "23s"  — Groq / Gemini : "try again in 1m2.5s", "retry in 520ms"
  const m =
    /retryDelay["'\s]*[:=]\s*["']?([\d.hms]+)/i.exec(text) ??
    /(?:try again|retry) (?:in|after)\s+([\d.hms]+)/i.exec(text);
  if (!m?.[1]) return undefined;
  return parseDurationMs(m[1]);
}

/** "1h2m3.5s" | "520ms" | "23s" -> millisecondes. */
export function parseDurationMs(value: string): number | undefined {
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  const factors: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1000, ms: 1 };
  let total = 0;
  let matched = false;
  for (const part of value.matchAll(re)) {
    matched = true;
    total += Number(part[1]) * (factors[part[2] ?? 's'] ?? 0);
  }
  return matched && Number.isFinite(total) && total > 0 ? Math.round(total) : undefined;
}

/**
 * Signal annulé après `ms` millisecondes, via un minuteur explicite.
 *
 * Pourquoi pas AbortSignal.timeout() ? Sous Node, un signal de timeout
 * uniquement transmis à AbortSignal.any() n'est référencé que faiblement :
 * il peut être collecté par le ramasse-miettes et ne jamais se déclencher.
 * Ici, le minuteur garde le contrôleur en vie ; `clear()` libère tout.
 */
export function deadlineSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('Délai dépassé.', 'TimeoutError')),
    Math.max(0, ms),
  );
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

export function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError' || /abort/i.test(err.name))
  );
}
