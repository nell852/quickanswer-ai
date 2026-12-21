import { createHash } from 'node:crypto';

/** Supprime caractères de contrôle et invisibles, normalise Unicode et espaces. */
export function sanitizeText(input: string): string {
  return input
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Comme sanitizeText mais conserve les retours à la ligne (code, tableaux,
 * extraits) : espaces réduits par ligne, au plus une ligne vide consécutive.
 */
export function sanitizeMultiline(input: string): string {
  return input
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .split('\n')
    .map((line) => {
      // Indentation conservée (code), espaces internes réduits.
      const indent = /^ */.exec(line)?.[0] ?? '';
      return indent + line.slice(indent.length).replace(/\s+/g, ' ').trimEnd();
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Forme canonique utilisée pour le cache (insensible à la casse / ponctuation finale). */
export function canonicalize(input: string): string {
  return sanitizeText(input)
    .toLowerCase()
    .replace(/[\s?？!.:;…]+$/u, '')
    .trim();
}

export function questionCacheKey(
  question: string,
  choices: string[],
  language: string,
  context = '',
  multiple = false,
  images: Array<{ data: string }> = [],
): string {
  // Le contexte fait partie de la clé : « Qu'affiche ce code ? » dépend du code affiché.
  const payload = [
    canonicalize(question),
    ...choices.map(canonicalize),
    language.toLowerCase(),
    multiple ? 'multi' : 'single',
    canonicalize(context),
    ...images.map((img) => createHash('sha256').update(img.data).digest('hex')),
  ].join('\u241F');
  return createHash('sha256').update(payload).digest('hex');
}
