import type {
  ExtensionSettings,
  HistoryEntry,
  LanguagePreference,
  PanelGeometry,
  PanelSize,
  SiteConfig,
  ThemePreference,
} from '@quickanswer/shared';

/**
 * Accès typé à chrome.storage.local (paramètres, historique, position du
 * panneau). Toutes les lectures sont assainies : une valeur corrompue ou
 * modifiée à la main est remplacée par la valeur par défaut.
 */
export const STORAGE_KEYS = {
  settings: 'qa_settings',
  history: 'qa_history',
  panel: 'qa_panel',
} as const;

export const DEFAULT_BACKEND_URL = 'http://localhost:3000';
export const MAX_HISTORY = 50;

export const DEFAULT_SETTINGS: ExtensionSettings = {
  enabled: true,
  theme: 'system',
  panelSize: 'comfortable',
  preferredLanguage: 'auto',
  backendUrl: DEFAULT_BACKEND_URL,
  timeoutMs: 12000,
  highlightOnPage: true,
  allowedSites: [],
};

export const PANEL_WIDTHS: Record<PanelSize, number> = {
  compact: 320,
  comfortable: 360,
  large: 420,
};

export const DEFAULT_PANEL: PanelGeometry = { x: -1, y: 20, width: null, height: null, minimized: false };

const THEMES: ThemePreference[] = ['light', 'dark', 'system'];
const SIZES: PanelSize[] = ['compact', 'comfortable', 'large'];
const LANGUAGES: LanguagePreference[] = ['auto', 'fr', 'en', 'es', 'de', 'it', 'pt'];

function pick<T>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/** Normalise une saisie d'URL ou de domaine en nom d'hôte ("quiz.example.com"). */
export function normalizeHost(input: string): string | null {
  const raw = input.trim().toLowerCase();
  if (!raw) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const host = url.hostname;
    if (!/^(?:[a-z0-9-]+\.)*[a-z0-9-]+$|^\[[0-9a-f:]+\]$/.test(host)) return null;
    return host;
  } catch {
    return null;
  }
}

/** Valide l'URL du backend : http(s) uniquement, sans chemin superflu. */
export function normalizeBackendUrl(input: string): string | null {
  try {
    const url = new URL(input.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Motifs de correspondance Chrome pour un hôte autorisé.
 * Un motif par schéma : Chrome refuse `*://hôte/*`, qui n'est inclus dans
 * aucune entrée unique de `optional_host_permissions` (`https://*\/*`, `http://*\/*`).
 */
export function originPatternsFor(host: string): string[] {
  return [`https://${host}/*`, `http://${host}/*`];
}

function sanitizeSelector(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().slice(0, 300);
  return trimmed || undefined;
}

function sanitizeSite(value: unknown): SiteConfig | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const host = typeof v.host === 'string' ? normalizeHost(v.host) : null;
  if (!host) return null;
  return {
    host,
    autoStart: v.autoStart !== false,
    questionSelector: sanitizeSelector(v.questionSelector),
    choicesSelector: sanitizeSelector(v.choicesSelector),
    addedAt: typeof v.addedAt === 'number' ? v.addedAt : Date.now(),
  };
}

export function sanitizeSettings(raw: unknown): ExtensionSettings {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const sites: SiteConfig[] = [];
  if (Array.isArray(v.allowedSites)) {
    for (const s of v.allowedSites) {
      const site = sanitizeSite(s);
      if (site && !sites.some((x) => x.host === site.host)) sites.push(site);
    }
  }
  const timeout = Number(v.timeoutMs);
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : DEFAULT_SETTINGS.enabled,
    theme: pick(v.theme, THEMES, DEFAULT_SETTINGS.theme),
    panelSize: pick(v.panelSize, SIZES, DEFAULT_SETTINGS.panelSize),
    preferredLanguage: pick(v.preferredLanguage, LANGUAGES, DEFAULT_SETTINGS.preferredLanguage),
    backendUrl:
      (typeof v.backendUrl === 'string' && normalizeBackendUrl(v.backendUrl)) || DEFAULT_SETTINGS.backendUrl,
    timeoutMs: Number.isFinite(timeout) ? Math.min(60000, Math.max(2000, Math.round(timeout))) : DEFAULT_SETTINGS.timeoutMs,
    highlightOnPage: typeof v.highlightOnPage === 'boolean' ? v.highlightOnPage : DEFAULT_SETTINGS.highlightOnPage,
    allowedSites: sites,
  };
}

export function findSiteConfig(settings: ExtensionSettings, host: string): SiteConfig | null {
  const h = host.toLowerCase();
  return settings.allowedSites.find((s) => s.host === h) ?? null;
}

function sanitizeHistory(raw: unknown): HistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (e): e is HistoryEntry =>
        !!e && typeof e === 'object' && typeof e.id === 'string' && typeof e.question === 'string' && typeof e.answer === 'string',
    )
    .slice(0, MAX_HISTORY);
}

function sanitizePanel(raw: unknown): PanelGeometry {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const num = (x: unknown, fallback: number) => (typeof x === 'number' && Number.isFinite(x) ? x : fallback);
  const dim = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? Math.round(x) : null);
  return {
    x: num(v.x, DEFAULT_PANEL.x),
    y: num(v.y, DEFAULT_PANEL.y),
    width: dim(v.width),
    height: dim(v.height),
    minimized: v.minimized === true,
  };
}

/* ------------------------------------------------------------------------- */

const area = () => chrome.storage.local;

/** Vrai si chrome.storage est encore joignable (contexte d'extension valide). */
function storageAvailable(): boolean {
  try {
    return typeof chrome !== 'undefined' && !!chrome.runtime?.id && !!chrome.storage?.onChanged;
  } catch {
    return false;
  }
}

/**
 * Abonnement à chrome.storage.onChanged protégé. Après un rechargement de
 * l'extension, l'ancien script de contenu encore présent sur la page perd
 * l'accès à l'API `chrome` : `chrome.storage` devient undefined. On évite alors
 * la TypeError non capturée (« reading 'onChanged' ») en renvoyant une
 * désinscription inerte ; le panneau se réactivera au rafraîchissement.
 */
type StorageListener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void;
function subscribeStorage(listener: StorageListener): () => void {
  if (!storageAvailable()) return () => {};
  try {
    chrome.storage.onChanged.addListener(listener);
  } catch {
    return () => {};
  }
  return () => {
    try {
      chrome.storage.onChanged.removeListener(listener);
    } catch {
      /* contexte invalidé : plus rien à désabonner */
    }
  };
}

export const storage = {
  async getSettings(): Promise<ExtensionSettings> {
    const data = await area().get(STORAGE_KEYS.settings);
    return sanitizeSettings(data[STORAGE_KEYS.settings]);
  },

  async saveSettings(patch: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
    const current = await storage.getSettings();
    const next = sanitizeSettings({ ...current, ...patch });
    await area().set({ [STORAGE_KEYS.settings]: next });
    return next;
  },

  async upsertSite(host: string, patch: Partial<Omit<SiteConfig, 'host'>> = {}): Promise<ExtensionSettings> {
    const normalized = normalizeHost(host);
    if (!normalized) throw new Error('Nom de domaine invalide.');
    const settings = await storage.getSettings();
    const existing = findSiteConfig(settings, normalized);
    const site: SiteConfig = {
      host: normalized,
      autoStart: true,
      addedAt: Date.now(),
      ...existing,
      ...patch,
    };
    const allowedSites = existing
      ? settings.allowedSites.map((s) => (s.host === normalized ? site : s))
      : [...settings.allowedSites, site];
    return storage.saveSettings({ allowedSites });
  },

  async removeSite(host: string): Promise<ExtensionSettings> {
    const settings = await storage.getSettings();
    return storage.saveSettings({ allowedSites: settings.allowedSites.filter((s) => s.host !== host) });
  },

  onSettingsChanged(callback: (settings: ExtensionSettings) => void): () => void {
    const listener: StorageListener = (changes, areaName) => {
      if (areaName === 'local' && STORAGE_KEYS.settings in changes) {
        callback(sanitizeSettings(changes[STORAGE_KEYS.settings]?.newValue));
      }
    };
    return subscribeStorage(listener);
  },

  async getHistory(): Promise<HistoryEntry[]> {
    const data = await area().get(STORAGE_KEYS.history);
    return sanitizeHistory(data[STORAGE_KEYS.history]);
  },

  async addHistory(entry: HistoryEntry): Promise<void> {
    const history = await storage.getHistory();
    const next = [entry, ...history.filter((h) => h.hash !== entry.hash)].slice(0, MAX_HISTORY);
    await area().set({ [STORAGE_KEYS.history]: next });
  },

  async clearHistory(): Promise<void> {
    await area().set({ [STORAGE_KEYS.history]: [] });
  },

  onHistoryChanged(callback: (history: HistoryEntry[]) => void): () => void {
    const listener: StorageListener = (changes, areaName) => {
      if (areaName === 'local' && STORAGE_KEYS.history in changes) {
        callback(sanitizeHistory(changes[STORAGE_KEYS.history]?.newValue));
      }
    };
    return subscribeStorage(listener);
  },

  async getPanelGeometry(): Promise<PanelGeometry> {
    const data = await area().get(STORAGE_KEYS.panel);
    return sanitizePanel(data[STORAGE_KEYS.panel]);
  },

  async savePanelGeometry(geometry: PanelGeometry): Promise<void> {
    await area().set({ [STORAGE_KEYS.panel]: sanitizePanel(geometry) });
  },
};

export type StorageService = typeof storage;
