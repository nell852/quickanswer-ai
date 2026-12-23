import { z } from 'zod';
import { LIMITS } from '../config/environment';
import { sanitizeMultiline, sanitizeText } from '../utils/text';

const cleanString = (min: number, max: number) =>
  z
    .string()
    .transform(sanitizeText)
    .pipe(z.string().min(min).max(max));

export const RequestIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'requestId doit contenir 1 à 64 caractères alphanumériques, "_" ou "-".');

export const LanguageSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(auto|[a-z]{2}(-[a-z]{2})?)$/, 'language doit être "auto" ou un code ISO 639-1.')
  .default('auto');

/** Validation stricte du corps de POST /api/v1/answer. */
export const AnswerRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    question: cleanString(3, LIMITS.maxQuestionLength),
    choices: z
      .array(cleanString(1, LIMITS.maxChoiceLength))
      .max(LIMITS.maxChoices)
      .default([]),
    language: LanguageSchema,
    context: z
      .string()
      .transform(sanitizeMultiline)
      .pipe(z.string().max(LIMITS.maxContextLength))
      .optional()
      .transform((v) => v || undefined),
    multiple: z.boolean().default(false),
    images: z
      .array(
        z
          .object({
            mime: z.enum(['image/jpeg', 'image/png', 'image/webp']),
            data: z
              .string()
              .min(16)
              .max(LIMITS.maxImageBase64)
              .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Image base64 invalide.'),
            label: cleanString(1, 60).optional(),
          })
          .strict(),
      )
      .max(LIMITS.maxImages)
      .optional(),
  })
  .strict();

export type ValidatedAnswerRequest = z.infer<typeof AnswerRequestSchema>;

export const FeedbackRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    questionHash: z.string().regex(/^[A-Za-z0-9]{6,128}$/),
    answer: cleanString(1, 500),
    provider: z.enum(['groq', 'gemini', 'openrouter', 'xai', 'anthropic']).optional(),
    reason: z.enum(['incorrect', 'incomplete', 'other']),
    comment: cleanString(0, 500).optional(),
  })
  .strict();

export type ValidatedFeedbackRequest = z.infer<typeof FeedbackRequestSchema>;

/**
 * Schéma de la sortie JSON du modèle IA. Toute réponse ne respectant pas ce
 * schéma est rejetée : on n'affiche jamais une réponse non validée.
 */
export const ModelOutputSchema = z.object({
  // Peut être vide : complétée depuis les propositions, ou « inconnue » (voir parseModelOutput).
  answer: z.string().transform(sanitizeText).pipe(z.string().max(500)),
  confidence: z.coerce.number().min(0).max(1),
  status: z.enum(['success', 'uncertain', 'ambiguous', 'unknown']),
  language: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z]{2}(-[a-z]{2})?$/)
    .optional()
    .catch('und'),
  choiceIndex: z.number().int().min(0).nullable().optional().catch(null),
  /** Tous les index corrects (QCM à réponses multiples). */
  choiceIndices: z.array(z.coerce.number().int().min(0)).max(10).optional().catch(undefined),
});

export type ModelOutput = z.infer<typeof ModelOutputSchema>;

/** Corps de POST /api/v1/screen : une capture de l'écran projeté. */
export const ScreenRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    image: z
      .object({
        mime: z.enum(['image/jpeg', 'image/png', 'image/webp']),
        data: z
          .string()
          .min(16)
          .max(LIMITS.maxScreenBase64)
          .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Image base64 invalide.'),
      })
      .strict(),
    language: LanguageSchema,
  })
  .strict();

export type ValidatedScreenRequest = z.infer<typeof ScreenRequestSchema>;

const screenText = (max: number) =>
  z
    .string()
    .catch('')
    .transform(sanitizeText)
    .transform((v) => v.slice(0, max));

/** Sortie JSON du modèle en mode capture d'écran (lecture + réponse). */
export const ScreenModelOutputSchema = z.object({
  lisible: z.boolean(),
  raison: z.enum(['ok', 'aucune_question', 'illisible']).catch('illisible'),
  question: screenText(LIMITS.maxQuestionLength),
  choices: z.array(screenText(LIMITS.maxChoiceLength)).max(LIMITS.maxChoices).catch([])
    .transform((list) => list.filter((c) => c.length > 0)),
  multiple: z.boolean().catch(false),
  answer: screenText(500),
  choiceIndices: z.array(z.coerce.number().int().min(0)).max(10).catch([]),
  explication: screenText(300),
  confidence: z.coerce.number().min(0).max(1).catch(0),
  status: z.enum(['success', 'uncertain', 'ambiguous', 'unknown']).catch('unknown'),
  language: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z]{2}(-[a-z]{2})?$/)
    .optional()
    .catch(undefined),
});

/** Ce que le modèle a lu à l'écran. */
export interface ScreenRead {
  reason: 'ok' | 'aucune_question' | 'illisible';
  question: string;
  choices: string[];
  multiple: boolean;
  explanation: string;
}
