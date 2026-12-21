import { useCallback, useEffect, useState } from 'react';
import type { ExtensionSettings, SiteConfig } from '@quickanswer/shared';
import { type StorageService, storage as defaultStorage } from '../services/storage';

/**
 * Paramètres de l'extension, synchronisés en temps réel entre la popup,
 * le panneau de chaque onglet et le service worker (chrome.storage.onChanged).
 */
export function useExtensionSettings(service: StorageService = defaultStorage) {
  const [settings, setSettings] = useState<ExtensionSettings | null>(null);

  useEffect(() => {
    let alive = true;
    service.getSettings().then((s) => alive && setSettings(s));
    const off = service.onSettingsChanged((s) => alive && setSettings(s));
    return () => {
      alive = false;
      off();
    };
  }, [service]);

  const update = useCallback(
    async (patch: Partial<ExtensionSettings>) => {
      const next = await service.saveSettings(patch);
      setSettings(next);
      return next;
    },
    [service],
  );

  const updateSite = useCallback(
    async (host: string, patch: Partial<Omit<SiteConfig, 'host'>>) => {
      const next = await service.upsertSite(host, patch);
      setSettings(next);
      return next;
    },
    [service],
  );

  const removeSite = useCallback(
    async (host: string) => {
      const next = await service.removeSite(host);
      setSettings(next);
      return next;
    },
    [service],
  );

  return { settings, loading: settings === null, update, updateSite, removeSite };
}

/** Thème effectif (résout "system" via prefers-color-scheme). */
export function useResolvedTheme(preference: ExtensionSettings['theme'] | undefined): 'light' | 'dark' {
  const query = '(prefers-color-scheme: dark)';
  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(query);
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mql.addEventListener?.('change', onChange);
    return () => mql.removeEventListener?.('change', onChange);
  }, []);
  if (preference === 'dark') return 'dark';
  if (preference === 'light') return 'light';
  return systemDark ? 'dark' : 'light';
}
