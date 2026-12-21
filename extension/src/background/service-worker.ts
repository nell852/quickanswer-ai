/**
 * Service worker Manifest V3 de QuickAnswer AI.
 *
 * Rôles :
 *  - relayer les questions détectées vers le backend (la clé IA n'existe que
 *    côté serveur) ;
 *  - annuler les requêtes obsolètes, mettre en cache les réponses ;
 *  - (dés)enregistrer le content script selon les sites autorisés.
 *
 * Tous les écouteurs sont enregistrés de manière synchrone au chargement,
 * condition nécessaire pour que Chrome réveille le worker après son arrêt.
 */
import { storage } from '../services/storage';
import { AnswerCache } from './answer-cache';
import { createScriptSyncQueue } from './content-scripts';
import { createMessageHandler } from './message-handler';

const scheduleSync = createScriptSyncQueue(() => storage.getSettings());

const handler = createMessageHandler({
  extensionId: chrome.runtime.id,
  getSettings: () => storage.getSettings(),
  addHistory: (entry) => storage.addHistory(entry),
  syncScripts: scheduleSync,
  cache: new AnswerCache(chrome.storage.session),
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handler
    .handle(message, sender)
    .then(sendResponse)
    .catch(() => sendResponse({ ok: false, error: { code: 'NETWORK_ERROR', message: 'Erreur interne du service worker.' } }));
  // Réponse asynchrone.
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  // Aucune écriture des paramètres ici : les valeurs par défaut sont appliquées
  // à la lecture (storage.getSettings). Réécrire les paramètres à l'installation
  // pourrait écraser une modification concurrente (lecture → écriture).
  void scheduleSync();
});

chrome.runtime.onStartup.addListener(() => {
  void scheduleSync();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && 'qa_settings' in changes) void scheduleSync();
});

chrome.permissions.onAdded.addListener(() => void scheduleSync());
chrome.permissions.onRemoved.addListener(() => void scheduleSync());
