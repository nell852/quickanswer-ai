import { normalizeForComparison, normalizeText, stripChoicePrefix } from '../utils/text-normalizer';
import type { VisibilityCheck } from './visibility';

/**
 * Extraction du texte d'une question et des propositions de réponse (QCM)
 * situées à proximité de l'élément question.
 */
export const MAX_CHOICES = 10;
export const MAX_CHOICE_LENGTH = 200;
const MAX_CONTAINER_TEXT = 4000;
const MAX_CLIMB = 4;

/** Libellés de navigation qui ne sont jamais des propositions. */
const NAVIGATION_LABEL =
  /^(suivant|suivante|next|précédent|précédente|previous|prev|valider|validez|valide|submit|envoyer|send|confirmer|confirm|commencer|start|démarrer|recommencer|restart|rejouer|replay|play again|passer|skip|continuer|continue|ok|annuler|cancel|fermer|close|menu|accueil|home|retour|back|indice|hint|aide|help|jouer|play|partager|share|terminer|finish|done|quitter|quit|>|<|→|←|×|x)$/i;

/** Éléments en ligne : le "bloc" d'un texte est leur premier ancêtre non en ligne. */
export const INLINE_TAGS = new Set([
  'SPAN', 'B', 'STRONG', 'I', 'EM', 'U', 'MARK', 'SMALL', 'SUB', 'SUP', 'CODE', 'A', 'ABBR', 'CITE',
  'Q', 'S', 'DEL', 'INS', 'KBD', 'VAR', 'TIME', 'DATA', 'FONT', 'BR', 'WBR', 'BDI', 'BDO', 'DFN',
]);

export function blockOf(el: Element): Element {
  let node: Element = el;
  while (INLINE_TAGS.has(node.tagName) && node.parentElement && node.parentElement.tagName !== 'BODY') {
    node = node.parentElement;
  }
  return node;
}

/**
 * Texte « propre » d'un bloc : uniquement les nœuds texte dont le bloc
 * englobant est ce bloc (exclut le texte des sous-blocs, ex. les propositions).
 */
export function ownBlockText(block: Element): string {
  const doc = block.ownerDocument;
  const walker = doc.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  let node = walker.nextNode();
  let count = 0;
  while (node && count < 500) {
    const parent = node.parentElement;
    if (parent && blockOf(parent) === block && !parent.closest('script,style,noscript,template')) {
      parts.push(node.textContent ?? '');
    }
    node = walker.nextNode();
    count++;
  }
  return normalizeText(parts.join(' '));
}

const PEER_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LEGEND', 'DT']);

/**
 * Sélecteur des « jumeaux » de l'élément question (même balise, mêmes classes).
 * Sert à repérer le bord de la carte : au-delà, on entrerait dans une AUTRE
 * question (ancienne question en train de s'effacer, liste de questions…).
 */
function peerSelector(questionEl: Element): string | null {
  const classes = [...questionEl.classList].filter((c) => /^[A-Za-z_][\w-]*$/.test(c)).slice(0, 3);
  if (classes.length === 0 && !PEER_TAGS.has(questionEl.tagName)) return null;
  return questionEl.tagName.toLowerCase() + classes.map((c) => `.${c}`).join('');
}

/** Vrai si le conteneur englobe aussi une autre question que celle-ci. */
export function containsOtherQuestion(container: Element, questionEl: Element): boolean {
  const selector = peerSelector(questionEl);
  if (!selector) return false;
  try {
    for (const other of container.querySelectorAll(selector)) {
      if (other === questionEl || other.contains(questionEl) || questionEl.contains(other)) continue;
      if ((other.textContent ?? '').trim().length >= 8) return true;
    }
  } catch {
    /* sélecteur exotique : pas de borne */
  }
  return false;
}

export interface ExtractOptions {
  isVisible: VisibilityCheck;
  ignore?: (el: Element) => boolean;
  /** Sélecteur CSS personnalisé ciblant chaque proposition. */
  choicesSelector?: string;
}

/** Groupes de sélecteurs essayés par ordre de fiabilité. */
const CHOICE_GROUPS: Array<{ selector: string; leafOnly?: boolean; weak?: boolean }> = [
  { selector: 'input[type="radio"], input[type="checkbox"]' },
  { selector: '[role="radio"], [role="option"], [role="checkbox"], [role="menuitemradio"]' },
  {
    selector:
      '[class*="answer" i], [class*="choice" i], [class*="option" i], [class*="propos" i], [class*="reponse" i], [class*="réponse" i], [data-answer], [data-choice], [data-option]',
    leafOnly: true,
  },
  // Groupes « faibles » : des boutons ou une liste ne sont des propositions
  // que s'ils ressemblent à des réponses (courts, peu nombreux, pas des liens).
  { selector: 'button, [role="button"]', weak: true },
  { selector: 'li', weak: true },
];

const WEAK_MAX_CHOICES = 8;
const WEAK_MAX_LENGTH = 120;

/** Une liste de liens, un menu ou des puces longues ne sont pas des propositions. */
function plausibleWeakChoices(items: ChoiceItem[]): boolean {
  if (items.length > WEAK_MAX_CHOICES) return false;
  if (items.some((i) => i.text.length > WEAK_MAX_LENGTH)) return false;
  const links = items.filter((i) => i.el.matches('a[href]') || !!i.el.querySelector('a[href]')).length;
  return links * 2 < items.length;
}

export interface ChoiceSet {
  choices: string[];
  /** Élément affiché de chaque proposition (même ordre) : sert à faire briller la réponse. */
  elements: Element[];
  /** Propositions à cocher (checkbox) : plusieurs réponses possibles. */
  multiple: boolean;
}

interface ChoiceItem {
  text: string;
  el: Element;
}

export function extractChoices(questionEl: Element, options: ExtractOptions): string[] {
  return extractChoiceSet(questionEl, options).choices;
}

const CHECKBOX = 'input[type="checkbox"], [role="checkbox"], [aria-multiselectable="true"] [role="option"]';
const EMPTY: ChoiceSet = { choices: [], elements: [], multiple: false };

export function extractChoiceSet(questionEl: Element, options: ExtractOptions): ChoiceSet {
  const doc = questionEl.ownerDocument;
  if (options.choicesSelector) {
    try {
      const elements = [...doc.querySelectorAll(options.choicesSelector)].filter((el) => options.isVisible(el));
      const items = cleanChoices(labelImageChoices(elements.map((el) => ({ text: readableText(el), el }))), '');
      return {
        choices: items.map((i) => i.text),
        elements: items.map((i) => i.el),
        multiple: elements.some((el) => el.matches(CHECKBOX) || !!el.querySelector(CHECKBOX)),
      };
    } catch {
      // Sélecteur invalide : on retombe sur la détection automatique.
    }
  }

  const questionText = normalizeForComparison(questionEl.textContent ?? '');
  let container: Element | null = questionEl.parentElement;
  for (let depth = 0; container && depth < MAX_CLIMB; depth++) {
    if (container.tagName === 'BODY' || container.tagName === 'HTML') break;
    if ((container.textContent?.length ?? 0) > MAX_CONTAINER_TEXT) break;
    // Jamais les propositions d'une autre question (carte voisine).
    if (containsOtherQuestion(container, questionEl)) break;

    for (const group of CHOICE_GROUPS) {
      const items = cleanChoices(labelImageChoices(collectGroup(container, questionEl, group, options)), questionText);
      if (items.length >= 2 && (!group.weak || plausibleWeakChoices(items))) {
        const checkboxes = [...container.querySelectorAll(CHECKBOX)].filter((el) => !questionEl.contains(el));
        return { choices: items.map((i) => i.text), elements: items.map((i) => i.el), multiple: checkboxes.length >= 2 };
      }
    }
    container = container.parentElement;
  }
  return EMPTY;
}

/** Champs où l'on tape une réponse (question ouverte). */
const ANSWER_FIELD =
  'input:not([type]), input[type="text"], input[type="number"], textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"]';
/** Champs qui ne servent jamais à répondre à une question (recherche, connexion, newsletter…). */
const NOT_AN_ANSWER =
  /search|recherch|cherch|query|login|log-in|username|user|identifiant|e-?mail|courriel|newsletter|password|mot de passe|coupon|promo|captcha|comment|commentaire|message|chat/i;

/**
 * Vrai si un champ de réponse est placé avec la question (même carte) :
 * une question ouverte n'est traitée que si la page attend une réponse.
 */
export function hasAnswerField(questionEl: Element, options: ExtractOptions): boolean {
  let container: Element | null = questionEl.parentElement;
  for (let depth = 0; container && depth < MAX_CLIMB; depth++) {
    if (container.tagName === 'BODY' || container.tagName === 'HTML') break;
    if ((container.textContent?.length ?? 0) > MAX_CONTAINER_TEXT) break;
    if (containsOtherQuestion(container, questionEl)) break;
    for (const field of container.querySelectorAll(ANSWER_FIELD)) {
      if (options.ignore?.(field) || field.closest('nav, header, footer, [role="search"], form[role="search"]')) continue;
      const hint = ['name', 'id', 'placeholder', 'aria-label', 'autocomplete', 'type', 'class']
        .map((a) => field.getAttribute(a) ?? '')
        .join(' ');
      if (NOT_AN_ANSWER.test(hint)) continue;
      if (options.isVisible(field)) return true;
    }
    container = container.parentElement;
  }
  return false;
}

/**
 * Texte d'une proposition : son texte, sinon son libellé accessible ou le
 * texte alternatif de son image (propositions illustrées).
 */
export function readableText(el: Element): string {
  const text = normalizeText(el.textContent);
  if (text) return text;
  const aria = el.getAttribute('aria-label') ?? el.getAttribute('title');
  if (aria?.trim()) return aria;
  const img = el.matches('img') ? el : el.querySelector('img[alt]');
  return img?.getAttribute('alt') ?? '';
}

/** Image affichée par une proposition (proposition illustrée), s'il y en a une. */
export function choiceImage(el: Element): HTMLImageElement | null {
  const img = el.matches('img') ? el : el.querySelector('img');
  return img instanceof HTMLImageElement ? img : null;
}

/** Propositions faites uniquement d'une image sans texte : nommées « Image 1 », « Image 2 »… */
function labelImageChoices(items: ChoiceItem[]): ChoiceItem[] {
  let n = 0;
  return items.map((item) => {
    if (item.text.trim() || !choiceImage(item.el)) return item;
    n++;
    return { ...item, text: `Image ${n}` };
  });
}

function collectGroup(
  container: Element,
  questionEl: Element,
  group: { selector: string; leafOnly?: boolean },
  options: ExtractOptions,
): ChoiceItem[] {
  let elements = [...container.querySelectorAll(group.selector)].filter(
    (el) =>
      el !== questionEl &&
      !el.contains(questionEl) &&
      !questionEl.contains(el) &&
      !options.ignore?.(el),
  );
  if (group.leafOnly) {
    // Garde les éléments les plus profonds (".answers" contient des ".answer").
    elements = elements.filter((el) => !elements.some((other) => other !== el && el.contains(other)));
  }
  const items: ChoiceItem[] = [];
  for (const el of elements) {
    if (el instanceof HTMLInputElement) {
      const label = labelFor(el);
      if (label && options.isVisible(label)) items.push({ text: readableText(label), el: label });
      continue;
    }
    if (!options.isVisible(el)) continue;
    items.push({ text: readableText(el), el });
  }
  return items;
}

function labelFor(input: HTMLInputElement): Element | null {
  const wrapping = input.closest('label');
  if (wrapping) return wrapping;
  if (input.id) {
    const escaped = input.id.replace(/["\\]/g, '\\$&');
    const root = input.getRootNode() as Document | ShadowRoot;
    const byFor = root.querySelector?.(`label[for="${escaped}"]`);
    if (byFor) return byFor;
  }
  const labelledBy = input.getAttribute('aria-labelledby');
  if (labelledBy) return input.ownerDocument.getElementById(labelledBy.split(/\s+/)[0] ?? '');
  // Texte immédiatement voisin : <input> Paris
  return input.nextElementSibling ?? input.parentElement;
}

function cleanChoices(items: ChoiceItem[], questionNormalized: string): ChoiceItem[] {
  const seen = new Set<string>();
  const out: ChoiceItem[] = [];
  for (const item of items) {
    const text = stripChoicePrefix(item.text);
    if (!text || text.length > MAX_CHOICE_LENGTH) continue;
    if (NAVIGATION_LABEL.test(text)) continue;
    const key = normalizeForComparison(text);
    if (!key || key === questionNormalized || seen.has(key)) continue;
    seen.add(key);
    out.push({ text, el: item.el });
    if (out.length >= MAX_CHOICES) break;
  }
  return out;
}
