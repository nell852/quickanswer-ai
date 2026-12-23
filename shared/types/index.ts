/**
 * Types partagés QuickAnswer AI.
 * Ce module ne contient QUE des types : il est importé avec `import type`
 * et disparaît totalement à la compilation (aucun code exécuté).
 */

/* -------------------------------------------------------------------------- */
/*                                   API                                      */
/* -------------------------------------------------------------------------- */

export type ProviderName = 'groq' | 'gemini' | 'openrouter' | 'xai' | 'anthropic';

/** Image faisant partie d'une question (capturée par l'extension, réduite à 768 px max). */
export interface QuestionImage {
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  /** Contenu encodé en base64 (sans préfixe data:). */
  data: string;
  /** Rôle de l'image : illustration de la question ou proposition (« Image 2 »…). */
  label?: string;
}

/** Statut sémantique de la réponse produite par l'IA. */
export type AnswerStatus = 'success' | 'uncertain' | 'ambiguous' | 'unknown';

/** Corps de POST /api/v1/answer */
export interface AnswerRequest {
  /** Identifiant de requête généré par l'extension (corrélation, annulation). */
  requestId: string;
  /** Texte normalisé de la question. */
  question: string;
  /** Propositions de réponse (QCM). Tableau vide si question ouverte. */
  choices: string[];
  /** Code langue ISO 639-1 détecté (`fr`, `en`…) ou `auto`. */
  language: string;
  /**
   * Texte affiché autour de la question (consigne, énoncé, extrait, code,
   * tableau, texte alternatif des images), limité et nettoyé par l'extension.
   */
  context?: string;
  /** QCM à plusieurs bonnes réponses (cases à cocher, « plusieurs réponses »…). */
  multiple?: boolean;
  /** Images de la question (analysées par un modèle multimodal). */
  images?: QuestionImage[];
}

/** Réponse de POST /api/v1/answer */
export interface AnswerResult {
  requestId: string;
  answer: string;
  /** Confiance entre 0 et 1. */
  confidence: number;
  status: AnswerStatus;
  language: string;
  /** Index (0-based) de la proposition choisie pour un QCM, sinon null (première si plusieurs). */
  choiceIndex: number | null;
  /** Tous les index corrects (plusieurs pour un QCM à réponses multiples), [] si question ouverte. */
  choiceIndices: number[];
  /** Fournisseur ayant produit la réponse. */
  provider: ProviderName;
  model: string;
  /** true si la réponse provient du cache serveur. */
  cached: boolean;
  /** Temps de traitement côté serveur (ms). */
  latencyMs: number;
}

export type ApiErrorCode =
  | 'VALIDATION_ERROR'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'FORBIDDEN_ORIGIN'
  | 'NOT_FOUND'
  | 'NO_PROVIDER'
  | 'AI_UNAVAILABLE'
  | 'AI_TIMEOUT'
  | 'AI_INVALID_RESPONSE'
  | 'CANCELLED'
  | 'INTERNAL_ERROR';

export interface ApiErrorBody {
  error: {
    code: ApiErrorCode;
    message: string;
    requestId?: string;
  };
}

export interface ProviderHealth {
  name: ProviderName;
  model: string;
  configured: boolean;
  /** false si le fournisseur est en pause (quota épuisé, erreurs répétées). */
  available: boolean;
  /** Timestamp (ms) de fin de pause, null si aucune pause. */
  cooldownUntil: number | null;
}

/** Réponse de GET /api/v1/health */
export interface HealthResponse {
  status: 'ok' | 'degraded' | 'down';
  version: string;
  uptimeSec: number;
  providers: ProviderHealth[];
}

/** Réponse de GET /api/v1/config (informations non sensibles uniquement). */
export interface PublicConfig {
  version: string;
  providers: Array<{ name: ProviderName; model: string; configured: boolean }>;
  providerOrder: ProviderName[];
  limits: {
    maxQuestionLength: number;
    maxChoices: number;
    maxChoiceLength: number;
  };
  timeoutMs: number;
}

/* -------------------------------------------------------------------------- */
/*                     Mode « écran projeté » (capture)                       */
/* -------------------------------------------------------------------------- */

/** Corps de POST /api/v1/screen : une capture de l'écran projeté (téléphone). */
export interface ScreenRequest {
  requestId: string;
  /** Capture JPEG/PNG/WebP réduite par l'extension (base64 sans préfixe data:). */
  image: Omit<QuestionImage, 'label'>;
  /** Code langue ISO 639-1 ou `auto`. */
  language: string;
}

/**
 * - `answered`    : question et propositions lues, réponse proposée ;
 * - `no_question` : aucune question à l'écran (menu, chargement, résultats) ;
 * - `unreadable`  : texte coupé, flou ou masqué — aucune réponse inventée.
 */
export type ScreenStatus = 'answered' | 'no_question' | 'unreadable';

/** Réponse de POST /api/v1/screen */
export interface ScreenResult {
  requestId: string;
  status: ScreenStatus;
  /** Question lue à l'écran ('' si aucune). */
  question: string;
  /** Propositions dans l'ordre d'affichage (haut → bas, gauche → droite). */
  choices: string[];
  /** Propositions indexées par lettre : { A: "…", B: "…" }. */
  options: Record<string, string>;
  /** Lettre(s) de la bonne réponse (« B », « A, C ») ; '' pour une question ouverte ou sans réponse. */
  answer: string;
  /** Texte de la réponse proposée. */
  answerText: string;
  choiceIndices: number[];
  /** Justification courte. */
  explanation: string;
  /** Confiance entre 0 et 1 (0 si rien n'a été lu). */
  confidence: number;
  answerStatus: AnswerStatus;
  provider: ProviderName;
  model: string;
  /** true si la même capture a déjà été analysée (cache serveur). */
  cached: boolean;
  /** Temps de traitement côté serveur (ms). */
  processingTimeMs: number;
}

export type FeedbackReason = 'incorrect' | 'incomplete' | 'other';

/** Corps de POST /api/v1/feedback — aucune donnée personnelle. */
export interface FeedbackRequest {
  requestId: string;
  /** Empreinte de la question (pas le texte). */
  questionHash: string;
  answer: string;
  provider?: ProviderName;
  reason: FeedbackReason;
  comment?: string;
}

/* -------------------------------------------------------------------------- */
/*                               Extension                                    */
/* -------------------------------------------------------------------------- */

/** Question détectée dans la page par le content script. */
export interface DetectedQuestion {
  requestId: string;
  /** Empreinte stable (question + propositions normalisées). */
  hash: string;
  question: string;
  choices: string[];
  language: string;
  context?: string;
  multiple?: boolean;
  images?: QuestionImage[];
  detectedAt: number;
}

export type ThemePreference = 'light' | 'dark' | 'system';
export type PanelSize = 'compact' | 'comfortable' | 'large';
export type LanguagePreference = 'auto' | 'fr' | 'en' | 'es' | 'de' | 'it' | 'pt';

/** Configuration d'un site autorisé. */
export interface SiteConfig {
  /** Nom d'hôte exact, ex. `quiz.example.com`. */
  host: string;
  /** Démarrer la surveillance automatiquement à l'ouverture du site. */
  autoStart: boolean;
  /** Sélecteur CSS optionnel ciblant le texte de la question. */
  questionSelector?: string;
  /** Sélecteur CSS optionnel ciblant chaque proposition de réponse. */
  choicesSelector?: string;
  addedAt: number;
}

export interface ExtensionSettings {
  /** Interrupteur global. */
  enabled: boolean;
  theme: ThemePreference;
  panelSize: PanelSize;
  /** Langue utilisée quand la langue de la question ne peut pas être détectée. */
  preferredLanguage: LanguagePreference;
  /** URL du backend QuickAnswer (sans slash final). */
  backendUrl: string;
  /** Délai maximal d'attente d'une réponse (ms). */
  timeoutMs: number;
  /** Faire briller la bonne proposition directement sur la page. */
  highlightOnPage: boolean;
  allowedSites: SiteConfig[];
}

export interface PanelGeometry {
  x: number;
  y: number;
  width: number | null;
  height: number | null;
  minimized: boolean;
}

export interface HistoryEntry {
  id: string;
  hash: string;
  question: string;
  choices: string[];
  answer: string;
  confidence: number;
  status: AnswerStatus;
  provider: ProviderName;
  latencyMs: number;
  host: string;
  at: number;
}

/** Codes d'erreur côté extension (affichés dans le panneau). */
export type ClientErrorCode =
  | 'NETWORK_ERROR'
  | 'API_UNAVAILABLE'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'RATE_LIMITED'
  | 'INVALID_RESPONSE'
  | 'BAD_REQUEST'
  | 'FORBIDDEN'
  | 'DISABLED'
  | 'CONTEXT_INVALIDATED';

export interface ClientError {
  code: ClientErrorCode;
  message: string;
}

export interface BackendStatus {
  online: boolean;
  status: HealthResponse['status'] | 'offline';
  providers: ProviderHealth[];
  checkedAt: number;
  latencyMs: number | null;
}

/** Question détectée dans une iframe, transmise au cadre principal de l'onglet. */
export interface FrameQuestion {
  question: string;
  choices: string[];
  context?: string;
  multiple?: boolean;
  images?: QuestionImage[];
  /** Identité stable de la question calculée par le cadre qui l'a détectée. */
  key?: string;
}

/** Bonne(s) réponse(s) à faire briller dans le cadre qui a détecté la question. */
export interface HighlightCommand {
  /** Empreinte de la question concernée (ignorée si la question a changé). */
  hash: string;
  indices: number[];
  uncertain: boolean;
}

/** Messages content script / popup → service worker. */
export type ExtensionRequest =
  | { type: 'QA_ANSWER'; payload: DetectedQuestion }
  | { type: 'QA_FRAME_QUESTION'; payload: FrameQuestion }
  /** Cadre principal → iframe source : faire briller la réponse dans l'iframe. */
  | { type: 'QA_FRAME_HIGHLIGHT'; payload: HighlightCommand & { frameId: number } }
  | { type: 'QA_CANCEL'; payload: { requestId: string } }
  | { type: 'QA_HEALTH' }
  | { type: 'QA_SYNC_SCRIPTS' }
  | {
      type: 'QA_FEEDBACK';
      payload: Omit<FeedbackRequest, 'comment'> & { comment?: string };
    };

/** Messages service worker / popup → content script. */
export type ContentCommand =
  | { type: 'QA_SHOW_PANEL' }
  | { type: 'QA_PING' }
  /** Service worker → cadre principal : question relayée depuis une iframe. */
  | { type: 'QA_RELAYED_QUESTION'; payload: FrameQuestion & { frameHost: string; frameId: number } }
  | { type: 'QA_HIGHLIGHT'; payload: HighlightCommand };

/** `relayed` = le cadre principal a pris la question en charge. */
export type FrameRelayResponse = { ok: true; relayed: boolean } | { ok: false; error: ClientError };

export type AnswerResponse =
  | { ok: true; result: AnswerResult; fromCache: boolean }
  | { ok: false; error: ClientError };

export type HealthCheckResponse = { ok: true; status: BackendStatus };

export type SimpleResponse = { ok: true } | { ok: false; error: ClientError };
