import type { NextFunction, Request, Response } from 'express';
import { Errors } from '../utils/app-error';

export interface RateLimiterOptions {
  windowMs: number;
  max: number;
  now?: () => number;
}

/**
 * Limitation de débit en mémoire, fenêtre fixe par adresse IP.
 * Ajoute les en-têtes standard RateLimit-* et Retry-After.
 */
export function createRateLimiter({ windowMs, max, now = Date.now }: RateLimiterOptions) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  // Nettoyage périodique des compteurs expirés (n'empêche pas l'arrêt du process).
  const timer = setInterval(() => {
    const t = now();
    for (const [key, entry] of hits) if (entry.resetAt <= t) hits.delete(key);
  }, Math.max(windowMs, 10_000));
  timer.unref();

  return function rateLimiter(req: Request, res: Response, next: NextFunction) {
    const key = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const t = now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= t) {
      entry = { count: 0, resetAt: t + windowMs };
      hits.set(key, entry);
    }
    entry.count++;

    const resetSec = Math.max(0, Math.ceil((entry.resetAt - t) / 1000));
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - entry.count)));
    res.setHeader('RateLimit-Reset', String(resetSec));

    if (entry.count > max) {
      next(Errors.rateLimited(Math.max(1, resetSec)));
      return;
    }
    next();
  };
}
