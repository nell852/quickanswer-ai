import { normalizeForComparison, normalizeText, stripChoicePrefix } from '../utils/text-normalizer';
import { containsOtherQuestion } from './question-extractor';
import type { VisibilityCheck } from './visibility';

/**
 * Lecture du « contexte » d'une question : ce qui est écrit autour d'elle sur
 * la page et dont l'IA a besoin pour répondre juste (consigne, énoncé, texte à
 * lire, extrait de code, tableau, texte alternatif des images, titre du quiz).
 *
 * Confidentialité : uniquement le voisinage de la question (sa carte et ce
 * qui la précède immédiatement), jamais la page entière, et au plus
 * MAX_CONTEXT caractères. Les champs de saisie ne sont jamais lus.
 */
export const MAX_CONTEXT = 1800;
/** Taille maximale (texte) de la « carte » de la question. */
const MAX_CARD_TEXT = 3500;
const MAX_CLIMB = 6;
/** Texte précédant la carte (énoncé placé au-dessus du bloc question). */
const MAX_BEFORE = 1200;
const MAX_ELEMENTS = 1500;

/** Zones jamais lues. */
const SKIP =
  'script,style,noscript,template,svg,canvas,iframe,object,embed,input,textarea,select,option,button,nav,footer,[role="button"],[role="navigation"],[aria-hidden="true"],[hidden],[contenteditable=""],[contenteditable="true"]';

/** Blocs qui provoquent un retour à la ligne. */
const BLOCK = new Set([
  'P', 'DIV', 'SECTION', 'ARTICLE', 'ASIDE', 'MAIN', 'LI', 'UL', 'OL', 'DL', 'DT', 'DD', 'H1', 'H2', 'H3', 'H4',
  'H5', 'H6', 'BLOCKQUOTE', 'FIGURE', 'FIGCAPTION', 'FORM', 'FIELDSET', 'LEGEND', 'LABEL', 'TR', 'HR', 'BR',
]);

/**
 * Lignes de bruit qui changent sans changer la question (minuteur, score,
 * progression) : inutiles à l'IA et nuisibles à la déduplication.
 */
const NOISE =
  /^(?:\d{1,2}:\d{2}(?::\d{2})?|\d+\s*(?:s|sec|secondes?|min)|.{0,30}\b(?:temps|time|timer|chrono|restant|remaining|score|points?|progress(?:ion)?|niveau|level)\b.{0,30}|(?:question\s*)?\d+\s*(?:\/|sur|of|de)\s*\d+|.{0,40}(?:question\s*\d+\s*(?:\/|sur|of|de)\s*\d+).{0,10})$/i;

export interface ContextOptions {
  isVisible: VisibilityCheck;
  ignore?: (el: Element) => boolean;
}

/** Texte lisible d'un élément de code (retours à la ligne conservés). */
function codeText(el: Element): string {
  return (el.textContent ?? '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

/** Tableau → une ligne par rangée, cellules séparées par « | ». */
function tableText(table: HTMLTableElement | Element): string {
  const rows = [...table.querySelectorAll('tr')].slice(0, 30);
  return rows
    .map((tr) =>
      [...tr.querySelectorAll('th,td')]
        .map((c) => normalizeText(c.textContent))
        .filter(Boolean)
        .join(' | '),
    )
    .filter(Boolean)
    .join('\n');
}

/**
 * Parcourt un sous-arbre et produit son texte visible, structuré en lignes.
 * `exclude` : textes déjà envoyés à part (question, propositions).
 */
function readSubtree(root: Element, options: ContextOptions, budget: { elements: number }): string[] {
  const lines: string[] = [];
  let current = '';
  const flush = () => {
    const line = normalizeText(current);
    if (line) lines.push(line);
    current = '';
  };

  const visit = (node: Node) => {
    if (budget.elements <= 0) return;
    if (node.nodeType === Node.TEXT_NODE) {
      current += ` ${node.textContent ?? ''}`;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    budget.elements--;
    if (el.matches(SKIP) || options.ignore?.(el)) return;
    const tag = el.tagName;

    if (tag === 'PRE' || (tag === 'CODE' && el.parentElement?.tagName !== 'PRE' && (el.textContent ?? '').includes('\n'))) {
      if (!options.isVisible(el)) return;
      flush();
      const code = codeText(el);
      if (code) lines.push(code);
      return;
    }
    if (tag === 'TABLE') {
      if (!options.isVisible(el)) return;
      flush();
      const table = tableText(el);
      if (table) lines.push(table);
      return;
    }
    if (tag === 'IMG') {
      const alt = normalizeText(el.getAttribute('alt') ?? el.getAttribute('title') ?? '');
      if (alt && options.isVisible(el)) current += ` [image : ${alt}]`;
      return;
    }
    const isBlock = BLOCK.has(tag);
    if (isBlock) {
      // Visibilité testée au niveau des blocs seulement (coût maîtrisé).
      if (!options.isVisible(el)) return;
      flush();
    }
    for (const child of el.childNodes) visit(child);
    if (isBlock) flush();
  };

  visit(root);
  flush();
  return lines;
}

/** « Carte » de la question : le plus grand ancêtre raisonnable (bloc quiz). */
export function questionCard(questionEl: Element): Element {
  let card: Element = questionEl.parentElement ?? questionEl;
  let node: Element | null = card;
  for (let depth = 0; node && depth < MAX_CLIMB; depth++) {
    if (node.tagName === 'BODY' || node.tagName === 'HTML') break;
    if ((node.textContent?.length ?? 0) > MAX_CARD_TEXT) break;
    if (containsOtherQuestion(node, questionEl)) break;
    card = node;
    node = node.parentElement;
  }
  return card;
}

/** Texte des éléments qui précèdent la carte (énoncé placé juste au-dessus). */
function textBefore(card: Element, options: ContextOptions, budget: { elements: number }): string[] {
  const out: string[] = [];
  let size = 0;
  let sibling = card.previousElementSibling;
  for (let i = 0; sibling && i < 4 && size < MAX_BEFORE; i++) {
    if ((sibling.textContent?.length ?? 0) <= MAX_CARD_TEXT) {
      const lines = readSubtree(sibling, options, budget);
      out.unshift(...lines);
      size += lines.join('\n').length;
    }
    sibling = sibling.previousElementSibling;
  }
  return out;
}

/** Titre du quiz : titre de l'onglet et titre principal, s'ils apportent une information. */
function pageTitle(doc: Document): string {
  const h1 = normalizeText(doc.querySelector('h1')?.textContent ?? '');
  const title = normalizeText(doc.title);
  const parts = [title, h1 && normalizeForComparison(h1) !== normalizeForComparison(title) ? h1 : ''].filter(Boolean);
  return parts.join(' — ').slice(0, 160);
}

export function extractContext(
  questionEl: Element,
  question: string,
  choices: string[],
  options: ContextOptions,
): string {
  const budget = { elements: MAX_ELEMENTS };
  const card = questionCard(questionEl);
  const before = textBefore(card, options, budget);
  const inside = readSubtree(card, options, budget);

  // Retire la question, les propositions et le bruit (déjà envoyés / inutiles).
  const known = new Set([question, ...choices].map(normalizeForComparison).filter(Boolean));
  const qNorm = normalizeForComparison(question);
  const seen = new Set<string>();
  const keep = (line: string) => {
    if (line.includes('\n')) return true; // code / tableau : conservé tel quel
    const n = normalizeForComparison(line);
    if (!n || known.has(n) || known.has(normalizeForComparison(stripChoicePrefix(line))) || seen.has(n)) return false;
    // Ligne contenant la question + préfixe court (« Question 3 : … »).
    if (qNorm && n.includes(qNorm) && n.length - qNorm.length < 25) return false;
    if (NOISE.test(line)) return false;
    seen.add(n);
    return true;
  };
  const body = [...before, ...inside].filter(keep);

  const title = pageTitle(questionEl.ownerDocument);
  const header = title ? `Page : ${title}` : '';
  let text = body.join('\n');
  const room = MAX_CONTEXT - (header ? header.length + 1 : 0);
  // Trop long : on garde la fin (texte le plus proche de la question).
  if (text.length > room) text = `…${text.slice(text.length - room + 1)}`;
  return [header, text].filter(Boolean).join('\n').trim();
}

/** Consignes indiquant un QCM à plusieurs bonnes réponses. */
const MULTIPLE_HINT =
  /(plusieurs|toutes les|les bonnes|\b(?:deux|trois|quatre|[2-9])\b)\s+(?:bonnes\s+)?r[ée]ponses|r[ée]ponses?\s+(?:multiples|possibles)|cochez\s+(?:toutes|les|chaque)|s[ée]lectionnez\s+(?:toutes|les\s+\w+\s+(?:bonnes|correctes)|tout ce qui)|choisissez\s+(?:toutes|les|deux|trois|[2-9])|\bselect\s+(?:all|two|three|[2-9])\b|\bchoose\s+(?:all|two|three|[2-9])\b|\bcheck\s+all\b|all\s+that\s+apply|more than one/i;

export function looksMultiple(question: string, context = ''): boolean {
  return MULTIPLE_HINT.test(question) || MULTIPLE_HINT.test(context.slice(-400));
}
