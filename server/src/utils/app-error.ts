import type { ApiErrorCode } from '@quickanswer/shared';

/** Erreur applicative « exposable » : son message est destiné au client. */
export class AppError extends Error {
  constructor(
    public readonly code: ApiErrorCode,
    message: string,
    public readonly httpStatus: number,
    public readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const Errors = {
  validation: (msg = 'Requête invalide.') => new AppError('VALIDATION_ERROR', msg, 400),
  payloadTooLarge: () => new AppError('PAYLOAD_TOO_LARGE', 'Requête trop volumineuse.', 413),
  forbiddenOrigin: () => new AppError('FORBIDDEN_ORIGIN', 'Origine non autorisée.', 403),
  notFound: () => new AppError('NOT_FOUND', 'Ressource introuvable.', 404),
  rateLimited: (retryAfterSec: number) =>
    new AppError('RATE_LIMITED', 'Trop de requêtes, réessayez dans quelques secondes.', 429, retryAfterSec),
  noProvider: () =>
    new AppError(
      'NO_PROVIDER',
      "Aucun fournisseur IA n'est configuré sur le serveur (GROQ_API_KEY / GEMINI_API_KEY).",
      503,
    ),
  aiUnavailable: (retryAfterSec?: number) =>
    new AppError(
      'AI_UNAVAILABLE',
      "Les fournisseurs IA sont temporairement indisponibles (quota atteint ou panne).",
      503,
      retryAfterSec,
    ),
  aiTimeout: () => new AppError('AI_TIMEOUT', "L'IA n'a pas répondu dans le délai imparti.", 504),
  aiInvalid: () =>
    new AppError('AI_INVALID_RESPONSE', "L'IA a renvoyé une réponse inexploitable.", 502),
  cancelled: () => new AppError('CANCELLED', 'Requête annulée.', 499),
};
