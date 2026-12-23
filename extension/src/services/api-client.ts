import { z } from 'zod';
import type {
  AnswerRequest,
  AnswerResult,
  ApiErrorCode,
  BackendStatus,
  ClientErrorCode,
  FeedbackRequest,
  ScreenRequest,
  ScreenResult,
} from '@quickanswer/shared';

/**
 * Client HTTP du backend QuickAnswer (utilisé par le service worker).
 * Timeout, annulation, nouvelles tentatives sur erreurs transitoires et
 * validation stricte des réponses (aucune réponse non conforme n'est affichée).
 */
export class ApiClientError extends Error {
  constructor(
    public readonly code: ClientErrorCode,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

const AnswerResultSchema = z.object({
  requestId: z.string(),
  answer: z.string().min(1).max(1000),
  confidence: z.number().min(0).max(1),
  status: z.enum(['success', 'uncertain', 'ambiguous', 'unknown']),
  language: z.string().max(10),
  choiceIndex: z.number().int().min(0).nullable(),
  /** Absent sur un ancien serveur : déduit de choiceIndex. */
  choiceIndices: z.array(z.number().int().min(0)).max(10).optional(),
  provider: z.enum(['groq', 'gemini', 'openrouter', 'xai', 'anthropic']),
  model: z.string().max(120),
  cached: z.boolean(),
  latencyMs: z.number().min(0),
});

const ProviderSchema = z.enum(['groq', 'gemini', 'openrouter', 'xai', 'anthropic']);

const ScreenResultSchema = z.object({
  requestId: z.string(),
  status: z.enum(['answered', 'no_question', 'unreadable']),
  question: z.string().max(2000),
  choices: z.array(z.string().max(600)).max(10),
  options: z.record(z.string().regex(/^[A-J]$/), z.string().max(600)),
  answer: z.string().max(40),
  answerText: z.string().max(1000),
  choiceIndices: z.array(z.number().int().min(0)).max(10),
  explanation: z.string().max(600),
  confidence: z.number().min(0).max(1),
  answerStatus: z.enum(['success', 'uncertain', 'ambiguous', 'unknown']),
  provider: ProviderSchema,
  model: z.string().max(120),
  cached: z.boolean(),
  processingTimeMs: z.number().min(0),
});

const HealthSchema = z.object({
  status: z.enum(['ok', 'degraded', 'down']),
  version: z.string(),
  uptimeSec: z.number(),
  providers: z.array(
    z.object({
      name: z.enum(['groq', 'gemini', 'openrouter', 'xai', 'anthropic']),
      model: z.string(),
      configured: z.boolean(),
      available: z.boolean(),
      cooldownUntil: z.number().nullable(),
    }),
  ),
});

const ErrorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs: number;
  /** Nombre de nouvelles tentatives sur erreur réseau / 502-504. */
  retries?: number;
  fetchImpl?: typeof fetch;
}

const SERVER_CODE_MAP: Partial<Record<ApiErrorCode, ClientErrorCode>> = {
  VALIDATION_ERROR: 'BAD_REQUEST',
  PAYLOAD_TOO_LARGE: 'BAD_REQUEST',
  RATE_LIMITED: 'RATE_LIMITED',
  FORBIDDEN_ORIGIN: 'FORBIDDEN',
  NO_PROVIDER: 'API_UNAVAILABLE',
  AI_UNAVAILABLE: 'API_UNAVAILABLE',
  AI_TIMEOUT: 'TIMEOUT',
  AI_INVALID_RESPONSE: 'INVALID_RESPONSE',
  CANCELLED: 'CANCELLED',
};

function endpoint(baseUrl: string, path: string): string {
  return new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).toString();
}

async function readError(res: Response): Promise<ApiClientError> {
  let code: ClientErrorCode = res.status >= 500 ? 'API_UNAVAILABLE' : 'BAD_REQUEST';
  let message = `Le serveur a répondu HTTP ${res.status}.`;
  try {
    const body = ErrorBodySchema.safeParse(await res.json());
    if (body.success) {
      code = SERVER_CODE_MAP[body.data.error.code as ApiErrorCode] ?? code;
      message = body.data.error.message.slice(0, 300);
    }
  } catch {
    /* corps non JSON */
  }
  if (res.status === 429) code = 'RATE_LIMITED';
  return new ApiClientError(code, message, res.status);
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason);
    }, { once: true });
  });

async function requestJson(
  url: string,
  init: RequestInit,
  { signal, timeoutMs, retries = 0, fetchImpl = fetch }: RequestOptions,
): Promise<unknown> {
  const started = Date.now();
  let attempt = 0;
  for (;;) {
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) throw new ApiClientError('TIMEOUT', 'Délai de réponse dépassé.');
    const timeout = AbortSignal.timeout(remaining);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const res = await fetchImpl(url, {
        ...init,
        signal: combined,
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      });
      // Les erreurs HTTP du backend ne sont pas retentées : le serveur a déjà
      // basculé entre fournisseurs IA avant de répondre.
      if (!res.ok) throw await readError(res);
      return await res.json();
    } catch (err) {
      if (err instanceof ApiClientError) throw err;
      if (signal?.aborted) throw new ApiClientError('CANCELLED', 'Requête annulée.');
      if (timeout.aborted) throw new ApiClientError('TIMEOUT', 'Délai de réponse dépassé.');
      // Erreur réseau (serveur arrêté, DNS…) : nouvelle tentative si le temps le permet.
      if (attempt < retries && timeoutMs - (Date.now() - started) > 500) {
        attempt++;
        await sleep(250 * attempt, signal).catch(() => undefined);
        if (signal?.aborted) throw new ApiClientError('CANCELLED', 'Requête annulée.');
        continue;
      }
      throw new ApiClientError('NETWORK_ERROR', 'Serveur QuickAnswer injoignable. Est-il démarré ?');
    }
  }
}

export async function requestAnswer(
  baseUrl: string,
  body: AnswerRequest,
  options: RequestOptions,
): Promise<AnswerResult> {
  const json = await requestJson(
    endpoint(baseUrl, 'api/v1/answer'),
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    { retries: 1, ...options },
  );
  const parsed = AnswerResultSchema.safeParse(json);
  if (!parsed.success) throw new ApiClientError('INVALID_RESPONSE', 'Réponse du serveur non conforme.');
  if (parsed.data.requestId !== body.requestId) {
    throw new ApiClientError('INVALID_RESPONSE', 'Réponse ne correspondant pas à la requête.');
  }
  const data = parsed.data;
  return { ...data, choiceIndices: data.choiceIndices ?? (data.choiceIndex !== null ? [data.choiceIndex] : []) };
}

/** Mode « écran projeté » : envoie une capture, reçoit la question lue et la réponse. */
export async function requestScreen(
  baseUrl: string,
  body: ScreenRequest,
  options: RequestOptions,
): Promise<ScreenResult> {
  const json = await requestJson(
    endpoint(baseUrl, 'api/v1/screen'),
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    { retries: 1, ...options },
  );
  const parsed = ScreenResultSchema.safeParse(json);
  if (!parsed.success) throw new ApiClientError('INVALID_RESPONSE', 'Réponse du serveur non conforme.');
  if (parsed.data.requestId !== body.requestId) {
    throw new ApiClientError('INVALID_RESPONSE', 'Réponse ne correspondant pas à la requête.');
  }
  return parsed.data;
}

export async function checkHealth(
  baseUrl: string,
  options: Omit<RequestOptions, 'timeoutMs'> & { timeoutMs?: number } = {},
): Promise<BackendStatus> {
  const started = Date.now();
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(endpoint(baseUrl, 'api/v1/health'), {
      method: 'GET',
      signal: AbortSignal.timeout(options.timeoutMs ?? 4000),
      credentials: 'omit',
      cache: 'no-store',
    });
    // /health répond 503 (corps valide) quand aucun fournisseur n'est disponible.
    const parsed = HealthSchema.safeParse(await res.json());
    if (!parsed.success) throw new Error('invalid');
    return {
      online: true,
      status: parsed.data.status,
      providers: parsed.data.providers,
      checkedAt: Date.now(),
      latencyMs: Date.now() - started,
    };
  } catch {
    return { online: false, status: 'offline', providers: [], checkedAt: Date.now(), latencyMs: null };
  }
}

export async function sendFeedback(
  baseUrl: string,
  body: FeedbackRequest,
  options: RequestOptions,
): Promise<void> {
  await requestJson(
    endpoint(baseUrl, 'api/v1/feedback'),
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    options,
  );
}
