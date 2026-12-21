/**
 * Surveillance optimisée du DOM via MutationObserver.
 *
 *  - Les mutations sont regroupées (debounce) puis transmises en un seul lot.
 *  - Un délai maximal (maxWait) garantit un traitement même si la page mute
 *    en continu (animations, horloges…).
 *  - Seuls les sous-arbres réellement modifiés sont transmis (jamais tout le
 *    DOM), après filtrage des nœuds non pertinents et des doublons imbriqués.
 */
export interface DomObserverOptions {
  root: Node;
  onChange: (roots: Element[]) => void;
  debounceMs?: number;
  maxWaitMs?: number;
  /** Appelé immédiatement (sans attente) avec les mutations brutes. */
  onRecords?: (records: MutationRecord[]) => void;
  /** Nœuds à ignorer (ex. hôte du panneau QuickAnswer). */
  ignore?: (node: Node) => boolean;
  /** Au-delà, on transmet l'ancêtre commun au lieu de chaque racine. */
  maxRoots?: number;
}

const IRRELEVANT_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'LINK',
  'META',
  'HEAD',
  'TITLE',
  'svg',
  'SVG',
  'CANVAS',
  'IFRAME',
  'VIDEO',
  'AUDIO',
  'IMG',
  'PICTURE',
  'SOURCE',
  'BR',
  'HR',
]);

const WATCHED_ATTRIBUTES = ['class', 'style', 'hidden', 'aria-hidden', 'open'];

export class DomObserver {
  private observer: MutationObserver | null = null;
  private pending = new Set<Element>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly maxRoots: number;

  constructor(private readonly options: DomObserverOptions) {
    this.debounceMs = options.debounceMs ?? 200;
    this.maxWaitMs = options.maxWaitMs ?? 1000;
    this.maxRoots = options.maxRoots ?? 40;
  }

  get active(): boolean {
    return this.observer !== null;
  }

  start(): void {
    if (this.observer) return;
    this.observer = new MutationObserver((records) => this.collect(records));
    this.observer.observe(this.options.root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: WATCHED_ATTRIBUTES,
    });
  }

  stop(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.clearTimers();
    this.pending.clear();
  }

  /** Force le traitement immédiat des mutations en attente. */
  flush(): void {
    if (this.observer) this.collect(this.observer.takeRecords());
    this.clearTimers();
    if (this.pending.size === 0) return;
    const roots = compactRoots([...this.pending], this.maxRoots);
    this.pending.clear();
    this.options.onChange(roots);
  }

  private collect(records: MutationRecord[]): void {
    if (records.length > 0) this.options.onRecords?.(records);
    for (const record of records) {
      if (record.type === 'childList') {
        record.addedNodes.forEach((node) => this.consider(node));
        // Un retrait de texte dans un conteneur modifie aussi son contenu.
        if (record.removedNodes.length > 0 && record.target.nodeType === Node.ELEMENT_NODE) {
          const hadText = [...record.removedNodes].some((n) => (n.textContent ?? '').trim().length > 0);
          if (hadText) this.consider(record.target);
        }
      } else if (record.type === 'characterData') {
        this.consider(record.target);
      } else if (record.type === 'attributes') {
        // Changement de visibilité : seulement pour des éléments contenant du texte.
        const el = record.target as Element;
        const len = el.textContent?.length ?? 0;
        if (len > 0 && len < 20_000) this.consider(el);
      }
    }
    if (this.pending.size > 0) this.schedule();
  }

  private consider(node: Node): void {
    let el: Element | null =
      node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    if (!el || !el.isConnected) return;
    if (node.nodeType === Node.TEXT_NODE && !(node.textContent ?? '').trim()) return;
    if (IRRELEVANT_TAGS.has(el.tagName)) {
      // Une image/SVG ajoutée n'est pas pertinente ; ignore sans remonter.
      return;
    }
    if (this.options.ignore?.(el)) return;
    // Remonte d'un niveau pour les éléments en ligne (span, b…) afin de capturer la phrase entière.
    if (el.parentElement && isInline(el)) el = el.parentElement;
    this.pending.add(el);
  }

  private schedule(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => this.flush(), this.debounceMs);
    if (!this.maxWaitTimer) this.maxWaitTimer = setTimeout(() => this.flush(), this.maxWaitMs);
  }

  private clearTimers(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.maxWaitTimer) clearTimeout(this.maxWaitTimer);
    this.debounceTimer = null;
    this.maxWaitTimer = null;
  }
}

const INLINE_TAGS = new Set(['SPAN', 'B', 'STRONG', 'I', 'EM', 'U', 'MARK', 'SMALL', 'SUB', 'SUP', 'CODE', 'A', 'ABBR', 'Q', 'FONT']);

function isInline(el: Element): boolean {
  return INLINE_TAGS.has(el.tagName);
}

/**
 * Supprime les racines contenues dans d'autres racines et, si elles sont trop
 * nombreuses, les remplace par leur plus proche ancêtre commun.
 */
export function compactRoots(elements: Element[], maxRoots = 40): Element[] {
  const connected = elements.filter((e) => e.isConnected);
  const roots = connected.filter(
    (el) => !connected.some((other) => other !== el && other.contains(el)),
  );
  if (roots.length <= maxRoots) return roots;
  let ancestor: Element | null = roots[0] ?? null;
  for (const el of roots) {
    while (ancestor && !ancestor.contains(el)) ancestor = ancestor.parentElement;
  }
  return ancestor ? [ancestor] : roots.slice(0, maxRoots);
}
