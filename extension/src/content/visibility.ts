/**
 * Détermine si un élément est réellement visible par l'utilisateur.
 * Utilise Element.checkVisibility() (Chrome ≥ 121) quand il existe, avec un
 * repli sur l'analyse des styles calculés de l'élément et de ses ancêtres.
 */
export type VisibilityCheck = (el: Element) => boolean;

export const isElementVisible: VisibilityCheck = (el) => {
  if (!el.isConnected) return false;
  if (el.closest('[hidden], [aria-hidden="true"], [inert]')) return false;

  const withCheck = el as Element & {
    checkVisibility?: (opts?: Record<string, boolean>) => boolean;
  };
  if (typeof withCheck.checkVisibility === 'function') {
    if (
      !withCheck.checkVisibility({
        checkOpacity: true,
        checkVisibilityCSS: true,
        contentVisibilityAuto: true,
        opacityProperty: true,
        visibilityProperty: true,
      })
    ) {
      return false;
    }
    // Élément visible mais de taille nulle (ou écrasé hors écran par clip).
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && !isFading(el);
  }
  return isVisibleByStyle(el);
};

/**
 * Élément en train de s'effacer (opacité cumulée < 0,5) : typiquement
 * l'ancienne question pendant l'animation de transition. Il n'est plus lu.
 */
export function isFading(el: Element): boolean {
  const view = el.ownerDocument.defaultView;
  if (!view) return false;
  let opacity = 1;
  let node: Element | null = el;
  for (let depth = 0; node && depth < 12; depth++) {
    const value = parseFloat(view.getComputedStyle(node).opacity);
    if (!Number.isNaN(value)) opacity *= value;
    if (opacity < 0.5) return true;
    node = node.parentElement;
  }
  return false;
}

/** Repli sans layout : display / visibility / opacity sur la chaîne d'ancêtres. */
export function isVisibleByStyle(el: Element): boolean {
  const view = el.ownerDocument.defaultView;
  if (!view) return true;
  let node: Element | null = el;
  let depth = 0;
  while (node && depth < 50) {
    const style = view.getComputedStyle(node);
    if (style.display === 'none') return false;
    if (depth === 0 && (style.visibility === 'hidden' || style.visibility === 'collapse')) return false;
    if (style.opacity === '0') return false;
    node = node.parentElement;
    depth++;
  }
  return !isFading(el);
}
