import { z } from 'zod';
import type {
  AnswerResponse,
  BackendStatus,
  ClientError,
  ContentCommand,
  ExtensionSettings,
  FrameRelayResponse,
  HealthCheckResponse,
  HistoryEntry,
  SimpleResponse,
} from '@quickanswer/shared';
import { ApiClientError, checkHealth, requestAnswer, sendFeedback } from '../services/api-client';
import { findSiteConfig } from '../services/storage';
import type { AnswerCache } from './answer-cache';

/**
 * Routage et validation des messages reçus par le service worker.
 * Toute la logique est ici (testable) ; service-worker.ts ne fait que brancher
 * les événements Chrome.
 */

const ImagesSchema = z
  .array(
    z
      .object({
        mime: z.enum(['image/jpeg', 'image/png', 'image/webp']),
        data: z.string().min(16).max(700_000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
        label: z.string().max(60).optional(),
      })
      .strict(),
  )
  .max(4)
  .optional();

const DetectedQuestionSchema = z
  .object({
    requestId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    hash: z.string().regex(/^[a-f0-9]{6,64}$/),
    question: z.string().min(3).max(1000),
    choices: z.array(z.string().min(1).max(300)).max(10),
    language: z.string().regex(/^(auto|[a-z]{2}(-[a-z]{2})?)$/),
    context: z.string().max(2000).optional(),
    multiple: z.boolean().optional(),
    images: ImagesSchema,
    detectedAt: z.number(),
  })
  .strict();

const FrameQuestionSchema = z
  .object({
    question: z.string().min(3).max(1000),
    choices: z.array(z.string().min(1).max(300)).max(10),
    context: z.string().max(2000).optional(),
    multiple: z.boolean().optional(),
    images: ImagesSchema,
    key: z.string().regex(/^[a-f0-9]{6,64}$/).optional(),
  })
  .strict();

const HighlightSchema = z
  .object({
    hash: z.string().regex(/^[a-f0-9]{6,64}$/),
    indices: z.array(z.number().int().min(0).max(9)).max(10),
    uncertain: z.boolean(),
    frameId: z.number().int().min(1),
  })
  .strict();

const MessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('QA_ANSWER'), payload: DetectedQuestionSchema }),
  z.object({ type: z.literal('QA_FRAME_QUESTION'), payload: FrameQuestionSchema }),
  z.object({ type: z.literal('QA_FRAME_HIGHLIGHT'), payload: HighlightSchema }),
  z.object({ type: z.literal('QA_CANCEL'), payload: z.object({ requestId: z.string().max(64) }) }),
  z.object({ type: z.literal('QA_HEALTH') }),
  z.object({ type: z.literal('QA_SYNC_SCRIPTS') }),
  z.object({
    type: z.literal('QA_FEEDBACK'),
    payload: z.object({
      requestId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
      questionHash: z.string().regex(/^[A-Za-z0-9]{6,128}$/),
      answer: z.string().min(1).max(500),
      provider: z.enum(['groq', 'gemini', 'openrouter', 'xai', 'anthropic']).optional(),
      reason: z.enum(['incorrect', 'incomplete', 'other']),
      comment: z.string().max(500).optional(),
    }),
  }),
]);

export interface HandlerDeps {
  extensionId: string;
  getSettings: () => Promise<ExtensionSettings>;
  addHistory: (entry: HistoryEntry) => Promise<void>;
  syncScripts: () => Promise<unknown>;
  cache: AnswerCache;
  api?: {
    requestAnswer: typeof requestAnswer;
    checkHealth: typeof checkHealth;
    sendFeedback: typeof sendFeedback;
  };
  /** Envoi vers un cadre précis d'un onglet (défaut : chrome.tabs.sendMessage). */
  sendToFrame?: (tabId: number, frameId: number, message: ContentCommand) => Promise<unknown>;
  /** Durée de validité du dernier état de santé (évite de surcharger le backend). */
  healthTtlMs?: number;
  now?: () => number;
}

const error = (code: ClientError['code'], message: string): { ok: false; error: ClientError } => ({
  ok: false,
  error: { code, message },
});

export function createMessageHandler(deps: HandlerDeps) {
  const api = deps.api ?? { requestAnswer, checkHealth, sendFeedback };
  const now = deps.now ?? Date.now;
  const healthTtl = deps.healthTtlMs ?? 5000;
  const sendToFrame =
    deps.sendToFrame ?? ((tabId: number, frameId: number, message: ContentCommand) => chrome.tabs.sendMessage(tabId, message, { frameId }));

  /** Requête en cours par onglet : une nouvelle question annule la précédente. */
  const inflight = new Map<number, { requestId: string; controller: AbortController }>();
  let lastHealth: { url: string; status: BackendStatus } | null = null;

  function senderHost(sender: chrome.runtime.MessageSender): string | null {
    try {
      return sender.url ? new URL(sender.url).hostname : null;
    } catch {
      return null;
    }
  }

  async function handleAnswer(
    payload: z.infer<typeof DetectedQuestionSchema>,
    sender: chrome.runtime.MessageSender,
  ): Promise<AnswerResponse> {
    const tabId = sender.tab?.id;
    if (tabId === undefined) return error('FORBIDDEN', 'Message hors onglet refusé.');

    const settings = await deps.getSettings();
    if (!settings.enabled) return error('DISABLED', 'QuickAnswer AI est désactivé.');
    const host = senderHost(sender);
    if (!host || !findSiteConfig(settings, host)) {
      return error('FORBIDDEN', "Ce site n'est pas dans la liste des sites autorisés.");
    }

    // Annule la requête obsolète de cet onglet.
    inflight.get(tabId)?.controller.abort();

    const cached = await deps.cache.get(payload.hash);
    if (cached) {
      return { ok: true, result: { ...cached, requestId: payload.requestId, latencyMs: 0 }, fromCache: true };
    }

    const controller = new AbortController();
    inflight.set(tabId, { requestId: payload.requestId, controller });
    try {
      const result = await api.requestAnswer(
        settings.backendUrl,
        {
          requestId: payload.requestId,
          question: payload.question,
          choices: payload.choices,
          language: payload.language,
          ...(payload.context ? { context: payload.context } : {}),
          ...(payload.multiple ? { multiple: true } : {}),
          ...(payload.images?.length ? { images: payload.images } : {}),
        },
        { signal: controller.signal, timeoutMs: settings.timeoutMs },
      );
      if (result.status !== 'unknown') await deps.cache.set(payload.hash, result);
      await deps
        .addHistory({
          id: payload.requestId,
          hash: payload.hash,
          question: payload.question,
          choices: payload.choices,
          answer: result.answer,
          confidence: result.confidence,
          status: result.status,
          provider: result.provider,
          latencyMs: result.latencyMs,
          host,
          at: now(),
        })
        .catch(() => undefined);
      return { ok: true, result, fromCache: false };
    } catch (err) {
      if (err instanceof ApiClientError) return error(err.code, err.message);
      return error('NETWORK_ERROR', 'Erreur inattendue lors de la requête.');
    } finally {
      if (inflight.get(tabId)?.requestId === payload.requestId) inflight.delete(tabId);
    }
  }

  /**
   * Question détectée dans une iframe : on la confie au cadre principal de
   * l'onglet, qui l'affiche dans son panneau. `relayed: false` si le cadre
   * principal n'a pas de content script (site non autorisé) : l'iframe
   * affiche alors son propre panneau.
   */
  async function handleFrameQuestion(
    payload: z.infer<typeof FrameQuestionSchema>,
    sender: chrome.runtime.MessageSender,
  ): Promise<FrameRelayResponse> {
    const tabId = sender.tab?.id;
    if (tabId === undefined) return error('FORBIDDEN', 'Message hors onglet refusé.');
    if (!sender.frameId) return { ok: true, relayed: false }; // Déjà le cadre principal.

    const settings = await deps.getSettings();
    if (!settings.enabled) return error('DISABLED', 'QuickAnswer AI est désactivé.');
    const host = senderHost(sender);
    if (!host || !findSiteConfig(settings, host)) {
      return error('FORBIDDEN', "Ce site n'est pas dans la liste des sites autorisés.");
    }
    try {
      const res = await sendToFrame(tabId, 0, {
        type: 'QA_RELAYED_QUESTION',
        payload: { ...payload, frameHost: host, frameId: sender.frameId },
      });
      return { ok: true, relayed: (res as { ok?: unknown } | undefined)?.ok === true };
    } catch {
      return { ok: true, relayed: false };
    }
  }

  /** Cadre principal → iframe qui a détecté la question : faire briller la réponse là-bas. */
  async function handleFrameHighlight(
    payload: z.infer<typeof HighlightSchema>,
    sender: chrome.runtime.MessageSender,
  ): Promise<SimpleResponse> {
    const tabId = sender.tab?.id;
    if (tabId === undefined || sender.frameId !== 0) return error('FORBIDDEN', 'Réservé au cadre principal.');
    const { frameId, ...command } = payload;
    try {
      await sendToFrame(tabId, frameId, { type: 'QA_HIGHLIGHT', payload: command });
    } catch {
      /* iframe fermée entre-temps */
    }
    return { ok: true };
  }

  async function handleHealth(): Promise<HealthCheckResponse> {
    const settings = await deps.getSettings();
    if (lastHealth && lastHealth.url === settings.backendUrl && now() - lastHealth.status.checkedAt < healthTtl) {
      return { ok: true, status: lastHealth.status };
    }
    const status = await api.checkHealth(settings.backendUrl);
    lastHealth = { url: settings.backendUrl, status };
    return { ok: true, status };
  }

  return {
    async handle(message: unknown, sender: chrome.runtime.MessageSender): Promise<unknown> {
      // Seuls les scripts de CETTE extension sont acceptés.
      if (sender.id !== deps.extensionId) return error('FORBIDDEN', 'Expéditeur non autorisé.');

      const parsed = MessageSchema.safeParse(message);
      if (!parsed.success) return error('BAD_REQUEST', 'Message invalide.');
      const msg = parsed.data;

      switch (msg.type) {
        case 'QA_ANSWER':
          return handleAnswer(msg.payload, sender);

        case 'QA_FRAME_QUESTION':
          return handleFrameQuestion(msg.payload, sender);

        case 'QA_FRAME_HIGHLIGHT':
          return handleFrameHighlight(msg.payload, sender);

        case 'QA_CANCEL': {
          for (const [tabId, entry] of inflight) {
            if (entry.requestId === msg.payload.requestId && (sender.tab?.id === undefined || sender.tab.id === tabId)) {
              entry.controller.abort();
              inflight.delete(tabId);
            }
          }
          return { ok: true } satisfies SimpleResponse;
        }

        case 'QA_HEALTH':
          return handleHealth();

        case 'QA_SYNC_SCRIPTS':
          await deps.syncScripts();
          return { ok: true } satisfies SimpleResponse;

        case 'QA_FEEDBACK': {
          const settings = await deps.getSettings();
          try {
            await api.sendFeedback(settings.backendUrl, msg.payload, { timeoutMs: 5000 });
            return { ok: true } satisfies SimpleResponse;
          } catch (err) {
            if (err instanceof ApiClientError) return error(err.code, err.message);
            return error('NETWORK_ERROR', 'Envoi du signalement impossible.');
          }
        }
      }
    },

    /** Pour les tests : nombre de requêtes en cours. */
    get inflightCount() {
      return inflight.size;
    },
  };
}

export type MessageHandler = ReturnType<typeof createMessageHandler>;
