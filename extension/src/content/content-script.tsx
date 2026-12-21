/**
 * Point d'entrée du content script QuickAnswer AI.
 *
 * Injecté uniquement sur les sites autorisés (enregistrement dynamique par le
 * service worker, ou injection ponctuelle depuis la popup). Il ne lit que les
 * textes nécessaires à l'identification des questions, n'envoie jamais le
 * contenu complet de la page et n'interagit jamais avec le site (aucun clic,
 * aucune saisie, aucune soumission de réponse).
 */
import type { ContentCommand, ExtensionSettings, FrameQuestion } from '@quickanswer/shared';
import { isContextValid, messaging } from '../services/messaging';
import { findSiteConfig, storage } from '../services/storage';
import { AnswerHighlighter } from './answer-highlighter';
import { QuickAnswerController } from './controller';
import { createPanelHost, mountPanel } from './mount-panel';

interface QuickAnswerGlobal {
  __quickAnswer?: { controller: QuickAnswerController };
  __quickAnswerManual?: boolean;
}

const isTopFrame = window.top === window;

/** Hôte du cadre principal vu depuis une iframe (même d'une autre origine). */
function topFrameHost(): string | null {
  const origins = location.ancestorOrigins;
  const top = origins && origins.length > 0 ? origins[origins.length - 1] : null;
  if (!top) return null;
  try {
    return new URL(top).hostname;
  } catch {
    return null;
  }
}

/**
 * Relais iframe → cadre principal. Défini seulement si le cadre principal est
 * lui aussi autorisé (il aura donc son propre panneau) ; quelques nouvelles
 * tentatives couvrent le cas où son content script démarre après celui de l'iframe.
 */
function createRelay(settings: ExtensionSettings): ((q: FrameQuestion) => Promise<boolean>) | undefined {
  if (isTopFrame) return undefined;
  const topHost = topFrameHost();
  if (!topHost || !findSiteConfig(settings, topHost)) return undefined;
  return async (question) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      if (await messaging.relayQuestion(question)) return true;
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
    return false;
  };
}

async function bootstrap(): Promise<void> {
  const scope = window as unknown as QuickAnswerGlobal;

  // Double injection (script enregistré + injection depuis la popup) : on
  // réaffiche simplement le panneau existant.
  if (scope.__quickAnswer) {
    scope.__quickAnswer.controller.show();
    return;
  }

  const host = location.hostname;
  const settings = await storage.getSettings();
  if (!findSiteConfig(settings, host)) return; // Site non autorisé : aucune action.

  const { host: panelHost, shadow, mountPoint } = createPanelHost(document);
  const controller = new QuickAnswerController({
    highlighter: new AnswerHighlighter(shadow),
    doc: document,
    host,
    storage,
    messaging,
    ignore: (node) => node === panelHost || panelHost.contains(node),
    relay: createRelay(settings),
  });
  scope.__quickAnswer = { controller };

  const mounted = mountPanel(controller, panelHost, mountPoint);

  // Commandes de la popup (afficher le panneau…), uniquement depuis cette extension.
  chrome.runtime.onMessage.addListener((message: ContentCommand, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === 'QA_RELAYED_QUESTION') {
      if (!isTopFrame) return;
      sendResponse({ ok: controller.receiveRelayed(message.payload) });
      return;
    }
    if (message?.type === 'QA_HIGHLIGHT') {
      // Halo demandé par le cadre principal pour une question de cette iframe.
      controller.highlightFromTop(message.payload);
      sendResponse({ ok: true });
      return;
    }
    // Iframe qui relaie ses questions : c'est le panneau du cadre principal qui répond.
    if (controller.relaying) return;
    if (message?.type === 'QA_SHOW_PANEL') {
      controller.show();
      sendResponse({ ok: true });
    } else if (message?.type === 'QA_PING') {
      sendResponse({ ok: true, monitoring: controller.store.getState().monitoring });
    }
  });

  // Extension rechargée/désinstallée : on nettoie proprement.
  const watchdog = setInterval(() => {
    if (!isContextValid()) {
      clearInterval(watchdog);
      controller.destroy();
      mounted.unmount();
      delete scope.__quickAnswer;
    }
  }, 5000);

  // L'injection depuis la popup (activation explicite) démarre la surveillance
  // même si le démarrage automatique est désactivé pour ce site. Le drapeau
  // vit dans le monde isolé de l'extension : la page ne peut ni le lire ni l'écrire.
  const manual = scope.__quickAnswerManual === true;
  delete scope.__quickAnswerManual;
  await controller.start(manual);
}

void bootstrap().catch((err) => {
  console.warn('[QuickAnswer AI] Initialisation impossible :', err);
});
