import { type Bounds, FINGERPRINT_WIDTH, type GrayFrame, toGray } from './frame-analyzer';

/**
 * Capture de l'écran projeté, uniquement via les API officielles de Chrome
 * et TOUJOURS après le choix explicite de l'utilisateur dans la fenêtre de
 * partage de Chrome (fenêtre scrcpy / AirPlay, onglet ou écran entier).
 * Chrome affiche un bandeau « partage en cours » tant que la capture dure.
 *
 * 1. getDisplayMedia() : sélecteur standard de Chrome (onglets, fenêtres, écrans).
 * 2. Repli : chrome.desktopCapture, si getDisplayMedia est indisponible dans
 *    ce contexte (certaines versions de Chrome dans le panneau latéral).
 *
 * Aucune protection de capture n'est contournée : une application qui bloque
 * la capture apparaît noire, et l'extension le signale.
 */
export class CaptureCancelledError extends Error {
  constructor() {
    super('Partage annulé.');
    this.name = 'CaptureCancelledError';
  }
}

export type SurfaceKind = 'window' | 'browser' | 'monitor' | 'unknown';

export interface CaptureSource {
  stream: MediaStream;
  /** Nom de la source (titre de la fenêtre ou de l'onglet, quand Chrome le fournit). */
  label: string;
  surface: SurfaceKind;
}

export async function pickCaptureSource(): Promise<CaptureSource> {
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 10, max: 15 } },
      audio: false,
      // Options Chrome : exclure le panneau lui-même, permettre de changer de source.
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      monitorTypeSurfaces: 'include',
    } as DisplayMediaStreamOptions);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'NotAllowedError') throw new CaptureCancelledError();
    stream = await desktopCaptureFallback();
  }
  return describe(stream);
}

async function desktopCaptureFallback(): Promise<MediaStream> {
  if (!chrome.desktopCapture?.chooseDesktopMedia) throw new Error('Capture d’écran indisponible dans ce navigateur.');
  const streamId = await new Promise<string>((resolve) => {
    chrome.desktopCapture.chooseDesktopMedia(['window', 'screen', 'tab'], (id) => resolve(id));
  });
  if (!streamId) throw new CaptureCancelledError();
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: streamId, maxFrameRate: 10 },
    },
  } as unknown as MediaStreamConstraints);
}

function describe(stream: MediaStream): CaptureSource {
  const track = stream.getVideoTracks()[0];
  const settings = (track?.getSettings() ?? {}) as MediaTrackSettings & { displaySurface?: string };
  const surface = (['window', 'browser', 'monitor'] as const).find((s) => s === settings.displaySurface) ?? 'unknown';
  // Chrome donne parfois un identifiant technique au lieu d'un nom lisible.
  const raw = track?.label ?? '';
  const label = /^(web-contents-media-stream|window:|screen:)/i.test(raw) ? '' : raw;
  return { stream, label, surface };
}

export interface EncodedImage {
  mime: 'image/jpeg';
  /** base64 sans préfixe data: */
  data: string;
  width: number;
  height: number;
  /** URL locale (aperçu dans le panneau). */
  previewUrl: string;
}

export interface EncodeOptions {
  /** Plus grand côté de l'image envoyée (px). */
  maxSide: number;
  quality: number;
}

/** Taille maximale acceptée par le serveur (base64). */
const MAX_BASE64 = 1_400_000;

/**
 * Lit les images du flux capturé : miniatures pour la détection de
 * changement, et image recadrée / réduite pour le serveur.
 */
export class FrameSampler {
  private readonly video: HTMLVideoElement;
  private readonly small = document.createElement('canvas');
  private readonly big = document.createElement('canvas');

  private constructor(private readonly stream: MediaStream) {
    this.video = document.createElement('video');
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.srcObject = stream;
  }

  static async create(stream: MediaStream): Promise<FrameSampler> {
    const sampler = new FrameSampler(stream);
    await sampler.video.play();
    if (!sampler.video.videoWidth) {
      await new Promise<void>((resolve) => {
        sampler.video.addEventListener('loadedmetadata', () => resolve(), { once: true });
        setTimeout(resolve, 1500);
      });
    }
    return sampler;
  }

  get ready(): boolean {
    return this.video.videoWidth > 0 && this.video.videoHeight > 0;
  }

  /** Miniature en niveaux de gris de l'image courante (null si le flux n'a pas encore d'image). */
  sampleGray(): GrayFrame | null {
    const { videoWidth: vw, videoHeight: vh } = this.video;
    if (!vw || !vh) return null;
    const width = FINGERPRINT_WIDTH;
    const height = Math.max(8, Math.min(160, Math.round((vh / vw) * width)));
    this.small.width = width;
    this.small.height = height;
    const ctx = this.small.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(this.video, 0, 0, width, height);
    return toGray(ctx.getImageData(0, 0, width, height).data, width, height);
  }

  /** Image recadrée sur la zone utile, réduite et encodée en JPEG. */
  async encode(bounds: Bounds, options: EncodeOptions): Promise<EncodedImage | null> {
    const { videoWidth: vw, videoHeight: vh } = this.video;
    if (!vw || !vh) return null;
    const sx = Math.round(bounds.x * vw);
    const sy = Math.round(bounds.y * vh);
    const sw = Math.max(1, Math.round(bounds.width * vw));
    const sh = Math.max(1, Math.round(bounds.height * vh));
    const scale = Math.min(1, options.maxSide / Math.max(sw, sh));
    const width = Math.max(1, Math.round(sw * scale));
    const height = Math.max(1, Math.round(sh * scale));
    this.big.width = width;
    this.big.height = height;
    const ctx = this.big.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.video, sx, sy, sw, sh, 0, 0, width, height);

    let quality = options.quality;
    for (;;) {
      const blob = await new Promise<Blob | null>((resolve) => this.big.toBlob(resolve, 'image/jpeg', quality));
      if (!blob) return null;
      const dataUrl = await blobToDataUrl(blob);
      const data = dataUrl.slice(dataUrl.indexOf(',') + 1);
      if (data.length <= MAX_BASE64 || quality <= 0.5) {
        return { mime: 'image/jpeg', data, width, height, previewUrl: dataUrl };
      }
      quality -= 0.15;
    }
  }

  stop(): void {
    for (const track of this.stream.getTracks()) track.stop();
    this.video.srcObject = null;
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
