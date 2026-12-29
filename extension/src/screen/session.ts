import type { ScreenResult } from '@quickanswer/shared';
import type { EncodeOptions, EncodedImage } from './capture';
import {
  ChangeDetector,
  type GrayFrame,
  type Sensitivity,
  SENSITIVITY_PRESETS,
  canonicalQuestion,
} from './frame-analyzer';

/** Source d'images (FrameSampler en vrai, double en test). Le recadrage sur le téléphone est géré par la source. */
export interface FrameSource {
  sampleGray(): GrayFrame | null;
  encode(options: EncodeOptions): Promise<EncodedImage | null>;
}

export type ScreenQuality = 'standard' | 'high';

export interface ScreenSettings {
  /** Images analysées par seconde (détection de changement, en local). */
  fps: 2 | 4 | 6;
  sensitivity: Sensitivity;
  /** standard : 1280 px max ; high : 1600 px (petits textes, écran entier). */
  quality: ScreenQuality;
}

export const DEFAULT_SCREEN_SETTINGS: ScreenSettings = { fps: 6, sensitivity: 'normal', quality: 'standard' };

export const QUALITY_PRESETS: Record<ScreenQuality, EncodeOptions> = {
  standard: { maxSide: 1280, quality: 0.82 },
  high: { maxSide: 1600, quality: 0.88 },
};

export type WatchState = 'watching' | 'moving' | 'black' | 'analyzing';

export type SessionEvent =
  | { type: 'state'; state: WatchState }
  | {
      type: 'result';
      result: ScreenResult;
      /** Délai entre l'écran stabilisé et la réponse affichée (ms). */
      totalMs: number;
      /** Aperçu (data: URL) de l'image envoyée. */
      preview: string;
      imageBytes: number;
    }
  /** La même question a été relue (réponse dévoilée, minuteur…) : affichage inchangé. */
  | { type: 'same' }
  | { type: 'error'; message: string };

export type SendScreen = (image: EncodedImage, signal: AbortSignal) => Promise<ScreenResult>;

/** Écran noir pendant au moins ce délai avant de le signaler (simple transition sinon). */
const BLACK_NOTICE_MS = 1200;
/**
 * Relecture de secours quand un écran stable est jugé illisible ou « sans
 * question » : souvent une animation de transition ou un recadrage trop serré
 * qui a masqué la question. On relit l'écran (image entière, haute qualité)
 * plutôt que d'abandonner en silence. Nombre total de lectures par écran :
 */
const MAX_ATTEMPTS: Record<'unreadable' | 'no_question', number> = {
  unreadable: 3,
  no_question: 2,
};
/** Délai avant une relecture : laisse une éventuelle animation se terminer. */
const RETRY_DELAY_MS = 450;
/**
 * Même question (même texte) relue dans ce délai : réponse déjà affichée, on ne
 * la renvoie pas. Fenêtre glissante : tant que la question reste à l'écran, elle
 * reste considérée comme déjà vue.
 */
const REPEAT_WINDOW_MS = 15_000;

/**
 * Surveillance de l'écran projeté : échantillonne le flux, détecte les
 * nouveaux écrans stables et n'envoie au serveur que ceux-là. Une requête
 * en cours est annulée dès qu'un nouvel écran arrive (question suivante).
 */
export class ScreenSession {
  private readonly detector: ChangeDetector;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight: AbortController | null = null;
  /** Relecture de secours programmée (écran précédent illisible / sans question). */
  private pendingRetry: { controller: AbortController; committedAt: number; attempt: number; dueAt: number } | null = null;
  private state: WatchState | null = null;
  private blackSince: number | null = null;
  /** Questions récemment répondues (clé = texte normalisé) → horodatage, pour l'anti-doublon. */
  private readonly recentAnswers = new Map<string, number>();
  private sampling = false;

  constructor(
    private readonly source: FrameSource,
    private readonly send: SendScreen,
    private readonly emit: (event: SessionEvent) => void,
    private settings: ScreenSettings = DEFAULT_SCREEN_SETTINGS,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.detector = new ChangeDetector(SENSITIVITY_PRESETS[settings.sensitivity]);
  }

  get running(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.timer) return;
    this.setState('watching');
    this.timer = setInterval(() => void this.tick(), Math.round(1000 / this.settings.fps));
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.pendingRetry = null;
    this.inflight?.abort();
    this.inflight = null;
    this.detector.reset();
    this.recentAnswers.clear();
    this.state = null;
  }

  updateSettings(settings: ScreenSettings): void {
    const restart = this.timer !== null && settings.fps !== this.settings.fps;
    this.settings = settings;
    this.detector.setOptions(SENSITIVITY_PRESETS[settings.sensitivity]);
    if (restart && this.timer) {
      clearInterval(this.timer);
      this.timer = setInterval(() => void this.tick(), Math.round(1000 / settings.fps));
    }
  }

  /** Un échantillon : appelée à intervalle régulier (publique pour les tests). */
  async tick(): Promise<void> {
    if (this.sampling) return;
    this.sampling = true;
    try {
      const frame = this.source.sampleGray();
      if (!frame) return;
      const now = this.now();
      const verdict = this.detector.push(frame, now);

      if (verdict === 'black') {
        this.blackSince ??= now;
        if (now - this.blackSince >= BLACK_NOTICE_MS) this.setState('black');
        return;
      }
      this.blackSince = null;
      if (verdict === 'moving') {
        if (!this.inflight) this.setState('moving');
        return;
      }
      if (verdict !== 'commit') {
        // Écran stable : déclenche une relecture de secours arrivée à échéance
        // (lecture précédente illisible / sans question), sinon simple attente.
        if (this.pendingRetry && now >= this.pendingRetry.dueAt) {
          const r = this.pendingRetry;
          this.pendingRetry = null;
          if (!r.controller.signal.aborted) await this.attempt(r.controller, r.committedAt, r.attempt);
        } else if (!this.inflight) {
          this.setState('watching');
        }
        return;
      }
      await this.analyze(now);
    } finally {
      this.sampling = false;
    }
  }

  private async analyze(committedAt: number): Promise<void> {
    this.inflight?.abort();
    this.pendingRetry = null;
    const controller = new AbortController();
    this.inflight = controller;
    this.setState('analyzing');
    await this.attempt(controller, committedAt, 0);
  }

  /**
   * Une lecture de l'écran. La relance (attempt > 0) envoie l'image entière en
   * haute qualité : si le recadrage automatique avait masqué la question, elle
   * est cette fois présente à coup sûr.
   */
  private async attempt(controller: AbortController, committedAt: number, attempt: number): Promise<void> {
    const options: EncodeOptions = attempt === 0 ? QUALITY_PRESETS[this.settings.quality] : { ...QUALITY_PRESETS.high, full: true };
    const image = await this.source.encode(options);
    if (!image || controller.signal.aborted) {
      if (this.inflight === controller) this.inflight = null;
      return;
    }
    // L'envoi ne bloque pas l'échantillonnage : un nouvel écran peut l'annuler.
    void this.send(image, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        const max = MAX_ATTEMPTS[result.status as 'unreadable' | 'no_question'];
        if (max !== undefined && attempt + 1 < max) {
          // Écran illisible ou sans question : on programme une relecture (image
          // entière) après un court délai, en restant « Analyse… » plutôt que de
          // retomber en silence sur « en attente ». Le contrôleur est conservé :
          // un nouvel écran annule aussi la relecture.
          this.pendingRetry = { controller, committedAt, attempt: attempt + 1, dueAt: this.now() + RETRY_DELAY_MS };
          return;
        }
        this.inflight = null;
        this.handleResult(result, image, committedAt);
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        this.inflight = null;
        this.setState('watching');
        this.emit({ type: 'error', message: err instanceof Error ? err.message : 'Erreur inconnue.' });
      },
    );
  }

  private handleResult(result: ScreenResult, image: EncodedImage, committedAt: number): void {
    this.setState('watching');
    if (result.status === 'answered') {
      // Déduplication par TEXTE de question uniquement : l'ordre des propositions
      // (donc la lettre A/B/C/D) peut varier d'une lecture à l'autre, on ne s'y fie pas.
      const key = canonicalQuestion(result.question);
      const now = this.now();
      for (const [k, t] of this.recentAnswers) {
        if (now - t > REPEAT_WINDOW_MS) this.recentAnswers.delete(k);
      }
      const alreadySeen = this.recentAnswers.has(key);
      this.recentAnswers.set(key, now); // fenêtre glissante : rafraîchie à chaque vue
      if (alreadySeen) {
        this.emit({ type: 'same' });
        return;
      }
    }
    this.emit({
      type: 'result',
      result,
      totalMs: Math.round(this.now() - committedAt),
      preview: image.previewUrl,
      imageBytes: Math.round((image.data.length * 3) / 4),
    });
  }

  private setState(state: WatchState): void {
    if (state === this.state) return;
    this.state = state;
    this.emit({ type: 'state', state });
  }
}
