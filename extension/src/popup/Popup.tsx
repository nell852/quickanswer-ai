import { AnimatePresence, MotionConfig, motion } from 'framer-motion';
import { CheckCircle2, Frame, Globe, Loader2, PanelTopOpen, Plus, RefreshCw, ShieldCheck, Smartphone, Trash2, XCircle } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { BackendStatus } from '@quickanswer/shared';
import { SettingsPanel } from '../components/SettingsPanel';
import { StatusDot } from '../components/StatusIndicator';
import { Button, IconButton, Logo, PROVIDER_LABEL, SectionTitle, Toggle, Wordmark, cx, inputClass } from '../components/ui';
import { useHistory } from '../hooks/useAnswers';
import { useExtensionSettings, useResolvedTheme } from '../hooks/useExtensionSettings';
import { messaging } from '../services/messaging';
import { findSiteConfig, normalizeHost, originPatternsFor } from '../services/storage';

interface ActiveTab {
  id: number;
  host: string | null;
  supported: boolean;
}

type Notice = { tone: 'success' | 'error' | 'info'; text: string } | null;

async function getActiveTab(): Promise<ActiveTab | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return null;
  try {
    const url = new URL(tab.url ?? '');
    const supported = url.protocol === 'http:' || url.protocol === 'https:';
    return { id: tab.id, host: supported ? url.hostname : null, supported };
  } catch {
    return { id: tab.id, host: null, supported: false };
  }
}

/**
 * Domaines des iframes visibles de la page (quiz intégrés : LMS, H5P…).
 * Lu dans le cadre principal grâce à activeTab ; seuls les attributs `src` sont lus.
 */
async function detectFrameHosts(tabId: number, topHost: string): Promise<string[]> {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () =>
        [...document.querySelectorAll('iframe[src]')]
          .filter((f) => {
            const r = f.getBoundingClientRect();
            return r.width >= 120 && r.height >= 80;
          })
          .map((f) => (f as HTMLIFrameElement).src),
    });
    const hosts = new Set<string>();
    for (const src of (res?.result as string[] | undefined) ?? []) {
      try {
        const url = new URL(src);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== topHost) hosts.add(url.hostname);
      } catch {
        /* src invalide */
      }
    }
    return [...hosts].slice(0, 4);
  } catch {
    return []; // Page non accessible (chrome://, Web Store…).
  }
}

/** Injecte le content script dans l'onglet et ses iframes accessibles (activation explicite). */
async function injectInto(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => {
      (window as unknown as { __quickAnswerManual?: boolean }).__quickAnswerManual = true;
    },
  });
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content-script.js'] });
}

export function Popup() {
  const { settings, update, updateSite, removeSite } = useExtensionSettings();
  const { history, clearHistory } = useHistory();
  const theme = useResolvedTheme(settings?.theme);
  const [tab, setTab] = useState<ActiveTab | null>(null);
  const [health, setHealth] = useState<BackendStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [newHost, setNewHost] = useState('');
  const [frameHosts, setFrameHosts] = useState<string[]>([]);
  /** Fenêtre courante : le panneau latéral s'y ouvre (appel synchrone au clic, geste utilisateur requis). */
  const [windowId, setWindowId] = useState<number | null>(null);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    document.body.className = cx(
      'qa-popup m-0 w-[380px] bg-canvas text-zinc-900 antialiased dark:bg-night dark:text-zinc-100',
    );
  }, [theme]);

  useEffect(() => {
    chrome.windows
      ?.getCurrent()
      .then((w) => setWindowId(w.id ?? null))
      .catch(() => setWindowId(null));
  }, []);

  useEffect(() => {
    getActiveTab()
      .then(async (t) => {
        setTab(t);
        if (t?.supported && t.host) setFrameHosts(await detectFrameHosts(t.id, t.host));
      })
      .catch(() => setTab(null));
  }, []);

  const refreshHealth = useCallback(async () => {
    setChecking(true);
    const res = await messaging.checkHealth();
    setHealth(res?.status ?? null);
    setChecking(false);
  }, []);

  useEffect(() => {
    if (settings?.backendUrl) void refreshHealth();
  }, [settings?.backendUrl, refreshHealth]);

  if (!settings) {
    return (
      <div className="grid h-40 place-items-center">
        <Loader2 size={18} className="animate-spin text-zinc-400" />
      </div>
    );
  }

  const site = tab?.host ? findSiteConfig(settings, tab.host) : null;
  /** Iframes de la page dont le domaine n'est pas encore autorisé. */
  const pendingFrames = frameHosts.filter((h) => !findSiteConfig(settings, h));

  /**
   * Autorise des domaines : permission d'hôte (geste utilisateur, une seule
   * demande pour la page et ses iframes) puis enregistrement et injection.
   */
  const authorize = async (hosts: string[], success: string) => {
    if (!tab || hosts.length === 0) return;
    setBusy(true);
    setNotice(null);
    try {
      // Doit être le premier appel asynchrone du clic (geste utilisateur requis).
      const granted = await chrome.permissions.request({ origins: hosts.flatMap(originPatternsFor) });
      if (!granted) {
        setNotice({ tone: 'error', text: 'Permission refusée : QuickAnswer AI ne peut pas lire ce site.' });
        return;
      }
      for (const host of hosts) await updateSite(host, {});
      if (!settings.enabled) await update({ enabled: true });
      await messaging.syncScripts();
      await injectInto(tab.id);
      setNotice({ tone: 'success', text: success });
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : 'Activation impossible.' });
    } finally {
      setBusy(false);
    }
  };

  const authorizeCurrent = () =>
    tab?.host
      ? authorize(
          [tab.host, ...pendingFrames],
          pendingFrames.length
            ? `QuickAnswer AI surveille désormais ${tab.host} et son contenu intégré.`
            : `QuickAnswer AI surveille désormais ${tab.host}.`,
        )
      : Promise.resolve();

  const authorizeFrames = () => authorize(pendingFrames, 'Contenu intégré autorisé : ses questions apparaîtront dans le panneau.');

  /** Mode « écran projeté » : ouvre le panneau latéral de Chrome. */
  const openScreenMode = () => {
    if (windowId === null || !chrome.sidePanel?.open) {
      setNotice({ tone: 'error', text: 'Panneau latéral indisponible : Chrome 116 ou plus récent est requis.' });
      return;
    }
    chrome.sidePanel
      .open({ windowId })
      .then(() => window.close())
      .catch(() => setNotice({ tone: 'error', text: 'Impossible d’ouvrir le panneau latéral.' }));
  };

  const showPanel = async () => {
    if (!tab) return;
    const shown = await messaging.sendToTab(tab.id, { type: 'QA_SHOW_PANEL' });
    if (!shown) {
      try {
        await injectInto(tab.id);
      } catch {
        setNotice({ tone: 'error', text: 'Rechargez la page puis réessayez.' });
        return;
      }
    }
    window.close();
  };

  const revoke = async (host: string) => {
    await removeSite(host);
    // Les permissions déclarées dans le manifest (localhost) ne peuvent pas être retirées.
    for (const origin of originPatternsFor(host)) await chrome.permissions.remove({ origins: [origin] }).catch(() => false);
    await messaging.syncScripts();
    if (host === tab?.host) setNotice({ tone: 'info', text: 'Site retiré. Rechargez la page pour fermer le panneau.' });
  };

  const addHost = async () => {
    const host = normalizeHost(newHost);
    if (!host) {
      setNotice({ tone: 'error', text: 'Domaine invalide (ex. quiz.exemple.com).' });
      return;
    }
    const granted = await chrome.permissions.request({ origins: originPatternsFor(host) });
    if (!granted) {
      setNotice({ tone: 'error', text: 'Permission refusée.' });
      return;
    }
    await updateSite(host, {});
    await messaging.syncScripts();
    setNewHost('');
    setNotice({ tone: 'success', text: `${host} ajouté. Ouvrez (ou rechargez) le site.` });
  };

  const backendTone = !health
    ? 'neutral'
    : !health.online || health.status === 'down'
      ? 'danger'
      : health.status === 'degraded'
        ? 'warning'
        : 'success';
  const backendLabel = !health
    ? 'Vérification…'
    : !health.online
      ? 'Serveur injoignable'
      : health.status === 'down'
        ? 'Aucun fournisseur IA disponible'
        : health.status === 'degraded'
          ? 'Connecté — un fournisseur en pause'
          : 'Connecté';

  return (
    <MotionConfig reducedMotion="user">
      <div className="flex flex-col" data-testid="qa-popup">
        {/* En-tête */}
        <header className="flex items-center gap-2.5 border-b border-zinc-900/[0.06] bg-white px-4 py-3 dark:border-white/[0.06] dark:bg-night-raised">
          <Logo size={28} />
          <div className="min-w-0 flex-1">
            <Wordmark />
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400">v{__APP_VERSION__} · réponses IA automatiques</div>
          </div>
          <Toggle checked={settings.enabled} label="Activer QuickAnswer AI" onChange={(v) => void update({ enabled: v })} />
        </header>

        <main className="space-y-3 p-3">
          {/* Site courant */}
          <section className="rounded-xl border border-zinc-900/[0.06] bg-white p-3.5 shadow-soft dark:border-white/[0.06] dark:bg-night-raised">
            <div className="flex items-center gap-2.5">
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-zinc-900/[0.04] text-zinc-500 dark:bg-white/[0.05] dark:text-zinc-400">
                <Globe size={15} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-semibold">{tab?.host ?? 'Page non compatible'}</div>
                <div className="flex items-center gap-1.5 text-[11.5px] text-zinc-500 dark:text-zinc-400">
                  <StatusDot tone={site ? (settings.enabled ? 'success' : 'neutral') : 'neutral'} />
                  {!tab?.supported
                    ? 'Seules les pages http(s) sont prises en charge'
                    : site
                      ? settings.enabled
                        ? 'Site autorisé — surveillance active'
                        : 'Site autorisé — extension désactivée'
                      : 'Site non autorisé'}
                </div>
              </div>
            </div>

            {tab?.supported && (
              <div className="mt-3 flex gap-2">
                {site ? (
                  <>
                    <Button variant="primary" className="flex-1" onClick={() => void showPanel()} disabled={!settings.enabled}>
                      <PanelTopOpen size={13} />
                      Afficher le panneau
                    </Button>
                    <Button variant="ghost" onClick={() => void revoke(site.host)} title="Retirer ce site">
                      <Trash2 size={13} />
                    </Button>
                  </>
                ) : (
                  <Button variant="primary" className="flex-1" onClick={() => void authorizeCurrent()} disabled={busy}>
                    {busy ? <Loader2 size={13} className="animate-spin" /> : <ShieldCheck size={13} />}
                    Autoriser et activer sur ce site
                  </Button>
                )}
              </div>
            )}

            {tab?.supported && pendingFrames.length > 0 && (
              <div
                className="mt-2.5 flex items-center gap-2 rounded-lg bg-zinc-900/[0.035] px-2.5 py-2 text-[11.5px] leading-snug text-zinc-600 dark:bg-white/[0.04] dark:text-zinc-400"
                data-testid="qa-frame-hosts"
              >
                <Frame size={13} className="shrink-0" />
                <span className="min-w-0 flex-1">
                  {site ? 'Quiz intégré non autorisé : ' : 'Inclut le contenu intégré : '}
                  <span className="font-medium text-zinc-800 dark:text-zinc-200">{pendingFrames.join(', ')}</span>
                </span>
                {site && (
                  <Button className="h-7 shrink-0" onClick={() => void authorizeFrames()} disabled={busy || !settings.enabled}>
                    Autoriser
                  </Button>
                )}
              </div>
            )}

            <AnimatePresence>
              {notice && (
                <motion.p
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  className={cx(
                    'mt-2.5 flex items-start gap-1.5 text-[11.5px] leading-snug',
                    notice.tone === 'success' && 'text-emerald-700 dark:text-emerald-400',
                    notice.tone === 'error' && 'text-red-600 dark:text-red-400',
                    notice.tone === 'info' && 'text-zinc-600 dark:text-zinc-400',
                  )}
                >
                  {notice.tone === 'success' ? <CheckCircle2 size={13} className="mt-px shrink-0" /> : notice.tone === 'error' ? <XCircle size={13} className="mt-px shrink-0" /> : null}
                  {notice.text}
                </motion.p>
              )}
            </AnimatePresence>
          </section>

          {/* Mode écran projeté (téléphone) */}
          <section className="rounded-xl border border-zinc-900/[0.06] bg-white p-3.5 shadow-soft dark:border-white/[0.06] dark:bg-night-raised">
            <div className="flex items-center gap-2.5">
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-zinc-900/[0.04] text-zinc-500 dark:bg-white/[0.05] dark:text-zinc-400">
                <Smartphone size={15} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold">Téléphone projeté</div>
                <div className="text-[11.5px] text-zinc-500 dark:text-zinc-400">Quiz d’une application iPhone ou Android affiché sur le PC</div>
              </div>
            </div>
            <Button variant="secondary" className="mt-3 w-full" onClick={openScreenMode} data-testid="qa-open-screen-mode">
              Ouvrir le mode écran projeté
            </Button>
          </section>

          {/* Serveur & fournisseurs IA */}
          <section className="rounded-xl border border-zinc-900/[0.06] bg-white p-3.5 shadow-soft dark:border-white/[0.06] dark:bg-night-raised">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <StatusDot tone={backendTone} pulse={backendTone === 'success'} />
                <span className="text-[12.5px] font-semibold" data-testid="qa-backend-status">{backendLabel}</span>
              </div>
              <IconButton label="Tester la connexion" onClick={() => void refreshHealth()}>
                <RefreshCw size={13} className={cx(checking && 'animate-spin')} />
              </IconButton>
            </div>
            <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
              {settings.backendUrl}
              {health?.latencyMs != null && <span className="font-sans"> · {health.latencyMs} ms</span>}
            </div>
            {health?.online && (
              <ul className="mt-2.5 space-y-1">
                {health.providers.map((p) => (
                  <li key={p.name} className="flex items-center justify-between text-[12px]">
                    <span className="flex items-center gap-1.5">
                      <StatusDot tone={!p.configured ? 'neutral' : p.available ? 'success' : 'warning'} />
                      <span className="font-medium">{PROVIDER_LABEL[p.name]}</span>
                      <span className="truncate text-zinc-500 dark:text-zinc-400">{p.model}</span>
                    </span>
                    <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                      {!p.configured
                        ? 'Non configuré'
                        : p.available
                          ? 'Disponible'
                          : `En pause${p.cooldownUntil ? ` (${Math.max(1, Math.ceil((p.cooldownUntil - Date.now()) / 1000))} s)` : ''}`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {health && !health.online && (
              <p className="mt-2 text-[11.5px] leading-snug text-zinc-500 dark:text-zinc-400">
                Démarrez le backend : <code className="font-mono">npm run dev</code> dans le dossier du projet.
              </p>
            )}
          </section>

          {/* Paramètres */}
          <section className="rounded-xl border border-zinc-900/[0.06] bg-white p-3.5 shadow-soft dark:border-white/[0.06] dark:bg-night-raised">
            <SettingsPanel
              variant="popup"
              settings={settings}
              onUpdate={update}
              site={site}
              onUpdateSite={site ? (patch) => updateSite(site.host, patch) : undefined}
              onClearHistory={() => void clearHistory()}
              historyCount={history.length}
            />
          </section>

          {/* Sites autorisés */}
          <section className="rounded-xl border border-zinc-900/[0.06] bg-white p-3.5 shadow-soft dark:border-white/[0.06] dark:bg-night-raised">
            <SectionTitle>Sites autorisés</SectionTitle>
            {settings.allowedSites.length === 0 ? (
              <p className="py-1 text-[12px] text-zinc-500 dark:text-zinc-400">
                Aucun site. QuickAnswer AI ne lit aucune page tant que vous n'en autorisez pas une.
              </p>
            ) : (
              <ul className="divide-y divide-zinc-900/[0.05] dark:divide-white/[0.06]">
                {settings.allowedSites.map((s) => (
                  <li key={s.host} className="flex items-center gap-2 py-1.5">
                    <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{s.host}</span>
                    {(s.questionSelector || s.choicesSelector) && (
                      <span className="rounded bg-zinc-900/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-zinc-500 dark:bg-white/[0.06]">CSS</span>
                    )}
                    <Toggle checked={s.autoStart} label={`Démarrage automatique sur ${s.host}`} onChange={(v) => void updateSite(s.host, { autoStart: v })} />
                    <IconButton label={`Retirer ${s.host}`} onClick={() => void revoke(s.host)}>
                      <Trash2 size={13} />
                    </IconButton>
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-2 flex gap-1.5">
              <input
                className={inputClass}
                placeholder="quiz.exemple.com"
                value={newHost}
                spellCheck={false}
                aria-label="Ajouter un domaine"
                onChange={(e) => setNewHost(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void addHost()}
              />
              <Button className="h-8 shrink-0" onClick={() => void addHost()}>
                <Plus size={13} />
                Ajouter
              </Button>
            </div>
          </section>

          <p className="px-1 pb-1 text-center text-[10.5px] leading-snug text-zinc-400 dark:text-zinc-500">
            QuickAnswer AI affiche des réponses ; il ne clique ni ne valide jamais rien à votre place.
            Respectez le règlement des sites que vous utilisez.
          </p>
        </main>
      </div>
    </MotionConfig>
  );
}
