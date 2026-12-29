import { z } from 'zod';
import type { ProviderName } from '@quickanswer/shared';

export const APP_VERSION = '1.0.0';
export const DEFAULT_EXTENSION_ORIGIN = 'chrome-extension://ejodhobdanckpjdgjplpdbgbacojjioj';

const booleanFromString = z
  .enum(['true', 'false', '1', '0', 'yes', 'no'])
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

const csv = z.string().transform((v) =>
  v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

/** Les chaînes vides du .env sont traitées comme "non définies". */
const optionalSecret = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('127.0.0.1'),

  AI_PROVIDERS: csv
    .pipe(z.array(z.enum(['groq', 'gemini', 'openrouter', 'xai', 'anthropic'])).min(1))
    .default(['xai', 'gemini', 'groq', 'openrouter']),

  GROQ_API_KEY: optionalSecret,
  GROQ_MODEL: z.string().min(1).default('openai/gpt-oss-120b,openai/gpt-oss-20b,qwen/qwen3.8-27b'),

  ANTHROPIC_API_KEY: optionalSecret,
  /** Modèle Claude (Anthropic). */
  ANTHROPIC_MODEL: z.string().min(1).default('claude-opus-5-6'),

  XAI_API_KEY: optionalSecret,
  /** Modèle Grok chez xAI (une variante « non-reasoning » répond le plus vite). */
  XAI_MODEL: z.string().min(1).default('grok-4.20-non-reasoning'),

  OPENROUTER_API_KEY: optionalSecret,
  /** Modèles OpenRouter (rotation sur quota), ex. « z-ai/glm-5.3:free ». */
  OPENROUTER_MODEL: z.string().min(1).default('openrouter/free,nvidia/nemotron-3.5-super-vl:free'),
  /** Raisonnement OpenRouter : off (le plus rapide, conseillé pour Grok), minimal, low, medium, high. */
  OPENROUTER_REASONING: z.enum(['off', 'minimal', 'low', 'medium', 'high']).default('low'),

  GEMINI_API_KEY: optionalSecret,
  GEMINI_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
  GEMINI_THINKING_BUDGET: z.coerce.number().int().min(-1).max(24576).default(0),

  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
  AI_ATTEMPT_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).default(6000),
  AI_QUOTA_COOLDOWN_MS: z.coerce.number().int().min(0).max(3_600_000).default(60000),
  AI_HEDGE_MS: z.coerce.number().int().min(0).max(60000).default(1000),
  /** Requêtes max par minute envoyées à chaque fournisseur (0 = illimité) : évite les 429. */
  AI_RPM_GEMINI: z.coerce.number().int().min(0).max(10000).default(12),
  AI_RPM_GROQ: z.coerce.number().int().min(0).max(10000).default(12),
  AI_RPM_OPENROUTER: z.coerce.number().int().min(0).max(10000).default(15),
  AI_RPM_XAI: z.coerce.number().int().min(0).max(10000).default(60),
  AI_RPM_ANTHROPIC: z.coerce.number().int().min(0).max(10000).default(50),
  /**
   * Ordre strict : le premier fournisseur d'AI_PROVIDERS répond toujours en
   * premier (pas de réordonnancement selon la vitesse). Les suivants ne servent
   * qu'en secours s'il échoue.
   */
  AI_STRICT_ORDER: booleanFromString.default(false),
  /** Double avis : deux IA répondent en parallèle, un arbitre tranche si elles divergent. */
  AI_CONSENSUS: booleanFromString.default(true),
  /**
   * Recherche web de secours (Gemini + Google Search) : en mode « écran
   * projeté », si la réponse de mémoire est incertaine, on relance une
   * recherche web pour trancher. Nécessite GEMINI_API_KEY.
   */
  AI_WEB_SEARCH: booleanFromString.default(true),
  /** Délai (depuis le début de la question) pendant lequel on attend le second avis. */
  AI_CONSENSUS_WAIT_MS: z.coerce.number().int().min(0).max(60000).default(2500),

  ALLOWED_ORIGINS: csv.default([DEFAULT_EXTENSION_ORIGIN]),
  ALLOW_NO_ORIGIN: booleanFromString.default(true),

  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60000),
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(60),

  CACHE_TTL_MS: z.coerce.number().int().min(0).default(86_400_000),
  CACHE_MAX_ENTRIES: z.coerce.number().int().min(0).default(1000),

  SERVE_DEMO: booleanFromString.default(true),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export interface AppConfig {
  env: 'development' | 'production' | 'test';
  version: string;
  port: number;
  host: string;
  providers: {
    order: ProviderName[];
    groq: { apiKey?: string; model: string };
    anthropic: { apiKey?: string; model: string };
    xai: { apiKey?: string; model: string };
    openrouter: { apiKey?: string; model: string; reasoning: 'off' | 'minimal' | 'low' | 'medium' | 'high' };
    gemini: { apiKey?: string; model: string; thinkingBudget: number };
  };
  ai: {
    timeoutMs: number;
    attemptTimeoutMs: number;
    quotaCooldownMs: number;
    hedgeDelayMs: number;
    rpm: Partial<Record<ProviderName, number>>;
    /** Double avis + arbitrage (désactivé si absent). */
    consensus?: boolean;
    /** Pas de réordonnancement selon la vitesse. */
    strictOrder?: boolean;
    consensusWaitMs?: number;
    /** Recherche web de secours en mode « écran projeté » (Gemini + Google Search). */
    webSearch?: boolean;
  };
  security: {
    allowedOrigins: string[];
    allowNoOrigin: boolean;
    rateLimit: { windowMs: number; max: number };
  };
  cache: { ttlMs: number; maxEntries: number };
  limits: { maxQuestionLength: number; maxChoices: number; maxChoiceLength: number };
  serveDemo: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export const LIMITS = {
  maxQuestionLength: 1000,
  maxChoices: 10,
  maxChoiceLength: 300,
  /** Texte de la page autour de la question (consigne, extrait, code…). */
  maxContextLength: 2000,
  /** Images d'une question (réduites par l'extension à 768 px, JPEG). */
  maxImages: 4,
  maxImageBase64: 700_000,
  /** Capture d'écran du mode « écran projeté » (≈ 1280 px de haut, JPEG). */
  maxScreenBase64: 1_500_000,
} as const;

/**
 * Lit et valide la configuration. Lève une erreur explicite (sans jamais
 * afficher la valeur des secrets) si une variable est invalide.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(racine)'} : ${i.message}`)
      .join('\n');
    throw new Error(`Configuration invalide (fichier .env) :\n${details}`);
  }
  const e = parsed.data;
  return {
    env: e.NODE_ENV,
    version: APP_VERSION,
    port: e.PORT,
    host: e.HOST,
    providers: {
      // Dédoublonne en conservant l'ordre.
      order: [...new Set(e.AI_PROVIDERS)],
      groq: { apiKey: e.GROQ_API_KEY, model: e.GROQ_MODEL },
      anthropic: { apiKey: e.ANTHROPIC_API_KEY, model: e.ANTHROPIC_MODEL },
      xai: { apiKey: e.XAI_API_KEY, model: e.XAI_MODEL },
      openrouter: { apiKey: e.OPENROUTER_API_KEY, model: e.OPENROUTER_MODEL, reasoning: e.OPENROUTER_REASONING },
      gemini: {
        apiKey: e.GEMINI_API_KEY,
        model: e.GEMINI_MODEL,
        thinkingBudget: e.GEMINI_THINKING_BUDGET,
      },
    },
    ai: {
      timeoutMs: e.AI_TIMEOUT_MS,
      attemptTimeoutMs: Math.min(e.AI_ATTEMPT_TIMEOUT_MS, e.AI_TIMEOUT_MS),
      quotaCooldownMs: e.AI_QUOTA_COOLDOWN_MS,
      hedgeDelayMs: e.AI_HEDGE_MS,
      rpm: { gemini: e.AI_RPM_GEMINI, groq: e.AI_RPM_GROQ, openrouter: e.AI_RPM_OPENROUTER, xai: e.AI_RPM_XAI, anthropic: e.AI_RPM_ANTHROPIC },
      strictOrder: e.AI_STRICT_ORDER,
      consensus: e.AI_CONSENSUS,
      consensusWaitMs: e.AI_CONSENSUS_WAIT_MS,
      webSearch: e.AI_WEB_SEARCH,
    },
    security: {
      allowedOrigins: e.ALLOWED_ORIGINS,
      allowNoOrigin: e.ALLOW_NO_ORIGIN,
      rateLimit: { windowMs: e.RATE_LIMIT_WINDOW_MS, max: e.RATE_LIMIT_MAX },
    },
    cache: { ttlMs: e.CACHE_TTL_MS, maxEntries: e.CACHE_MAX_ENTRIES },
    limits: { ...LIMITS },
    serveDemo: e.SERVE_DEMO,
    logLevel: e.LOG_LEVEL,
  };
}
