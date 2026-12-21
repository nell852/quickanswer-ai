import { isAcceptableSelectedText, scoreQuestion } from '../utils/question-validator';
import { normalizeText, stripQuestionPrefix } from '../utils/text-normalizer';
import { blockOf, extractChoiceSet, hasAnswerField, ownBlockText } from './question-extractor';
import { type VisibilityCheck, isElementVisible } from './visibility';

export interface QuestionCandidate {
  element: Element;
  question: string;
  choices: string[];
  /** Élément affiché de chaque proposition (même ordre que `choices`). */
  choiceElements: Element[];
  /** Cases à cocher : plusieurs réponses possibles. */
  multiple: boolean;
  score: number;
}

export interface DetectorOptions {
  /** Sélecteur CSS personnalisé du texte de la question (prioritaire). */
  questionSelector?: string;
  /** Sélecteur CSS personnalisé des propositions. */
  choicesSelector?: string;
  isVisible?: VisibilityCheck;
  /** Éléments à ignorer (panneau QuickAnswer…). */
  ignore?: (el: Element) => boolean;
  /** Nombre max de nœuds texte inspectés par analyse. */
  maxTextNodes?: number;
}

/** Zones jamais analysées (code, formulaires, navigation…). */
const SKIP_SELECTOR = [
  'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'embed',
  'input', 'textarea', 'select', 'option', 'button', 'nav', 'footer', 'pre', 'code',
  '[contenteditable=""]', '[contenteditable="true"]', '[aria-hidden="true"]', '[hidden]',
  '[role="button"]', '[role="radio"]', '[role="option"]', '[role="checkbox"]', '[role="menuitem"]',
  '[role="navigation"]', '[role="tab"]', '[role="tooltip"]', '[role="alert"]', 'label',
].join(',');

const QUESTION_HINT = /question|quiz|prompt|enonce|énoncé|trivia|query|statement|intitul/i;
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LEGEND', 'CAPTION', 'DT', 'FIGCAPTION']);

/**
 * Détecteur de questions : analyse uniquement les sous-arbres fournis
 * (racines de mutations) et renvoie le meilleur candidat.
 */
export class QuestionDetector {
  private options: Required<Pick<DetectorOptions, 'isVisible' | 'maxTextNodes'>> & DetectorOptions;

  constructor(options: DetectorOptions = {}) {
    this.options = { isVisible: isElementVisible, maxTextNodes: 3000, ...options };
  }

  configure(options: Partial<DetectorOptions>): void {
    this.options = { ...this.options, ...options };
  }

  /** Analyse ciblée des racines modifiées. */
  findBest(roots: Element[]): QuestionCandidate | null {
    if (this.options.questionSelector) return this.fromSelector(roots[0]?.ownerDocument ?? document);

    const blocks = this.collectBlocks(roots);
    let best: QuestionCandidate | null = null;
    for (const block of blocks) {
      const candidate = this.evaluate(block);
      // À score égal, le candidat le plus loin dans le document (le plus récent) l'emporte.
      if (candidate && (!best || candidate.score >= best.score)) best = candidate;
    }
    return best;
  }

  /** Analyse complète du document (au démarrage uniquement). */
  scanDocument(doc: Document = document): QuestionCandidate | null {
    if (!doc.body) return null;
    return this.findBest([doc.body]);
  }

  /** Ré-évalue un élément question connu (ex. propositions mises à jour). */
  reevaluate(element: Element): QuestionCandidate | null {
    if (this.options.questionSelector) return this.fromSelector(element.ownerDocument);
    if (!element.isConnected) return null;
    return this.evaluate(element);
  }

  private fromSelector(doc: Document): QuestionCandidate | null {
    let elements: Element[];
    try {
      elements = [...doc.querySelectorAll(this.options.questionSelector!)];
    } catch {
      return null;
    }
    const visible = elements.filter((el) => !this.options.ignore?.(el) && this.options.isVisible(el));
    const element = visible[visible.length - 1];
    if (!element) return null;
    const question = stripQuestionPrefix(normalizeText(element.textContent));
    if (!isAcceptableSelectedText(question)) return null;
    const set = extractChoiceSet(element, {
      isVisible: this.options.isVisible,
      ignore: this.options.ignore,
      choicesSelector: this.options.choicesSelector,
    });
    return {
      element,
      question,
      choices: set.choices,
      choiceElements: set.elements,
      multiple: set.multiple,
      score: Number.POSITIVE_INFINITY,
    };
  }

  /** Regroupe les nœuds texte des racines en blocs (paragraphes, titres…). */
  private collectBlocks(roots: Element[]): Element[] {
    const blocks = new Set<Element>();
    let inspected = 0;
    for (const root of roots) {
      if (!root.isConnected || this.options.ignore?.(root)) continue;
      if (root.closest(SKIP_SELECTOR) && !root.matches('body')) {
        // La racine est elle-même dans une zone ignorée (bouton, input…).
        continue;
      }
      const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && inspected < this.options.maxTextNodes) {
        inspected++;
        const text = node.textContent ?? '';
        const parent = node.parentElement;
        if (parent && text.trim().length >= 2) {
          const block = blockOf(parent);
          if (!blocks.has(block) && !block.closest(SKIP_SELECTOR) && !this.options.ignore?.(block)) {
            blocks.add(block);
          }
        }
        node = walker.nextNode();
      }
    }
    return [...blocks];
  }

  private evaluate(block: Element): QuestionCandidate | null {
    const text = stripQuestionPrefix(ownBlockText(block));
    if (text.length < 8 || text.length > 500) return null;

    const isHeading = HEADING_TAGS.has(block.tagName);
    const questionHint = hasQuestionHint(block);
    // Pré-filtre peu coûteux avant de chercher les propositions et la visibilité.
    const base = scoreQuestion(text, { isHeading, questionHint });
    if (base.score < 1) return null;
    if (!this.options.isVisible(block)) return null;

    const set = extractChoiceSet(block, { isVisible: this.options.isVisible, ignore: this.options.ignore });
    // Seules les questions qui ATTENDENT une réponse sont traitées : des
    // propositions à choisir, ou un champ pour écrire la réponse. Un titre,
    // une FAQ ou une phrase d'article terminée par « ? » est ignoré.
    if (set.choices.length < 2 && !hasAnswerField(block, { isVisible: this.options.isVisible, ignore: this.options.ignore })) {
      return null;
    }
    const result = scoreQuestion(text, { isHeading, questionHint, hasChoices: set.choices.length >= 2 });
    if (!result.accepted) return null;
    return {
      element: block,
      question: text,
      choices: set.choices,
      choiceElements: set.elements,
      multiple: set.multiple,
      score: result.score,
    };
  }
}

function hasQuestionHint(el: Element): boolean {
  let node: Element | null = el;
  for (let depth = 0; node && depth < 4; depth++) {
    const attrs = [
      node.id,
      typeof node.className === 'string' ? node.className : node.getAttribute('class') ?? '',
      node.getAttribute('data-testid') ?? '',
      node.getAttribute('data-qa') ?? '',
      node.getAttribute('aria-label') ?? '',
    ].join(' ');
    if (QUESTION_HINT.test(attrs)) return true;
    if (node.tagName === 'BODY') break;
    node = node.parentElement;
  }
  return false;
}
