import { normalizeText, stripQuestionPrefix } from './text-normalizer';

/**
 * Heuristique de reconnaissance d'une question à partir de son texte et de
 * son contexte DOM. Chaque indice ajoute ou retire des points ; un texte est
 * accepté à partir de ACCEPT_THRESHOLD.
 */
export const ACCEPT_THRESHOLD = 3;
export const MIN_QUESTION_LENGTH = 8;
export const MAX_QUESTION_LENGTH = 500;

export interface QuestionContext {
  /** Des propositions de réponse (≥ 2) ont été trouvées à proximité. */
  hasChoices?: boolean;
  /** L'élément ou un ancêtre proche porte un indice "question" (classe, id, data-*). */
  questionHint?: boolean;
  /** L'élément est un titre / label / légende. */
  isHeading?: boolean;
}

export interface QuestionScore {
  score: number;
  accepted: boolean;
  reasons: string[];
}

const INTERROGATIVE_START = new RegExp(
  "^(?:qu['’]|¿|(?:" +
    [
      // Français
      "qui|que|quoi|quel(?:le)?s?|où|quand|comment|pourquoi|combien|lequel|laquelle|lesquel(?:le)?s|est-ce|en quelle|de quel(?:le)?s?|à quel(?:le)?s?|dans quel(?:le)?s?|par quel(?:le)?s?|sur quel(?:le)?s?|avec quel(?:le)?s?|selon (?:vous|toi)",
      // Anglais
      'who|whom|whose|what|which|where|when|why|how|is|are|was|were|do|does|did|can|could|will|would|should|has|have|had|in which|in what|on which|name the|true or false',
      // Espagnol
      'qué|quién(?:es)?|cuál(?:es)?|dónde|cuándo|cómo|cuánt[oa]s?|por qué|en qué',
      // Allemand
      'wer|wen|wem|wessen|was|welche[rsnm]?|wo|wann|wie|warum|wieso|weshalb|in welche[rmn]?',
      // Italien
      'chi|che|cosa|qual[ei]?|dove|quando|come|perché|quant[oiae]',
      // Portugais
      'quem|qual|quais|onde|quando|como|porque|por que|quant[oa]s?',
    ].join('|') +
    ")(?=[\\s'’,]|$))",
  'iu',
);

/** Formes interrogatives au milieu de la phrase (inversion, "est-ce que"…). */
const INTERROGATIVE_INNER =
  /\b(est-ce que|est-ce qu['’]|-t-(?:il|elle|on)\b|\w+-(?:il|elle|ils|elles|on|tu|vous|nous)\b|which of the following|lequel|laquelle|parmi les(?:quels| suivants| propositions)|among the following)/iu;

/** Consignes impératives typiques des quiz. */
const IMPERATIVE_CUE =
  /^(?:trouve[zr]?|cite[zr]?|nomme[zr]?|indique[zr]?|donne[zr]?|complète[zr]?|complete[zr]?|choisi(?:s|ssez)|sélectionne[zr]?|devine[zr]?|identifie[zr]?|associe[zr]?|calcule[zr]?|traduis(?:ez)?|name|select|choose|pick|identify|complete|fill in|find|guess|calculate|translate|match)\b/iu;

/** Texte à trous. */
const FILL_IN_BLANK = /_{3,}|\.{3}\s*$|…\s*$|\[\s*\]|\(\s*\.{0,3}\s*\)/u;

/** Bruit fréquent : bandeaux légaux, connexion, liens… */
const NOISE =
  /cookies?|newsletter|javascript|©|copyright|privacy|confidentialit|mot de passe|password|se connecter|connexion|log ?in|sign (?:in|up)|s['’]inscrire|subscribe|abonne|https?:\/\/|www\.|[\w.-]+@[\w-]+\.\w{2,}/iu;

/** Phrases d'aide / support qui se terminent par "?" mais ne sont pas des questions de quiz. */
const SUPPORT_PROMPT =
  /^(?:des questions|une question|vous avez (?:une|des) questions?|besoin d['’]aide|need help|any questions|questions|faq|mot de passe oublié|forgot (?:your )?password|pas encore (?:de )?compte|don['’]t have an account|vous aimez|enjoying|prêt|ready)\b/iu;

export function scoreQuestion(rawText: string, ctx: QuestionContext = {}): QuestionScore {
  const reasons: string[] = [];
  const text = stripQuestionPrefix(normalizeText(rawText));

  if (text.length < MIN_QUESTION_LENGTH || text.length > MAX_QUESTION_LENGTH) {
    return { score: 0, accepted: false, reasons: ['longueur'] };
  }
  const words = text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  if (words.length < 2) return { score: 0, accepted: false, reasons: ['mots'] };
  if (!/\p{L}/u.test(text)) return { score: 0, accepted: false, reasons: ['lettres'] };
  if (SUPPORT_PROMPT.test(text)) return { score: 0, accepted: false, reasons: ['support'] };

  let score = 0;
  const add = (n: number, why: string) => {
    score += n;
    reasons.push(`${n > 0 ? '+' : ''}${n} ${why}`);
  };

  if (/[?？]\s*["»”)]?\s*$/u.test(text)) add(3, 'point d’interrogation final');
  else if (/[?？]/u.test(text)) add(1, 'point d’interrogation');

  if (INTERROGATIVE_START.test(text)) add(2, 'mot interrogatif initial');
  else if (INTERROGATIVE_INNER.test(text)) add(1, 'forme interrogative');

  if (IMPERATIVE_CUE.test(text)) add(2, 'consigne impérative');
  if (FILL_IN_BLANK.test(text)) add(2, 'texte à trous');
  if (ctx.questionHint) add(2, 'contexte « question »');
  if (ctx.hasChoices) add(2, 'propositions détectées');
  if (ctx.isHeading) add(1, 'titre / label');
  if (/:\s*$/.test(text) && ctx.hasChoices) add(1, 'introduit une liste');

  if (NOISE.test(text)) add(-4, 'bruit (légal, connexion, lien)');
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean).length;
  if (sentences > 3) add(-2, 'paragraphe');
  if (words.length > 60) add(-2, 'trop long');

  return { score, accepted: score >= ACCEPT_THRESHOLD, reasons };
}

/** Raccourci : le texte est-il une question plausible dans ce contexte ? */
export function isLikelyQuestion(text: string, ctx: QuestionContext = {}): boolean {
  return scoreQuestion(text, ctx).accepted;
}

/** Validation minimale d'un texte imposé par un sélecteur CSS personnalisé. */
export function isAcceptableSelectedText(text: string): boolean {
  const t = normalizeText(text);
  return t.length >= 3 && t.length <= MAX_QUESTION_LENGTH * 2 && /\p{L}/u.test(t);
}

/** Vérifie la syntaxe d'un sélecteur CSS (null si vide, false si invalide). */
export function validateSelector(selector: string | undefined, doc: Document = document): boolean | null {
  if (!selector || !selector.trim()) return null;
  try {
    doc.createDocumentFragment().querySelector(selector);
    return true;
  } catch {
    return false;
  }
}
