import type { QuestionImage } from '@quickanswer/shared';
import { choiceImage } from './question-extractor';
import type { VisibilityCheck } from './visibility';

/**
 * Images d'une question (drapeau, schéma, graphique, capture de code…) :
 * repérées dans la carte de la question, réduites à 768 px et encodées en JPEG
 * pour être analysées par un modèle multimodal (Gemini).
 *
 * Seules les images DÉJÀ affichées dans la carte de la question sont lues ;
 * les icônes, logos et pixels de suivi sont ignorés.
 */
export const MAX_IMAGES = 4;
const MAX_SIDE = 768;
const MIN_SIDE = 48;
const DECORATIVE = /(icon|logo|avatar|sprite|emoji|spinner|loader|loading|pixel|tracking|gravatar|badge)/i;

export interface ImageTarget {
  img: HTMLImageElement;
  label: string;
}

/** Images utiles de la question : illustrations de la carte puis propositions illustrées. */
export function findQuestionImages(
  card: Element,
  choiceElements: Element[],
  choices: string[],
  options: { isVisible: VisibilityCheck; ignore?: (el: Element) => boolean },
): ImageTarget[] {
  const targets: ImageTarget[] = [];
  const inChoice = (img: Element) => choiceElements.some((el) => el === img || el.contains(img));

  for (const img of card.querySelectorAll('img')) {
    if (targets.length >= MAX_IMAGES) break;
    if (inChoice(img) || options.ignore?.(img) || !isUseful(img, options.isVisible)) continue;
    targets.push({ img, label: 'image de la question' });
  }
  choiceElements.forEach((el, i) => {
    const img = choiceImage(el);
    if (!img || targets.length >= MAX_IMAGES || !isUseful(img, options.isVisible)) return;
    // Libellé court : le serveur refuse les libellés de plus de 60 caractères.
    const name = (choices[i] ?? `Image ${i + 1}`).slice(0, 40);
    targets.push({ img, label: `proposition « ${name} »` });
  });
  return targets;
}

function isUseful(img: HTMLImageElement, isVisible: VisibilityCheck): boolean {
  const hint = `${img.currentSrc || img.src} ${img.alt} ${typeof img.className === 'string' ? img.className : ''}`;
  if (DECORATIVE.test(hint)) return false;
  // Image encore en chargement : retenue (la capture attend son décodage), sinon
  // la question partirait sans elle puis repartirait une fois l'image affichée.
  if (!img.complete && !img.naturalWidth) {
    const declared = Math.min(img.width || MIN_SIDE, img.height || MIN_SIDE);
    return declared >= MIN_SIDE && img.getAttribute('loading') !== 'lazy';
  }
  const rect = img.getBoundingClientRect();
  // jsdom (tests) n'a pas de mise en page : on se fie alors aux dimensions déclarées.
  const width = rect.width || img.width;
  const height = rect.height || img.height;
  if (width < MIN_SIDE || height < MIN_SIDE) return false;
  return isVisible(img);
}

/** Clé stable des images (adresse) : une nouvelle image = une nouvelle question. */
export function imagesKey(targets: ImageTarget[]): string {
  return targets.map((t) => t.img.currentSrc || t.img.src).join('|');
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Capture une image affichée ; null si elle ne peut pas être lue (protection d'un autre site). */
export async function captureImage(img: HTMLImageElement, timeoutMs = 800): Promise<QuestionImage | null> {
  if (!img.complete || !img.naturalWidth) {
    await Promise.race([img.decode().catch(() => undefined), wait(timeoutMs)]);
  }
  try {
    return encode(img);
  } catch {
    // Image d'un autre domaine : le canvas est « protégé ». Nouvelle tentative
    // en CORS (fonctionne si le serveur d'images l'autorise).
  }
  const src = img.currentSrc || img.src;
  if (!src || src.startsWith('data:')) return null;
  const clone = new Image();
  clone.crossOrigin = 'anonymous';
  clone.decoding = 'async';
  clone.src = src;
  const loaded = await Promise.race([clone.decode().then(() => true, () => false), wait(timeoutMs).then(() => false)]);
  if (!loaded) return null;
  try {
    return encode(clone);
  } catch {
    return null;
  }
}

function encode(img: HTMLImageElement): QuestionImage {
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (!width || !height) throw new Error('Image vide.');
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  const canvas = img.ownerDocument.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas indisponible.');
  // Fond blanc : les PNG/SVG transparents restent lisibles une fois en JPEG.
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const url = canvas.toDataURL('image/jpeg', 0.82); // SecurityError si image protégée
  const data = url.slice(url.indexOf(',') + 1);
  if (!url.startsWith('data:image/jpeg') || data.length < 100) throw new Error('Encodage impossible.');
  return { mime: 'image/jpeg', data };
}

/** Capture en parallèle (quelques dizaines de ms pour des images déjà affichées). */
export async function captureImages(targets: ImageTarget[]): Promise<QuestionImage[]> {
  const images = await Promise.all(
    targets.map(async (t): Promise<QuestionImage | null> => {
      const image = await captureImage(t.img).catch(() => null);
      return image ? { ...image, label: t.label } : null;
    }),
  );
  return images.filter((i): i is QuestionImage => i !== null);
}
