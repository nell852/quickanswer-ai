/**
 * Fait « briller » la bonne proposition directement sur la page : un halo
 * lumineux animé est dessiné AU-DESSUS de l'élément, dans le Shadow DOM de
 * QuickAnswer. Le site n'est jamais modifié (aucune classe, aucun style ajouté,
 * aucun clic) et le halo ne capte aucun événement (pointer-events: none).
 */
export type HighlightTone = 'success' | 'uncertain';

export interface Highlighter {
  show(targets: Element[], tone: HighlightTone): void;
  clear(): void;
  destroy(): void;
}

const PAD = 4;
const REFRESH_MS = 250;

export class AnswerHighlighter implements Highlighter {
  private readonly layer: HTMLDivElement;
  private items: Array<{ el: Element; box: HTMLDivElement; text: string }> = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly win: Window;

  constructor(root: ShadowRoot | HTMLElement) {
    const doc = root.ownerDocument ?? document;
    this.win = doc.defaultView ?? window;
    this.layer = doc.createElement('div');
    this.layer.className = 'qa-glow-layer';
    this.layer.setAttribute('aria-hidden', 'true');
    this.layer.dataset.testid = 'qa-glow-layer';
    // Avant le panneau : le halo ne recouvre jamais la fenêtre QuickAnswer.
    root.prepend(this.layer);
  }

  get count(): number {
    return this.items.length;
  }

  show(targets: Element[], tone: HighlightTone): void {
    this.clear();
    const doc = this.layer.ownerDocument;
    for (const el of targets) {
      if (!el.isConnected) continue;
      const box = doc.createElement('div');
      box.className = tone === 'uncertain' ? 'qa-glow qa-glow--uncertain' : 'qa-glow';
      box.dataset.testid = 'qa-glow';
      const radius = parseFloat(this.win.getComputedStyle(el).borderTopLeftRadius) || 8;
      box.style.borderRadius = `${radius + PAD}px`;
      const shine = doc.createElement('div');
      shine.className = 'qa-glow-shine';
      const badge = doc.createElement('span');
      badge.className = 'qa-glow-badge';
      badge.textContent = tone === 'uncertain' ? '?' : '✓';
      box.append(shine, badge);
      this.layer.append(box);
      this.items.push({ el, box, text: el.textContent ?? '' });
    }
    if (this.items.length === 0) return;
    this.update();
    // Suit l'élément (défilement, redimensionnement, animations du site).
    this.win.addEventListener('scroll', this.update, { capture: true, passive: true });
    this.win.addEventListener('resize', this.update, { passive: true });
    this.timer = setInterval(this.update, REFRESH_MS);
  }

  clear(): void {
    this.win.removeEventListener('scroll', this.update, { capture: true });
    this.win.removeEventListener('resize', this.update);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.layer.replaceChildren();
    this.items = [];
  }

  destroy(): void {
    this.clear();
    this.layer.remove();
  }

  private readonly update = (): void => {
    for (const { el, box, text } of this.items) {
      // Le site a changé le texte de l'élément (nouvelle question dans les mêmes
      // boutons) : le halo ne désigne plus la bonne réponse, il disparaît.
      const changed = (el.textContent ?? '') !== text;
      const rect = el.isConnected && !changed ? el.getBoundingClientRect() : null;
      if (!rect || rect.width < 2 || rect.height < 2) {
        box.style.display = 'none';
        continue;
      }
      box.style.display = 'block';
      box.style.left = `${rect.left - PAD}px`;
      box.style.top = `${rect.top - PAD}px`;
      box.style.width = `${rect.width + PAD * 2}px`;
      box.style.height = `${rect.height + PAD * 2}px`;
    }
  };
}
