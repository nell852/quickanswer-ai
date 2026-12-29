/**
 * Analyse des images de la capture (mode « écran projeté »), sans dépendance
 * au navigateur : testable avec des images synthétiques.
 *
 * Principe : chaque image est réduite à une miniature en niveaux de gris
 * (64 px de large). On compare la proportion de pixels qui ont changé :
 *  - un minuteur ou une barre de progression ne modifie que quelques pixels ;
 *  - une nouvelle question en modifie des centaines (texte + boutons) ;
 *  - une transition animée en modifie beaucoup, image après image.
 * L'image n'est envoyée au serveur qu'une fois l'écran STABLE et réellement
 * différent de la dernière image envoyée : jamais deux fois la même question.
 */

/** Miniature en niveaux de gris (luminance 0-255). */
export interface GrayFrame {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Zone utile de l'image, en fractions (0 → 1) de la largeur et de la hauteur. */
export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const FULL_BOUNDS: Bounds = { x: 0, y: 0, width: 1, height: 1 };

/** Largeur des miniatures d'analyse (empreinte recadrée sur le téléphone). */
export const FINGERPRINT_WIDTH = 96;
/** Écart de luminance au-delà duquel un pixel est considéré comme modifié. */
const PIXEL_DELTA = 24;

/** Convertit des pixels RGBA (canvas) en luminance. */
export function toGray(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number): GrayFrame {
  const data = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < data.length; i++, p += 4) {
    // Luminance Rec. 601, en entiers.
    data[i] = (rgba[p]! * 77 + rgba[p + 1]! * 150 + rgba[p + 2]! * 29) >> 8;
  }
  return { width, height, data };
}

/** Proportion (0 → 1) des pixels qui ont nettement changé entre deux miniatures. */
export function changedFraction(a: GrayFrame, b: GrayFrame, delta = PIXEL_DELTA): number {
  if (a.width !== b.width || a.height !== b.height) return 1;
  let changed = 0;
  for (let i = 0; i < a.data.length; i++) {
    if (Math.abs(a.data[i]! - b.data[i]!) > delta) changed++;
  }
  return a.data.length ? changed / a.data.length : 0;
}

export function frameStats(frame: GrayFrame): { mean: number; std: number } {
  const n = frame.data.length || 1;
  let sum = 0;
  for (const v of frame.data) sum += v;
  const mean = sum / n;
  let sq = 0;
  for (const v of frame.data) sq += (v - mean) ** 2;
  return { mean, std: Math.sqrt(sq / n) };
}

/**
 * Écran noir : application qui bloque la capture (contenu protégé), écran du
 * téléphone éteint ou projection interrompue. Rien à analyser.
 */
export function isBlackFrame(frame: GrayFrame): boolean {
  const { mean, std } = frameStats(frame);
  return mean < 18 && std < 6;
}

/**
 * Zone utile : retire les bandes unies autour de l'écran du téléphone
 * (bandes noires d'un récepteur AirPlay, fond de fenêtre…). Les fractions
 * retournées s'appliquent ensuite à l'image en pleine résolution.
 */
export function contentBounds(frame: GrayFrame, tolerance = 14): Bounds {
  const { width: w, height: h, data } = frame;
  if (!w || !h) return FULL_BOUNDS;
  const bg = data[0]!;
  const differs = (v: number) => Math.abs(v - bg) > tolerance;
  const rowHasContent = (y: number) => {
    for (let x = 0; x < w; x++) if (differs(data[y * w + x]!)) return true;
    return false;
  };
  const colHasContent = (x: number, top: number, bottom: number) => {
    for (let y = top; y <= bottom; y++) if (differs(data[y * w + x]!)) return true;
    return false;
  };
  let top = 0;
  while (top < h && !rowHasContent(top)) top++;
  if (top >= h) return FULL_BOUNDS; // image unie
  let bottom = h - 1;
  while (bottom > top && !rowHasContent(bottom)) bottom--;
  let left = 0;
  while (left < w && !colHasContent(left, top, bottom)) left++;
  let right = w - 1;
  while (right > left && !colHasContent(right, top, bottom)) right--;

  const bounds: Bounds = {
    x: left / w,
    y: top / h,
    width: (right - left + 1) / w,
    height: (bottom - top + 1) / h,
  };
  // Zone minuscule : probablement un artefact, on garde l'image entière.
  if (bounds.width * bounds.height < 0.15) return FULL_BOUNDS;
  // Marge d'un pixel de miniature pour ne pas rogner le texte au bord.
  const mx = 1 / w;
  const my = 1 / h;
  const x = Math.max(0, bounds.x - mx);
  const y = Math.max(0, bounds.y - my);
  return {
    x,
    y,
    width: Math.min(1 - x, bounds.width + 2 * mx),
    height: Math.min(1 - y, bounds.height + 2 * my),
  };
}

export type Sensitivity = 'low' | 'normal' | 'high';

export interface DetectorOptions {
  /** Au-delà de cette proportion de pixels modifiés entre deux images, l'écran bouge. */
  motionThreshold: number;
  /** Proportion minimale de pixels modifiés depuis le dernier envoi pour un nouvel envoi. */
  changeThreshold: number;
  /** Durée pendant laquelle l'écran doit rester immobile avant l'envoi. */
  stableMs: number;
}

export const SENSITIVITY_PRESETS: Record<Sensitivity, DetectorOptions> = {
  low: { motionThreshold: 0.006, changeThreshold: 0.02, stableMs: 400 },
  normal: { motionThreshold: 0.004, changeThreshold: 0.01, stableMs: 300 },
  high: { motionThreshold: 0.003, changeThreshold: 0.006, stableMs: 250 },
};

export type DetectorState =
  /** Écran stable, déjà envoyé : rien à faire. */
  | 'idle'
  /** L'écran change (animation, transition) : on attend. */
  | 'moving'
  /** L'écran vient de s'immobiliser : délai de stabilité en cours. */
  | 'settling'
  /** Écran noir. */
  | 'black'
  /** Nouvel écran stable : à envoyer au serveur. */
  | 'commit';

/** Détecte les nouveaux écrans stables à partir d'une suite de miniatures. */
export class ChangeDetector {
  private previous: GrayFrame | null = null;
  private previousAt = 0;
  private committed: GrayFrame | null = null;
  private stableSince: number | null = null;

  constructor(private options: DetectorOptions = SENSITIVITY_PRESETS.normal) {}

  setOptions(options: DetectorOptions): void {
    this.options = options;
  }

  push(frame: GrayFrame, now: number): DetectorState {
    const motion = this.previous ? changedFraction(this.previous, frame) : 1;
    const previousAt = this.previousAt;
    this.previous = frame;
    this.previousAt = now;
    if (isBlackFrame(frame)) {
      this.stableSince = null;
      return 'black';
    }
    if (motion > this.options.motionThreshold) {
      this.stableSince = null;
      return 'moving';
    }
    // Identique à l'image précédente : l'écran est immobile depuis celle-ci.
    this.stableSince ??= previousAt;
    if (now - this.stableSince < this.options.stableMs) return 'settling';
    if (this.committed && changedFraction(this.committed, frame) <= this.options.changeThreshold) return 'idle';
    this.committed = frame;
    return 'commit';
  }

  /** Autorise un nouvel envoi du même écran (lecture précédente insuffisante). */
  forgetCommitted(): void {
    this.committed = null;
    this.stableSince = null;
  }

  reset(): void {
    this.previous = null;
    this.committed = null;
    this.stableSince = null;
  }
}

/** Forme canonique d'une question (comparaison insensible aux accents, à la casse, à la ponctuation). */
export function canonicalQuestion(question: string, choices: string[] = []): string {
  const norm = (s: string) =>
    s
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  return [norm(question), ...choices.map(norm).sort()].join('|');
}
