import type { ScreenResult } from '@quickanswer/shared';
import { DEFAULT_SCREEN_SETTINGS, type ScreenSettings } from './session';

/** Réglages et historique du mode « écran projeté » (stockage local du navigateur uniquement). */
const KEYS = { settings: 'qa_screen_settings', history: 'qa_screen_history' } as const;
export const MAX_SCREEN_HISTORY = 30;

export interface ScreenHistoryItem {
  id: string;
  at: number;
  question: string;
  options: Record<string, string>;
  answer: string;
  answerText: string;
  explanation: string;
  confidence: number;
  provider: ScreenResult['provider'];
  /** Écran stabilisé → réponse affichée (ms). */
  totalMs: number;
  /** Origine : capture d'écran ou saisie manuelle. */
  source: 'screen' | 'manual';
}

export function sanitizeScreenSettings(raw: unknown): ScreenSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<ScreenSettings>;
  return {
    fps: r.fps === 2 || r.fps === 4 || r.fps === 6 ? r.fps : DEFAULT_SCREEN_SETTINGS.fps,
    sensitivity: r.sensitivity === 'low' || r.sensitivity === 'normal' || r.sensitivity === 'high' ? r.sensitivity : DEFAULT_SCREEN_SETTINGS.sensitivity,
    quality: r.quality === 'standard' || r.quality === 'high' ? r.quality : DEFAULT_SCREEN_SETTINGS.quality,
  };
}

export const screenStorage = {
  async getSettings(): Promise<ScreenSettings> {
    const data = await chrome.storage.local.get(KEYS.settings);
    return sanitizeScreenSettings(data[KEYS.settings]);
  },
  async saveSettings(settings: ScreenSettings): Promise<void> {
    await chrome.storage.local.set({ [KEYS.settings]: sanitizeScreenSettings(settings) });
  },
  async getHistory(): Promise<ScreenHistoryItem[]> {
    const data = await chrome.storage.local.get(KEYS.history);
    const list = data[KEYS.history];
    return Array.isArray(list) ? (list as ScreenHistoryItem[]).slice(0, MAX_SCREEN_HISTORY) : [];
  },
  async addHistory(item: ScreenHistoryItem): Promise<ScreenHistoryItem[]> {
    const next = [item, ...(await screenStorage.getHistory())].slice(0, MAX_SCREEN_HISTORY);
    await chrome.storage.local.set({ [KEYS.history]: next });
    return next;
  },
  async clearHistory(): Promise<void> {
    await chrome.storage.local.remove(KEYS.history);
  },
};

/** Temps moyen (ms) des réponses de l'historique, null si vide. */
export function averageMs(items: Array<{ totalMs: number }>): number | null {
  if (!items.length) return null;
  return Math.round(items.reduce((sum, i) => sum + i.totalMs, 0) / items.length);
}
