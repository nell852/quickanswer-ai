/** Normalisation de texte et empreintes, sans dépendance au DOM. */

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Unicode NFKC, suppression des caractères invisibles, espaces compactés. */
export function normalizeText(input: string | null | undefined): string {
  if (!input) return '';
  return input
    .normalize('NFKC')
    .replace(ZERO_WIDTH, '')
    .replace(CONTROL, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Forme canonique pour comparer deux textes (casse, ponctuation finale). */
export function normalizeForComparison(input: string): string {
  return normalizeText(input)
    .toLowerCase()
    .replace(/[\s?？!.:;…¿¡"'«»“”]+$/u, '')
    .replace(/^[\s¿¡"'«»“”]+/u, '')
    .trim();
}

/** Supprime un préfixe de proposition : "A) ", "b. ", "1 - ", "(C) "… */
export function stripChoicePrefix(input: string): string {
  return normalizeText(input).replace(/^\(?([A-Ha-h]|[1-9])\s*[).:\-–]\s+/, '').trim();
}

/** Supprime un préfixe de numérotation de question : "Question 3 :", "Q12.", "4) "… */
export function stripQuestionPrefix(input: string): string {
  return normalizeText(input)
    .replace(/^(?:question|q)\s*(?:n[°o]\s*)?\d+\s*(?:\/\s*\d+)?\s*[:.)\-–]?\s+/i, '')
    .replace(/^\d{1,3}\s*[.)\-–:]\s+/, '')
    .trim();
}

/**
 * Hachage cyrb53 (53 bits, rapide, bonne dispersion) — suffisant pour
 * dédoublonner les questions d'une session. Retourne 14 caractères hexadécimaux.
 */
export function hashString(input: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const value = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return value.toString(16).padStart(14, '0');
}

/** Empreinte d'une question et de ses propositions. */
export function questionFingerprint(question: string, choices: string[], context = ''): string {
  // Le contexte compte : « Qu'affiche ce code ? » change avec le code affiché.
  const parts = [normalizeForComparison(question), ...choices.map(normalizeForComparison)];
  if (context) parts.push(`ctx:${normalizeForComparison(context)}`);
  return hashString(parts.join('\u241F'));
}

/* ------------------------------ Langue ------------------------------------ */

export type DetectedLanguage = 'fr' | 'en' | 'es' | 'de' | 'it' | 'pt';

const STOPWORDS: Record<DetectedLanguage, string[]> = {
  fr: ['le', 'la', 'les', 'des', 'du', 'de', 'un', 'une', 'est', 'quel', 'quelle', 'quels', 'quelles', 'qui', 'que', 'quoi', 'où', 'combien', 'comment', 'pourquoi', 'dans', 'et', 'au', 'aux', 'ce', 'cette', 'sont', 'quand', 'lequel', 'laquelle', 'pays', 'capitale', 'année', 'parmi', 'suivants', 'été', 'par', 'pour', 'sur', 'avec', 'ces', 'complétez', 'choisissez', 'indiquez', 'cochez', 'vrai', 'faux'],
  en: ['the', 'is', 'are', 'was', 'were', 'what', 'which', 'who', 'where', 'when', 'how', 'why', 'of', 'in', 'and', 'a', 'an', 'to', 'does', 'did', 'country', 'capital', 'year', 'following', 'name'],
  es: ['el', 'los', 'las', 'es', 'cuál', 'cuáles', 'qué', 'quién', 'dónde', 'cuándo', 'cómo', 'por', 'del', 'en', 'y', 'una', 'país', 'año', 'siguientes', 'cuántos'],
  de: ['der', 'die', 'das', 'ist', 'welche', 'welcher', 'welches', 'wer', 'wo', 'wann', 'wie', 'warum', 'und', 'ein', 'eine', 'im', 'von', 'land', 'hauptstadt', 'jahr'],
  it: ['il', 'lo', 'gli', 'è', 'qual', 'quale', 'quali', 'chi', 'dove', 'quando', 'come', 'perché', 'di', 'del', 'della', 'dello', 'nel', 'nella', 'e', 'paese', 'anno', 'seguenti', 'capitale'],
  pt: ['o', 'os', 'as', 'é', 'qual', 'quais', 'quem', 'onde', 'quando', 'como', 'porque', 'do', 'da', 'e', 'um', 'uma', 'país', 'ano', 'seguintes', 'quantos'],
};

const CHAR_HINTS: Array<[RegExp, DetectedLanguage, number]> = [
  [/[ñ¿¡]/i, 'es', 3],
  [/[äöüß]/i, 'de', 3],
  [/[ãõ]/i, 'pt', 3],
  [/[çœêë]|\b(qu'|l'|d'|n'est)/i, 'fr', 2],
  // "è" isolé (verbe être) est typiquement italien ; ì / ò aussi.
  [/(^|\s)è(\s|$)|[ìò]/i, 'it', 2],
];

/** Détection heuristique de la langue. Retourne null si trop incertain. */
export function detectLanguage(text: string): DetectedLanguage | null {
  const lower = normalizeText(text).toLowerCase();
  const words = lower.split(/[^\p{L}']+/u).filter(Boolean);
  if (words.length === 0) return null;

  const scores = Object.fromEntries(
    (Object.keys(STOPWORDS) as DetectedLanguage[]).map((lang) => [lang, 0]),
  ) as Record<DetectedLanguage, number>;

  for (const lang of Object.keys(STOPWORDS) as DetectedLanguage[]) {
    const set = new Set(STOPWORDS[lang]);
    for (const w of words) if (set.has(w)) scores[lang] += 1;
  }
  for (const [re, lang, weight] of CHAR_HINTS) if (re.test(lower)) scores[lang] += weight;

  const ranked = (Object.entries(scores) as Array<[DetectedLanguage, number]>).sort((a, b) => b[1] - a[1]);
  const [best, second] = ranked;
  if (!best || best[1] < 2) return null;
  if (second && best[1] - second[1] < 1) return null;
  return best[0];
}
