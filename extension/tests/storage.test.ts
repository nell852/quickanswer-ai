import { describe, expect, it, vi } from 'vitest';
import type { HistoryEntry } from '@quickanswer/shared';
import {
  DEFAULT_SETTINGS,
  MAX_HISTORY,
  STORAGE_KEYS,
  normalizeBackendUrl,
  normalizeHost,
  sanitizeSettings,
  storage,
} from '../src/services/storage';

const entry = (i: number): HistoryEntry => ({
  id: `id${i}`,
  hash: `hash${i}`,
  question: `Question ${i} ?`,
  choices: [],
  answer: `Réponse ${i}`,
  confidence: 0.9,
  status: 'success',
  provider: 'groq',
  latencyMs: 100,
  host: 'quiz.example.com',
  at: i,
});

describe('13. Persistance des paramètres', () => {
  it('renvoie les valeurs par défaut au premier lancement', async () => {
    expect(await storage.getSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('enregistre et relit les paramètres (chrome.storage.local)', async () => {
    await storage.saveSettings({ theme: 'dark', panelSize: 'large', preferredLanguage: 'en', timeoutMs: 8000 });
    const raw = await chrome.storage.local.get(STORAGE_KEYS.settings);
    expect(raw[STORAGE_KEYS.settings]).toMatchObject({ theme: 'dark', panelSize: 'large' });
    expect(await storage.getSettings()).toMatchObject({
      theme: 'dark',
      panelSize: 'large',
      preferredLanguage: 'en',
      timeoutMs: 8000,
    });
  });

  it('notifie les autres contextes (popup, onglets) des changements', async () => {
    const listener = vi.fn();
    const off = storage.onSettingsChanged(listener);
    await storage.saveSettings({ theme: 'light' });
    off();
    await storage.saveSettings({ theme: 'dark' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]![0].theme).toBe('light');
  });

  it('contexte invalidé (extension rechargée) : abonnement inerte, aucune TypeError', () => {
    // Simule la perte d'accès à l'API chrome dans un ancien script de contenu :
    // chrome.runtime.id devient undefined après rechargement de l'extension.
    const realId = chrome.runtime.id;
    try {
      (chrome.runtime as { id?: string }).id = undefined;
      const listener = vi.fn();
      let off: (() => void) | undefined;
      expect(() => {
        off = storage.onSettingsChanged(listener);
      }).not.toThrow();
      expect(() => off?.()).not.toThrow();
      expect(listener).not.toHaveBeenCalled();
    } finally {
      (chrome.runtime as { id?: string }).id = realId;
    }
  });

  it('assainit des valeurs corrompues', () => {
    const s = sanitizeSettings({
      enabled: 'oui',
      theme: 'violet',
      panelSize: 'xxl',
      backendUrl: 'javascript:alert(1)',
      timeoutMs: 999999,
      allowedSites: [{ host: 'Quiz.Example.com' }, { host: 'quiz.example.com' }, { host: '' }, 42],
    });
    expect(s).toMatchObject({
      enabled: true,
      theme: 'system',
      panelSize: 'comfortable',
      backendUrl: 'http://localhost:3000',
      timeoutMs: 60000,
    });
    expect(s.allowedSites.map((x) => x.host)).toEqual(['quiz.example.com']);
  });

  it('gère la liste des sites autorisés et leurs sélecteurs', async () => {
    await storage.upsertSite('https://Quiz.Example.com/partie/42');
    await storage.upsertSite('quiz.example.com', { questionSelector: '.q', autoStart: false });
    let s = await storage.getSettings();
    expect(s.allowedSites).toHaveLength(1);
    expect(s.allowedSites[0]).toMatchObject({ host: 'quiz.example.com', questionSelector: '.q', autoStart: false });
    s = await storage.removeSite('quiz.example.com');
    expect(s.allowedSites).toEqual([]);
    await expect(storage.upsertSite('not a host!')).rejects.toThrow();
  });

  it('limite l’historique et efface sur demande', async () => {
    for (let i = 0; i < MAX_HISTORY + 5; i++) await storage.addHistory(entry(i));
    const history = await storage.getHistory();
    expect(history).toHaveLength(MAX_HISTORY);
    expect(history[0]!.id).toBe(`id${MAX_HISTORY + 4}`);
    await storage.clearHistory();
    expect(await storage.getHistory()).toEqual([]);
  });

  it('persiste la position et la taille du panneau', async () => {
    await storage.savePanelGeometry({ x: 100, y: 50, width: 400, height: 300, minimized: true });
    expect(await storage.getPanelGeometry()).toEqual({ x: 100, y: 50, width: 400, height: 300, minimized: true });
  });

  it('normalise domaines et URL de backend', () => {
    expect(normalizeHost('https://www.Example.org/path?q=1')).toBe('www.example.org');
    expect(normalizeHost('localhost:3000')).toBe('localhost');
    expect(normalizeHost('ftp://example.org')).toBeNull();
    expect(normalizeBackendUrl('http://localhost:3000/api/')).toBe('http://localhost:3000');
    expect(normalizeBackendUrl('https://user:pass@api.example.com')).toBeNull();
  });
});
