import type {
  AnswerResult,
  ClientError,
  DetectedQuestion,
  ExtensionSettings,
  FrameQuestion,
  HighlightCommand,
  QuestionImage,
} from '@quickanswer/shared';
import type { MessagingService } from '../services/messaging';
import { type StorageService, findSiteConfig } from '../services/storage';
import { detectLanguage, normalizeForComparison } from '../utils/text-normalizer';
import type { Highlighter } from './answer-highlighter';
import { extractContext, looksMultiple, questionCard } from './context-extractor';
import { DomObserver } from './dom-observer';
import { DuplicateManager } from './duplicate-manager';
import { type ImageTarget, captureImages, findQuestionImages, imagesKey } from './image-capture';
import { type PanelActions, type PanelState, type Phase, type Store, createStore, initialPanelState } from './panel-store';
import { type QuestionCandidate, QuestionDetector } from './question-detector';
import { readableText } from './question-extractor';
import { type VisibilityCheck, isElementVisible } from './visibility';

export interface ControllerDeps {
  doc: Document;
  host: string;
  storage: Pick<StorageService, 'getSettings' | 'onSettingsChanged'>;
  messaging: Pick<MessagingService, 'requestAnswer' | 'cancel' | 'checkHealth' | 'sendFeedback'> &
    Partial<Pick<MessagingService, 'highlightInFrame'>>;
  /** Halo lumineux posé sur la bonne proposition (aucune modification du site). */
  highlighter?: Highlighter;
  /** Capture des images de la question (remplaçable dans les tests). */
  captureImages?: (targets: ImageTarget[]) => Promise<QuestionImage[]>;
  /** Nœud(s) à ignorer : l'hôte du panneau. */
  ignore?: (node: Node) => boolean;
  isVisible?: VisibilityCheck;
  /**
   * Présent uniquement dans une iframe dont le cadre principal est autorisé :
   * les questions détectées sont confiées au panneau du cadre principal.
   * Retourne faux si personne ne les a prises en charge (panneau local).
   */
  relay?: (question: FrameQuestion) => Promise<boolean>;
  debounceMs?: number;
  healthIntervalMs?: number;
  /** Temps pendant lequel une question doit rester affichée avant d'être envoyée. */
  settleMs?: number;
  /** Écart minimal entre deux demandes au serveur. */
  minGapMs?: number;
  /** Nombre maximal de demandes au serveur par minute (cet onglet). */
  maxPerMinute?: number;
  /** Attente avant un nouvel essai quand les quotas IA sont atteints. */
  quotaRetryMs?: number;
}

/** Réglages « posés » par défaut : une question stable, des requêtes espacées. */
const SETTLE_MS = 200;
const MIN_GAP_MS = 1200;
const MAX_PER_MINUTE = 15;
const QUOTA_RETRY_MS = 6000;
const MAX_QUOTA_RETRIES = 2;
const MAX_STABLE_KEY = 1500;

/**
 * Partie STABLE de ce qui entoure la question (code, tableaux) : elle fait
 * partie de son identité. Le reste du contexte (minuteur, score, progression…)
 * peut changer chaque seconde sans que la question change.
 */
function stableKeyOf(questionEl: Element): string {
  try {
    const card = questionCard(questionEl);
    return [...card.querySelectorAll('pre, table, code')]
      .filter((el) => !el.parentElement?.closest('pre, code'))
      .map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim())
      .join('\n')
      .slice(0, MAX_STABLE_KEY);
  } catch {
    return '';
  }
}

/** L'élément affiche-t-il encore cette proposition ? */
function showsChoice(el: Element, choice: string): boolean {
  if (!el.isConnected) return false;
  const shown = normalizeForComparison(readableText(el));
  const expected = normalizeForComparison(choice);
  if (!expected) return false;
  // Propositions illustrées sans texte (« Image 2 ») : rien à comparer.
  if (!shown) return /^image \d+$/.test(expected);
  return shown.includes(expected) || expected.includes(shown);
}

interface PendingQuestion {
  hash: string;
  detected: FrameQuestion;
  element: Element | null;
  extra: { choiceElements?: Element[]; imageTargets?: ImageTarget[]; sourceFrameId?: number | null };
  /** Début de l'attente de fin d'animation. */
  animationSince?: number;
  /** Une animation a été attendue : la page sera relue avant l'envoi. */
  animated?: boolean;
  /** Relecture faite : envoi sans nouvelle attente. */
  reread?: boolean;
}

/** Attente maximale de la fin des animations d'apparition d'une question. */
const MAX_ANIMATION_WAIT_MS = 700;
const ANIMATION_POLL_MS = 100;

/**
 * La question ou ses propositions sont-elles en train d'apparaître (fondu,
 * glissement, apparition en cascade) ? Envoyer à ce moment-là, c'est risquer
 * d'envoyer une question incomplète (une proposition encore invisible), donc
 * une mauvaise réponse corrigée ensuite. Les animations sans fin (minuteur,
 * pulsation) et celles du reste de la page sont ignorées.
 */
export function isAppearing(questionEl: Element, choiceElements: Element[] = []): boolean {
  // La question, et le conteneur des propositions (une proposition encore
  // invisible n'est pas dans la liste, mais elle est dans ce conteneur).
  const watched = [questionEl, ...new Set(choiceElements.map((c) => c.parentElement ?? c))];
  let root: Element = questionEl;
  try {
    root = questionCard(questionEl);
  } catch {
    /* carte facultative */
  }
  const scope = typeof root.getAnimations === 'function' ? root : null;
  if (!scope) return false;
  let animations: Animation[] = [];
  try {
    // La carte elle-même et ses ancêtres proches (fondu de toute la carte).
    animations = [...scope.getAnimations({ subtree: true })];
    let up = scope.parentElement;
    for (let i = 0; up && i < 4; i++, up = up.parentElement) animations.push(...up.getAnimations());
  } catch {
    return false;
  }
  return animations.some((a) => {
    if (a.playState !== 'running') return false;
    const effect = a.effect as KeyframeEffect | null;
    const end = effect?.getComputedTiming?.().endTime;
    if (end === undefined || end === Infinity || Number(end) > 3000) return false;
    const target = effect?.target;
    if (!target) return false;
    return watched.some((el) => target === el || target.contains(el) || el.contains(target));
  });
}

const UNCERTAIN_CONFIDENCE = 0.6;

let counter = 0;
function newRequestId(): string {
  counter = (counter + 1) % 1_000_000;
  const rand = Math.random().toString(36).slice(2, 8);
  return `qa_${Date.now().toString(36)}_${counter.toString(36)}_${rand}`;
}

export function phaseForError(error: ClientError): Phase {
  switch (error.code) {
    case 'NETWORK_ERROR':
    case 'TIMEOUT':
    case 'CONTEXT_INVALIDATED':
      return 'network_error';
    case 'DISABLED':
      return 'disabled';
    default:
      return 'api_unavailable';
  }
}

export function isUncertain(result: AnswerResult): boolean {
  return result.status !== 'success' || result.confidence < UNCERTAIN_CONFIDENCE;
}

/**
 * Orchestration côté page : surveillance DOM → détection → déduplication →
 * demande de réponse au service worker → mise à jour de l'état du panneau.
 * Aucune interaction avec le site (pas de clic, pas de soumission).
 */
export class QuickAnswerController {
  readonly store: Store<PanelState>;
  readonly actions: PanelActions;

  private readonly detector: QuestionDetector;
  private readonly duplicates = new DuplicateManager();
  private readonly observer: DomObserver;
  private readonly isVisible: VisibilityCheck;
  /** Réponses déjà obtenues dans cette page (question revue => affichage instantané). */
  private readonly localAnswers = new Map<string, AnswerResult>();
  private currentElement: Element | null = null;
  private currentRequestId: string | null = null;
  /** Éléments affichés des propositions de la question courante (halo). */
  private currentChoiceElements: Element[] = [];
  /** Question relayée par une iframe : c'est elle qui fait briller sa réponse. */
  private currentSourceFrame: number | null = null;
  /** Iframe en mode relais : clé de la dernière question confiée au cadre principal. */
  private relayedKey: string | null = null;
  /** Question en attente de stabilité (envoyée seulement si elle reste affichée). */
  private pending: PendingQuestion | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Horodatage des demandes envoyées au serveur (fenêtre d'une minute). */
  private requestTimes: number[] = [];
  /** Surveille la disparition de la question affichée (masquage CSS sans mutation). */
  private presenceTimer: ReturnType<typeof setInterval> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeSettings: (() => void) | null = null;
  private destroyed = false;
  /** Faux tant que les questions sont relayées au cadre principal (iframe). */
  private localPanel: boolean;

  constructor(private readonly deps: ControllerDeps) {
    this.localPanel = !deps.relay;
    // Iframe en mode relais : aucun panneau ici tant que le cadre principal répond.
    this.store = createStore({ ...initialPanelState(deps.host), ...(this.localPanel ? {} : { visible: false }) });
    this.isVisible = deps.isVisible ?? isElementVisible;
    const ignoreEl = (el: Element) => deps.ignore?.(el) ?? false;
    this.detector = new QuestionDetector({ isVisible: this.isVisible, ignore: ignoreEl });
    this.observer = new DomObserver({
      root: deps.doc.body ?? deps.doc.documentElement,
      debounceMs: deps.debounceMs ?? 80,
      maxWaitMs: 600,
      ignore: deps.ignore,
      onChange: (roots) => this.onMutations(roots),
      onRecords: (records) => this.onRawMutations(records),
    });
    this.actions = {
      startMonitoring: () => this.startMonitoring(),
      stopMonitoring: () => this.stopMonitoring('paused'),
      retry: () => this.retry(),
      close: () => this.close(),
      reportIncorrect: () => this.reportIncorrect(),
      refreshHealth: () => this.refreshHealth(),
    };
  }

  /** Démarre selon les paramètres. `manual` = activation explicite depuis la popup. */
  async start(manual = false): Promise<void> {
    const settings = await this.deps.storage.getSettings();
    this.applySettings(settings, true, manual);
    this.unsubscribeSettings = this.deps.storage.onSettingsChanged((s) => this.applySettings(s, false, false));
    if (this.localPanel) void this.refreshHealth();
    this.healthTimer = setInterval(() => {
      if (this.deps.doc.visibilityState !== 'hidden' && this.store.getState().visible) void this.refreshHealth();
    }, this.deps.healthIntervalMs ?? 30_000);
  }

  /** Arrêt complet (site retiré, contexte invalidé). */
  destroy(): void {
    this.destroyed = true;
    this.cancelPending();
    this.stopPresenceCheck();
    this.observer.stop();
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.unsubscribeSettings?.();
    this.deps.highlighter?.destroy();
    this.store.setState({ monitoring: false, visible: false });
  }

  /** Vrai si ce cadre confie ses questions au cadre principal (aucun panneau ici). */
  get relaying(): boolean {
    return !this.localPanel;
  }

  /** Ré-affiche le panneau (commande de la popup). */
  show(): void {
    if (this.localPanel) this.store.setState({ visible: true });
    const { settings, site } = this.store.getState();
    if (settings.enabled && site && !this.observer.active) this.startMonitoring();
  }

  private applySettings(settings: ExtensionSettings, initial: boolean, manual: boolean): void {
    const site = findSiteConfig(settings, this.deps.host);
    const highlightWasOn = this.store.getState().settings.highlightOnPage;
    this.store.setState({ settings, site });
    if (!settings.highlightOnPage) this.deps.highlighter?.clear();
    else if (!highlightWasOn && !initial) this.reapplyHighlight();

    if (!site) {
      // Site retiré de la liste : on arrête tout.
      this.observer.stop();
      this.store.setState({ monitoring: false, visible: false, phase: 'disabled' });
      return;
    }

    this.detector.configure({
      questionSelector: site.questionSelector,
      choicesSelector: site.choicesSelector,
    });

    if (!settings.enabled) {
      this.stopMonitoring('disabled');
      return;
    }

    if (initial) {
      if (site.autoStart || manual) this.startMonitoring();
      else this.store.setState({ phase: 'paused', monitoring: false });
    } else if (this.store.getState().phase === 'disabled' && this.store.getState().visible) {
      // Réactivation globale.
      this.startMonitoring();
    } else if (this.observer.active) {
      // Sélecteurs potentiellement modifiés : nouvelle analyse.
      this.duplicates.releaseCurrent();
      this.handleCandidate(this.detector.scanDocument(this.deps.doc));
    }
  }

  startMonitoring(): void {
    if (this.destroyed) return;
    const { settings, site } = this.store.getState();
    if (!settings.enabled || !site) {
      this.store.setState({ phase: 'disabled', monitoring: false });
      return;
    }
    this.observer.start();
    this.startPresenceCheck();
    this.store.setState((s) => ({
      monitoring: true,
      visible: this.localPanel || s.visible,
      phase: s.answer ? (isUncertain(s.answer) ? 'uncertain' : 'answered') : 'watching',
    }));
    // Analyse initiale complète (une seule fois) ; ensuite uniquement les mutations.
    this.handleCandidate(this.detector.scanDocument(this.deps.doc));
  }

  stopMonitoring(phase: Phase): void {
    this.cancelPending();
    this.stopPresenceCheck();
    this.observer.stop();
    if (this.currentRequestId) void this.deps.messaging.cancel(this.currentRequestId);
    this.currentRequestId = null;
    this.deps.highlighter?.clear();
    this.store.setState({ monitoring: false, phase });
  }

  private close(): void {
    this.stopMonitoring('paused');
    this.store.setState({ visible: false });
  }

  /**
   * Réaction INSTANTANÉE (avant toute analyse) : si le texte de la question ou
   * d'une proposition affichée change, ou si elle disparaît, la réponse et le
   * halo sont retirés sur-le-champ. Jamais une ancienne réponse face à une
   * nouvelle question, même 100 ms.
   */
  private onRawMutations(records: MutationRecord[]): void {
    const current = this.currentElement;
    if (!current || !this.store.getState().answer) return;
    const watched = [current, ...this.currentChoiceElements];
    const touched =
      !current.isConnected ||
      records.some((r) => {
        if (r.type === 'attributes') return false;
        if (r.type === 'childList') {
          const removed = [...r.removedNodes].some((n) => watched.some((w) => n === w || n.contains(w)));
          if (removed) return true;
        }
        return watched.some((w) => w.contains(r.target));
      });
    if (!touched) return;
    this.deps.highlighter?.clear();
    this.store.setState({ answer: null, error: null, totalLatencyMs: null, phase: 'detected' });
  }

  private onMutations(roots: Element[]): void {
    if (this.destroyed) return;
    let candidate = this.detector.findBest(roots);

    if (!candidate && this.currentElement) {
      const el = this.currentElement;
      if (!el.isConnected || !this.isVisible(el)) {
        // La question affichée a disparu : la même question pourra être retraitée si elle revient,
        // et la page est réexaminée pour trouver celle qui l'a remplacée.
        this.duplicates.releaseCurrent();
        this.currentElement = null;
        this.deps.highlighter?.clear();
        candidate = this.detector.scanDocument(this.deps.doc);
      } else {
        // Les propositions ont pu changer autour de la question courante.
        const container = el.parentElement?.parentElement?.parentElement ?? el.parentElement;
        if (roots.some((r) => r.contains(el) || container?.contains(r))) {
          candidate = this.detector.reevaluate(el);
        }
      }
    }
    this.handleCandidate(candidate);
  }

  private handleCandidate(candidate: QuestionCandidate | null): void {
    if (!candidate || this.destroyed) return;
    // Ce qui est écrit autour de la question (consigne, énoncé, code, tableau…).
    let context = '';
    try {
      context = extractContext(candidate.element, candidate.question, candidate.choices, {
        isVisible: this.isVisible,
        ignore: (el) => this.deps.ignore?.(el) ?? false,
      });
    } catch {
      /* contexte facultatif */
    }
    const multiple = candidate.choices.length >= 2 && (candidate.multiple || looksMultiple(candidate.question, context));
    // Images de la question (schéma, drapeau, propositions illustrées…).
    let imageTargets: ImageTarget[] = [];
    try {
      imageTargets = findQuestionImages(questionCard(candidate.element), candidate.choiceElements, candidate.choices, {
        isVisible: this.isVisible,
        ignore: (el) => this.deps.ignore?.(el) ?? false,
      });
    } catch {
      /* images facultatives */
    }
    const key = this.duplicates.fingerprint(
      candidate.question,
      candidate.choices,
      [stableKeyOf(candidate.element), imageTargets.length ? `#img:${imagesKey(imageTargets)}` : '']
        .filter(Boolean)
        .join('\n'),
    );
    if (!this.acceptsCandidate(candidate.element, key)) return;
    this.process(
      { question: candidate.question, choices: candidate.choices, context: context || undefined, multiple, key },
      candidate.element,
      { choiceElements: candidate.choiceElements, imageTargets },
    );
  }

  /**
   * Stabilité : tant que la question suivie (en attente ou affichée) est
   * visible, on ne repart pas sur une question DÉJÀ traitée (ancienne question
   * en cours de disparition, récapitulatif…). Une question jamais vue, elle,
   * passe toujours : c'est la nouvelle question du quiz.
   */
  private acceptsCandidate(element: Element, hash: string): boolean {
    if (hash === this.pending?.hash || hash === this.duplicates.currentHash) return true;
    const anchor = this.pending?.element ?? this.currentElement;
    if (!anchor || !anchor.isConnected || !this.isVisible(anchor)) return true;
    // Même bloc question dont le texte a changé : c'est une nouvelle question.
    if (element === anchor || anchor.contains(element) || element.contains(anchor)) return true;
    return !this.duplicates.seenInSession(hash);
  }

  private startPresenceCheck(): void {
    this.stopPresenceCheck();
    this.presenceTimer = setInterval(() => {
      const el = this.currentElement;
      if (!el || this.pending || this.destroyed || !this.observer.active) return;
      if (el.isConnected && this.isVisible(el)) return;
      this.duplicates.releaseCurrent();
      this.currentElement = null;
      this.deps.highlighter?.clear();
      this.handleCandidate(this.detector.scanDocument(this.deps.doc));
    }, 300);
  }

  private stopPresenceCheck(): void {
    if (this.presenceTimer) clearInterval(this.presenceTimer);
    this.presenceTimer = null;
  }

  /**
   * Question détectée dans une iframe et relayée par le service worker.
   * Retourne vrai si ce cadre la prend en charge (même en pause : l'iframe
   * n'affiche alors pas de panneau concurrent).
   */
  receiveRelayed(question: FrameQuestion & { frameId?: number }): boolean {
    if (this.destroyed || !this.localPanel) return false;
    if (this.observer.active) this.process(question, null, { sourceFrameId: question.frameId ?? null });
    return true;
  }

  /** Iframe : le cadre principal demande de faire briller la réponse ici. */
  highlightFromTop(cmd: HighlightCommand): void {
    if (this.destroyed || !this.deps.highlighter) return;
    if (!this.store.getState().settings.highlightOnPage) return;
    if (!cmd.indices.length || cmd.hash !== this.relayedKey) return;
    const targets = cmd.indices.map((i) => this.currentChoiceElements[i]).filter((el): el is Element => !!el);
    if (targets.length) this.deps.highlighter.show(targets, cmd.uncertain ? 'uncertain' : 'success');
  }

  /** Clé commune iframe / cadre principal d'une question (texte + propositions). */
  private relayKey(question: Pick<DetectedQuestion, 'question' | 'choices'>): string {
    return this.duplicates.fingerprint(question.question, question.choices);
  }

  /**
   * Une question candidate n'est envoyée qu'après être restée affichée
   * `settleMs` : les apparitions furtives (animations, survols, défilement)
   * et les pages qui changent sans arrêt ne déclenchent aucune requête.
   */
  private process(detected: FrameQuestion, element: Element | null, extra: PendingQuestion['extra'] = {}): void {
    if (this.destroyed) return;
    const imageKey = (detected.images ?? []).map((i) => `${i.data.length}:${i.data.slice(-48)}`).join('|');
    // Identité : question + propositions + code/tableau + images. Jamais le minuteur ni le score.
    const hash =
      detected.key ?? this.duplicates.fingerprint(detected.question, detected.choices, imageKey ? `#img:${imageKey}` : '');
    // Question toujours affichée : la candidate furtive éventuelle est oubliée.
    if (hash === this.duplicates.currentHash) {
      this.cancelPending();
      this.restoreCurrent(element, extra.choiceElements);
      return;
    }
    const cached = this.localAnswers.has(hash);
    if (!cached && !this.duplicates.shouldProcess(hash)) return;
    if (this.pending?.hash === hash) {
      this.pending = { ...this.pending, hash, detected, element, extra };
      return;
    }
    this.cancelPending();
    this.pending = { hash, detected, element, extra };
    // La question a changé : l'ancienne réponse et son halo disparaissent TOUT DE
    // SUITE (le site réutilise souvent les mêmes boutons : un halo resté en place
    // désignerait une mauvaise proposition de la nouvelle question).
    this.invalidateCurrent(this.buildQuestion(detected, hash));
    // Déjà répondue, ou relayée par une iframe qui a elle-même attendu : immédiat.
    const delay = cached || !element ? 0 : (this.deps.settleMs ?? SETTLE_MS);
    this.settleTimer = setTimeout(() => this.commit(), delay);
  }

  /**
   * Même question re-rendue à l'identique (framework) : la réponse retirée par
   * précaution est réaffichée aussitôt, sur les nouveaux éléments.
   */
  private restoreCurrent(element: Element | null, choiceElements?: Element[]): void {
    if (element) this.currentElement = element;
    if (choiceElements?.length) this.currentChoiceElements = choiceElements;
    const { question, answer } = this.store.getState();
    if (answer || !question || question.hash !== this.duplicates.currentHash) return;
    const local = this.localAnswers.get(question.hash);
    if (!local) return;
    this.store.setState({
      answer: { ...local, requestId: question.requestId },
      fromCache: true,
      phase: isUncertain(local) ? 'uncertain' : 'answered',
    });
    this.highlight(question, local);
  }

  /** Retire la réponse affichée (devenue fausse pour la page) et annonce l'analyse. */
  private invalidateCurrent(next: DetectedQuestion): void {
    this.deps.highlighter?.clear();
    if (this.currentRequestId) void this.deps.messaging.cancel(this.currentRequestId);
    this.currentRequestId = null;
    this.duplicates.releaseCurrent();
    this.currentElement = null;
    this.currentChoiceElements = [];
    this.store.setState({
      question: next,
      answer: null,
      error: null,
      fromCache: false,
      feedbackSent: false,
      totalLatencyMs: null,
      phase: 'detected',
    });
  }

  private buildQuestion(detected: FrameQuestion, hash: string): DetectedQuestion {
    const { question: text, choices } = detected;
    const context = detected.context?.slice(0, 1800);
    const preferred = this.store.getState().settings.preferredLanguage;
    return {
      requestId: newRequestId(),
      hash,
      question: text.slice(0, 1000),
      choices: choices.slice(0, 10).map((c) => c.slice(0, 300)),
      language: detectLanguage(text) ?? (preferred === 'auto' ? 'auto' : preferred),
      ...(context ? { context } : {}),
      ...(detected.multiple && choices.length >= 2 ? { multiple: true } : {}),
      ...(detected.images?.length ? { images: detected.images.slice(0, 4) } : {}),
      detectedAt: performance.now(),
    };
  }

  private cancelPending(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.pending = null;
  }

  private commit(): void {
    let pending = this.pending;
    if (pending?.element && !pending.reread && !this.destroyed && this.observer.active) {
      // Question encore en train d'apparaître : on patiente (borné)…
      const since = (pending.animationSince ??= performance.now());
      if (
        performance.now() - since < MAX_ANIMATION_WAIT_MS &&
        pending.element.isConnected &&
        isAppearing(pending.element, pending.extra.choiceElements)
      ) {
        pending.animated = true;
        this.settleTimer = setTimeout(() => this.commit(), ANIMATION_POLL_MS);
        return;
      }
      // … puis on relit la page : une proposition devenue visible en fin
      // d'animation (sans modification du DOM) est prise en compte.
      if (pending.animated) {
        pending.reread = true;
        this.handleCandidate(this.detector.scanDocument(this.deps.doc));
        if (this.pending?.hash !== pending.hash) return; // Question complétée : nouvelle attente.
        pending = this.pending;
      }
    }
    this.cancelPending();
    if (!pending || this.destroyed || !this.observer.active) return;
    const { hash, detected, element, extra } = pending;
    // La question a disparu pendant l'attente : rien n'est envoyé.
    if (element && (!element.isConnected || !this.isVisible(element))) return;
    if (!this.localAnswers.has(hash) && !this.duplicates.shouldProcess(hash)) return;
    const targets = extra.imageTargets ?? [];
    this.duplicates.markProcessed(hash);
    this.currentElement = element;
    this.currentChoiceElements = extra.choiceElements ?? [];
    this.currentSourceFrame = extra.sourceFrameId ?? null;
    this.deps.highlighter?.clear();
    const question = this.buildQuestion(detected, hash);
    if (targets.length && !question.images) void this.captureThenDispatch(question, targets);
    else this.dispatch(question);
  }

  /** Lit les images (quelques dizaines de ms) puis envoie la question. */
  private async captureThenDispatch(question: DetectedQuestion, targets: ImageTarget[]): Promise<void> {
    let images: QuestionImage[] = [];
    try {
      images = await (this.deps.captureImages ?? captureImages)(targets);
    } catch {
      /* image illisible : la question part sans elle */
    }
    // Une autre question est apparue pendant la capture.
    if (this.destroyed || this.duplicates.currentHash !== question.hash) return;
    this.dispatch(images.length ? { ...question, images } : question);
  }

  private dispatch(question: DetectedQuestion): void {
    if (this.deps.relay && !this.localPanel) void this.forward(question);
    else void this.ask(question);
  }

  /** Iframe : confie la question au cadre principal, sinon bascule en panneau local. */
  private async forward(question: DetectedQuestion): Promise<void> {
    this.relayedKey = this.relayKey(question);
    const relayed = await this.deps.relay!({
      question: question.question,
      choices: question.choices,
      ...(question.context ? { context: question.context } : {}),
      ...(question.multiple ? { multiple: true } : {}),
      ...(question.images?.length ? { images: question.images } : {}),
      key: question.hash,
    });
    if (relayed || this.destroyed || this.localPanel) return;
    this.localPanel = true;
    const { monitoring } = this.store.getState();
    this.store.setState({ visible: monitoring });
    void this.refreshHealth();
    if (this.duplicates.currentHash === question.hash) void this.ask(question);
  }

  private async ask(question: DetectedQuestion): Promise<void> {
    this.currentRequestId = question.requestId;
    const started = performance.now();

    const local = this.localAnswers.get(question.hash);
    if (local) {
      this.store.setState({
        question,
        answer: { ...local, requestId: question.requestId },
        fromCache: true,
        error: null,
        feedbackSent: false,
        totalLatencyMs: Math.round(performance.now() - started),
        phase: isUncertain(local) ? 'uncertain' : 'answered',
      });
      this.highlight(question, local);
      return;
    }

    this.store.setState({
      question,
      answer: null,
      error: null,
      fromCache: false,
      feedbackSent: false,
      totalLatencyMs: null,
      phase: 'detected',
    });
    const analyzingTimer = setTimeout(() => {
      if (this.currentRequestId === question.requestId && this.store.getState().phase === 'detected') {
        this.store.setState({ phase: 'analyzing' });
      }
    }, 120);

    let response = await this.throttledRequest(question);
    // Quotas IA atteints : on patiente calmement (indicateur d'analyse) et on
    // réessaie la MÊME question au lieu d'afficher une erreur et d'insister.
    for (let attempt = 0; attempt < MAX_QUOTA_RETRIES && response && !response.ok; attempt++) {
      if (response.error.code !== 'API_UNAVAILABLE' && response.error.code !== 'RATE_LIMITED') break;
      if (this.currentRequestId !== question.requestId || this.destroyed) break;
      this.store.setState({ phase: 'analyzing' });
      await new Promise((r) => setTimeout(r, this.deps.quotaRetryMs ?? QUOTA_RETRY_MS));
      if (this.currentRequestId !== question.requestId || this.destroyed) break;
      response = await this.throttledRequest(question);
    }
    clearTimeout(analyzingTimer);
    // Réponse obsolète (une nouvelle question est arrivée entre-temps).
    if (!response || this.currentRequestId !== question.requestId || this.destroyed) return;

    if (response.ok) {
      this.localAnswers.set(question.hash, response.result);
      this.store.setState({
        answer: response.result,
        fromCache: response.fromCache || response.result.cached,
        error: null,
        totalLatencyMs: Math.round(performance.now() - started),
        phase: isUncertain(response.result) ? 'uncertain' : 'answered',
      });
      this.highlight(question, response.result);
      return;
    }

    if (response.error.code === 'CANCELLED') return;
    this.store.setState({ error: response.error, phase: phaseForError(response.error) });
    if (response.error.code === 'CONTEXT_INVALIDATED') {
      this.observer.stop();
      this.store.setState({ monitoring: false });
    }
    if (response.error.code === 'NETWORK_ERROR') void this.refreshHealth();
  }

  /**
   * Envoie la demande en respectant un rythme posé : écart minimal entre deux
   * demandes et plafond par minute. Retourne null si la question a changé
   * pendant l'attente (rien n'est alors envoyé).
   */
  private async throttledRequest(question: DetectedQuestion) {
    const gap = this.deps.minGapMs ?? MIN_GAP_MS;
    const perMinute = this.deps.maxPerMinute ?? MAX_PER_MINUTE;
    for (;;) {
      const now = Date.now();
      this.requestTimes = this.requestTimes.filter((t) => now - t < 60_000);
      const last = this.requestTimes[this.requestTimes.length - 1];
      let wait = last !== undefined ? last + gap - now : 0;
      if (this.requestTimes.length >= perMinute) wait = Math.max(wait, this.requestTimes[0]! + 60_000 - now);
      if (wait <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(wait, 1000)));
      if (this.currentRequestId !== question.requestId || this.destroyed) return null;
    }
    this.requestTimes.push(Date.now());
    return this.deps.messaging.requestAnswer(question);
  }

  /**
   * Fait briller la (ou les) bonne(s) proposition(s) sur la page. Purement
   * visuel : aucune sélection, aucun clic, aucune soumission.
   */
  private highlight(question: DetectedQuestion, result: AnswerResult): void {
    const { settings } = this.store.getState();
    const indices = (result.choiceIndices ?? []).filter((i) => Number.isInteger(i) && i >= 0);
    if (!settings.highlightOnPage || result.status === 'unknown' || indices.length === 0) {
      this.deps.highlighter?.clear();
      return;
    }
    const uncertain = isUncertain(result);
    if (this.currentSourceFrame !== null) {
      // Question venue d'une iframe : c'est elle qui dessine le halo.
      void this.deps.messaging.highlightInFrame?.({
        hash: this.relayKey(question),
        indices,
        uncertain,
        frameId: this.currentSourceFrame,
      });
      return;
    }
    // Sécurité : on ne fait briller un élément que s'il affiche TOUJOURS le texte
    // de la proposition (sinon la page a changé entre-temps : aucun halo).
    const targets = indices
      .map((i) => ({ el: this.currentChoiceElements[i], choice: question.choices[i] }))
      .filter((t): t is { el: Element; choice: string } => !!t.el && !!t.choice && showsChoice(t.el, t.choice))
      .map((t) => t.el);
    if (targets.length === indices.length) this.deps.highlighter?.show(targets, uncertain ? 'uncertain' : 'success');
    else this.deps.highlighter?.clear();
  }

  private reapplyHighlight(): void {
    const { question, answer } = this.store.getState();
    if (question && answer && this.duplicates.currentHash === question.hash) this.highlight(question, answer);
  }

  private retry(): void {
    const { question } = this.store.getState();
    if (!question) return;
    this.deps.highlighter?.clear();
    void this.ask({ ...question, requestId: newRequestId(), detectedAt: performance.now() });
  }

  async refreshHealth(): Promise<void> {
    const res = await this.deps.messaging.checkHealth();
    if (!res) {
      this.store.setState({ connection: 'offline', backend: null });
      return;
    }
    const s = res.status;
    this.store.setState({
      backend: s,
      connection: !s.online || s.status === 'down' ? 'offline' : s.status === 'degraded' ? 'degraded' : 'online',
    });
  }

  private async reportIncorrect(): Promise<void> {
    const { answer, question } = this.store.getState();
    if (!answer || !question) return;
    const res = await this.deps.messaging.sendFeedback({
      requestId: answer.requestId,
      questionHash: question.hash,
      answer: answer.answer.slice(0, 500),
      provider: answer.provider,
      reason: 'incorrect',
    });
    if (res.ok) this.store.setState({ feedbackSent: true });
  }
}
