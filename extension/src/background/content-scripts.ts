import type { ExtensionSettings } from '@quickanswer/shared';
import { originPatternsFor } from '../services/storage';

/**
 * Enregistrement dynamique du content script UNIQUEMENT sur les sites que
 * l'utilisateur a explicitement autorisés (permissions d'hôte optionnelles).
 * Aucune surveillance générale de tous les sites.
 */
export const CONTENT_SCRIPT_ID = 'quickanswer-content';
export const CONTENT_SCRIPT_FILE = 'content-script.js';

/** Motifs de correspondance réellement accordés pour un hôte. */
async function grantedPatterns(host: string): Promise<string[]> {
  const out: string[] = [];
  for (const pattern of originPatternsFor(host)) {
    if (await chrome.permissions.contains({ origins: [pattern] }).catch(() => false)) out.push(pattern);
  }
  return out;
}

export async function syncContentScripts(settings: ExtensionSettings): Promise<string[]> {
  const matches: string[] = [];
  if (settings.enabled) {
    for (const site of settings.allowedSites) matches.push(...(await grantedPatterns(site.host)));
  }

  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [CONTENT_SCRIPT_ID] });
  if (matches.length === 0) {
    if (existing.length > 0) await chrome.scripting.unregisterContentScripts({ ids: [CONTENT_SCRIPT_ID] });
    return [];
  }

  const script: chrome.scripting.RegisteredContentScript = {
    id: CONTENT_SCRIPT_ID,
    js: [CONTENT_SCRIPT_FILE],
    matches,
    runAt: 'document_idle',
    // Iframes comprises : les quiz intégrés (LMS, H5P…) sont détectés aussi.
    allFrames: true,
    persistAcrossSessions: true,
  };
  if (existing.length > 0) await chrome.scripting.updateContentScripts([script]);
  else await chrome.scripting.registerContentScripts([script]);
  return matches;
}

/** Sérialise les synchronisations (évite "Duplicate script ID"). */
export function createScriptSyncQueue(getSettings: () => Promise<ExtensionSettings>) {
  let chain: Promise<unknown> = Promise.resolve();
  return function scheduleSync(): Promise<string[]> {
    const run = chain.then(async () => syncContentScripts(await getSettings()));
    chain = run.catch((err) => {
      console.warn('[QuickAnswer] Synchronisation des content scripts impossible :', err);
    });
    return run;
  };
}
