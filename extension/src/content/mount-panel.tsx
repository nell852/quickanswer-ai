import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { FloatingPanel } from '../components/FloatingPanel';
import panelCss from '../styles/globals.css?inline';
import type { QuickAnswerController } from './controller';
import { PanelContext } from './panel-context';

export const HOST_TAG = 'quickanswer-ai';
const FONT_FILE = 'fonts/inter-latin-wght-normal.woff2';

/** Charge la police Inter embarquée dans l'extension (utilisable dans le Shadow DOM). */
function loadFont(doc: Document): void {
  try {
    if (!('fonts' in doc) || typeof FontFace === 'undefined') return;
    const already = [...doc.fonts].some((f) => f.family.replace(/"/g, '') === 'Inter Variable');
    if (already) return;
    const face = new FontFace('Inter Variable', `url("${chrome.runtime.getURL(FONT_FILE)}") format("woff2")`, {
      weight: '100 900',
      style: 'normal',
      display: 'swap',
    });
    doc.fonts.add(face);
    // Si la CSP du site bloque la police, le panneau utilise la police système.
    face.load().catch(() => undefined);
  } catch {
    /* repli police système */
  }
}

export interface MountedPanel {
  host: HTMLElement;
  /** Vrai si le nœud appartient à l'interface QuickAnswer. */
  contains(node: Node): boolean;
  unmount(): void;
}

/** Crée l'hôte isolé (Shadow DOM) et y monte le panneau React. */
export function createPanelHost(doc: Document = document): {
  host: HTMLElement;
  shadow: ShadowRoot;
  mountPoint: HTMLElement;
} {
  const host = doc.createElement(HOST_TAG);
  host.setAttribute('data-quickanswer', '');
  // Hôte de taille nulle : il ne recouvre jamais la page, seuls ses enfants
  // positionnés (panneau / pastille) captent les événements.
  host.style.cssText =
    'all: initial !important; position: fixed !important; top: 0 !important; left: 0 !important; ' +
    'width: 0 !important; height: 0 !important; z-index: 2147483647 !important; display: block !important;';
  const shadow = host.attachShadow({ mode: 'open' });
  const style = doc.createElement('style');
  style.textContent = panelCss;
  const mountPoint = doc.createElement('div');
  mountPoint.style.cssText = 'pointer-events: none;';
  shadow.append(style, mountPoint);
  return { host, shadow, mountPoint };
}

export function mountPanel(controller: QuickAnswerController, host: HTMLElement, mountPoint: HTMLElement): MountedPanel {
  const doc = host.ownerDocument;
  loadFont(doc);
  // Attaché à <html> plutôt qu'à <body> : résiste aux frameworks qui remplacent <body>.
  doc.documentElement.append(host);
  const root = createRoot(mountPoint);
  root.render(
    <StrictMode>
      <PanelContext.Provider value={{ store: controller.store, actions: controller.actions }}>
        <FloatingPanel />
      </PanelContext.Provider>
    </StrictMode>,
  );

  // Si le site retire notre hôte (re-rendu complet), on le remet en place.
  const guard = new MutationObserver(() => {
    if (!host.isConnected) doc.documentElement.append(host);
  });
  guard.observe(doc.documentElement, { childList: true });

  return {
    host,
    contains: (node: Node) => node === host || host.contains(node),
    unmount() {
      guard.disconnect();
      root.unmount();
      host.remove();
    },
  };
}
