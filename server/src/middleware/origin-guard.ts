import type { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import { Errors } from '../utils/app-error';

export interface OriginPolicy {
  allowedOrigins: string[];
  allowNoOrigin: boolean;
}

export function isOriginAllowed(origin: string | undefined, policy: OriginPolicy): boolean {
  if (!origin) return policy.allowNoOrigin;
  return policy.allowedOrigins.includes(origin);
}

/** CORS strict : seules les origines listées reçoivent les en-têtes CORS. */
export function createCors(policy: OriginPolicy) {
  return cors({
    origin(origin, callback) {
      callback(null, origin ? policy.allowedOrigins.includes(origin) : false);
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type'],
    exposedHeaders: ['X-Request-Id', 'RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'Retry-After'],
    maxAge: 600,
    credentials: false,
  });
}

/**
 * Contrôle des origines côté serveur : CORS ne protège que les navigateurs,
 * ce garde-fou refuse explicitement toute origine non autorisée (403).
 */
export function createOriginGuard(policy: OriginPolicy) {
  return function originGuard(req: Request, _res: Response, next: NextFunction) {
    const origin = req.get('origin');
    if (!isOriginAllowed(origin, policy)) {
      next(Errors.forbiddenOrigin());
      return;
    }
    next();
  };
}
