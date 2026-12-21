import type {
  AnswerResponse,
  ClientError,
  ContentCommand,
  DetectedQuestion,
  ExtensionRequest,
  FeedbackRequest,
  FrameQuestion,
  FrameRelayResponse,
  HealthCheckResponse,
  HighlightCommand,
  SimpleResponse,
} from '@quickanswer/shared';

/**
 * Messagerie typée entre content script / popup et service worker
 * (chrome.runtime.sendMessage). Gère :
 *  - le réveil du service worker (nouvelle tentative si "Receiving end does not exist") ;
 *  - l'invalidation du contexte après rechargement de l'extension.
 */
export class ContextInvalidatedError extends Error {
  constructor() {
    super("L'extension a été rechargée : actualisez la page pour réactiver QuickAnswer AI.");
    this.name = 'ContextInvalidatedError';
  }
}

export function isContextValid(): boolean {
  try {
    return typeof chrome !== 'undefined' && !!chrome.runtime?.id;
  } catch {
    return false;
  }
}

export async function sendToBackground<T>(message: ExtensionRequest, attempt = 0): Promise<T> {
  if (!isContextValid()) throw new ContextInvalidatedError();
  try {
    const response = (await chrome.runtime.sendMessage(message)) as T | undefined;
    if (response === undefined) throw new Error('Réponse vide du service worker.');
    return response;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/context invalidated/i.test(msg)) throw new ContextInvalidatedError();
    // Le service worker MV3 peut être en cours de redémarrage : une nouvelle tentative suffit.
    if (attempt < 2 && /receiving end does not exist|could not establish connection|message port closed/i.test(msg)) {
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
      return sendToBackground<T>(message, attempt + 1);
    }
    throw err;
  }
}

function toClientError(err: unknown): ClientError {
  if (err instanceof ContextInvalidatedError) return { code: 'CONTEXT_INVALIDATED', message: err.message };
  return { code: 'NETWORK_ERROR', message: "Impossible de joindre le service d'arrière-plan de l'extension." };
}

export const messaging = {
  async requestAnswer(question: DetectedQuestion): Promise<AnswerResponse> {
    try {
      return await sendToBackground<AnswerResponse>({ type: 'QA_ANSWER', payload: question });
    } catch (err) {
      return { ok: false, error: toClientError(err) };
    }
  },

  /** Iframe → cadre principal (via le service worker). Vrai si la question a été prise en charge. */
  async relayQuestion(payload: FrameQuestion): Promise<boolean> {
    try {
      const res = await sendToBackground<FrameRelayResponse>({ type: 'QA_FRAME_QUESTION', payload });
      return res.ok && res.relayed;
    } catch {
      return false;
    }
  },

  /** Cadre principal → iframe source : faire briller la réponse dans l'iframe. */
  async highlightInFrame(payload: HighlightCommand & { frameId: number }): Promise<void> {
    try {
      await sendToBackground<SimpleResponse>({ type: 'QA_FRAME_HIGHLIGHT', payload });
    } catch {
      /* sans conséquence */
    }
  },

  async cancel(requestId: string): Promise<void> {
    try {
      await sendToBackground<SimpleResponse>({ type: 'QA_CANCEL', payload: { requestId } });
    } catch {
      /* rien à annuler */
    }
  },

  async checkHealth(): Promise<HealthCheckResponse | null> {
    try {
      return await sendToBackground<HealthCheckResponse>({ type: 'QA_HEALTH' });
    } catch {
      return null;
    }
  },

  async syncScripts(): Promise<SimpleResponse> {
    try {
      return await sendToBackground<SimpleResponse>({ type: 'QA_SYNC_SCRIPTS' });
    } catch (err) {
      return { ok: false, error: toClientError(err) };
    }
  },

  async sendFeedback(payload: FeedbackRequest): Promise<SimpleResponse> {
    try {
      return await sendToBackground<SimpleResponse>({ type: 'QA_FEEDBACK', payload });
    } catch (err) {
      return { ok: false, error: toClientError(err) };
    }
  },

  /** Popup → content script d'un onglet. */
  async sendToTab(tabId: number, command: ContentCommand): Promise<boolean> {
    try {
      await chrome.tabs.sendMessage(tabId, command);
      return true;
    } catch {
      return false;
    }
  },
};

export type MessagingService = typeof messaging;
