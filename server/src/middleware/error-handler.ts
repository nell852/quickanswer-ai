import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import type { ApiErrorBody } from '@quickanswer/shared';
import { AppError, Errors } from '../utils/app-error';
import type { Logger } from '../utils/logger';

/** Attribue un identifiant à chaque requête et journalise sa durée (sans contenu). */
export function requestContext(logger: Logger) {
  return function (req: Request, res: Response, next: NextFunction) {
    const id = randomUUID();
    res.locals.requestId = id;
    res.setHeader('X-Request-Id', id);
    const start = performance.now();
    res.on('finish', () => {
      logger.info('http', {
        id,
        method: req.method,
        // originalUrl : chemin complet même dans un sous-routeur ; la query string est retirée.
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        ms: Math.round(performance.now() - start),
      });
    });
    next();
  };
}

export function notFoundHandler(_req: Request, _res: Response, next: NextFunction) {
  next(Errors.notFound());
}

/** Gestion centralisée des erreurs : réponses JSON homogènes, aucun détail interne exposé. */
export function createErrorHandler(logger: Logger) {
  // Express reconnaît un gestionnaire d'erreurs à ses 4 paramètres.
  return function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
    const appError = toAppError(err);
    if (appError.httpStatus >= 500 && appError.code === 'INTERNAL_ERROR') {
      logger.error('unhandled_error', {
        id: res.locals.requestId,
        path: req.path,
        name: err instanceof Error ? err.name : typeof err,
        message: err instanceof Error ? err.message : undefined,
      });
    }
    if (res.headersSent) return;
    if (appError.retryAfterSec) res.setHeader('Retry-After', String(appError.retryAfterSec));

    const body: ApiErrorBody = {
      error: {
        code: appError.code,
        message: appError.message,
        requestId: typeof req.body?.requestId === 'string' ? req.body.requestId.slice(0, 64) : undefined,
      },
    };
    res.status(appError.httpStatus).json(body);
  };
}

function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof ZodError) {
    const first = err.issues[0];
    const where = first?.path.length ? `${first.path.join('.')} : ` : '';
    return Errors.validation(`Requête invalide — ${where}${first?.message ?? 'format incorrect'}.`);
  }
  const e = err as { type?: string; status?: number } | undefined;
  if (e?.type === 'entity.too.large') return Errors.payloadTooLarge();
  if (e?.type === 'entity.parse.failed') return Errors.validation('Corps JSON invalide.');
  if (e?.type === 'charset.unsupported' || e?.type === 'encoding.unsupported') {
    return Errors.validation('Encodage non supporté.');
  }
  return new AppError('INTERNAL_ERROR', 'Erreur interne du serveur.', 500);
}
