import { MotionConfig } from 'framer-motion';
import {
  AlertTriangle,
  AppWindow,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Keyboard,
  Loader2,
  Monitor,
  MonitorOff,
  Play,
  Settings2,
  Smartphone,
  Square,
  Trash2,
} from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import type { BackendStatus, ScreenResult } from '@quickanswer/shared';
import { StatusDot } from '../components/StatusIndicator';
import { Button, Logo, PROVIDER_LABEL, Row, Segmented, Wordmark, cx, formatLatency, formatRelative } from '../components/ui';
import { useExtensionSettings, useResolvedTheme } from '../hooks/useExtensionSettings';
import { ApiClientError, checkHealth, requestAnswer, requestScreen } from '../services/api-client';
import { CaptureCancelledError, type CaptureSource, FrameSampler, type SurfaceKind, pickCaptureSource } from '../screen/capture';
import { type ScreenHistoryItem, averageMs, screenStorage } from '../screen/screen-storage';
import { DEFAULT_SCREEN_SETTINGS, type ScreenSettings, ScreenSession, type WatchState } from '../screen/session';
import { parseManualEntry } from './manual-entry';

const LETTERS = 'ABCDEFGHIJ';

/** Ce que la carte de résultat affiche (capture d'écran ou saisie manuelle). */
interface ResultView {
  at: number;
  source: 'screen' | 'manual';
  status: ScreenResult['status'];
  question: string;
  choices: string[];
  correct: number[];
  answer: string;
  answerText: string;
  explanation: string;
  confidence: number;
  answerStatus: ScreenResult['answerStatus'];
  provider: ScreenResult['provider'];
  model: string;
  totalMs: number;
  serverMs: number;
  cached: boolean;
  preview?: string;
}

const SURFACE_LABEL: Record<SurfaceKind, string> = {
  window: 'Fenêtre',
  browser: 'Onglet Chrome',
  monitor: 'Écran entier',
  unknown: 'Source partagée',
};

const STATE_META: Record<WatchState, { label: string; tone: 'success' | 'warning' | 'accent' | 'danger' }> = {
  watching: { label: 'Surveillance active — en attente d’une nouvelle question', tone: 'success' },
  moving: { label: 'L’écran bouge… lecture dès qu’il est stable', tone: 'accent' },
  analyzing: { label: 'Analyse de la question…', tone: 'accent' },
  black: { label: 'Écran noir', tone: 'danger' },
};

function newRequestId(): string {
  return `scr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function toHistory(view: ResultView): ScreenHistoryItem {
  return {
    id: newRequestId(),
    at: view.at,
    question: view.question,
    options: Object.fromEntries(view.choices.map((c, i) => [LETTERS[i]!, c])),
    answer: view.answer,
    answerText: view.answerText,
    explanation: view.explanation,
    confidence: view.confidence,
    provider: view.provider,
    totalMs: view.totalMs,
    source: view.source,
  };
}

export function SidePanel() {
  const { settings } = useExtensionSettings();
  const theme = useResolvedTheme(settings?.theme);
  const [screenSettings, setScreenSettings] = useState<ScreenSettings>(DEFAULT_SCREEN_SETTINGS);
  const [health, setHealth] = useState<BackendStatus | null>(null);
  const [source, setSource] = useState<Omit<CaptureSource, 'stream'> | null>(null);
  const [starting, setStarting] = useState(false);
  const [watch, setWatch] = useState<WatchState | null>(null);
  const [view, setView] = useState<ResultView | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [history, setHistory] = useState<ScreenHistoryItem[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [manualText, setManualText] = useState('');
  const [manualBusy, setManualBusy] = useState(false);
  const sessionRef = useRef<ScreenSession | null>(null);
  const samplerRef = useRef<FrameSampler | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    document.body.className = 'qa-popup m-0 min-h-screen bg-canvas text-zinc-900 antialiased dark:bg-night dark:text-zinc-100';
  }, [theme]);

  useEffect(() => {
    void screenStorage.getSettings().then(setScreenSettings);
    void screenStorage.getHistory().then(setHistory);
  }, []);

  // Statut du serveur local : au démarrage puis toutes les 15 s.
  useEffect(() => {
    if (!settings?.backendUrl) return;
    let alive = true;
    const refresh = () => checkHealth(settings.backendUrl).then((h) => alive && setHealth(h));
    void refresh();
    const timer = setInterval(refresh, 15_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [settings?.backendUrl]);

  const record = useCallback((next: ResultView) => {
    setView(next);
    setWaiting(false);
    if (next.status === 'answered') void screenStorage.addHistory(toHistory(next)).then(setHistory);
  }, []);

  const stop = useCallback(() => {
    sessionRef.current?.stop();
    sessionRef.current = null;
    samplerRef.current?.stop();
    samplerRef.current = null;
    setSource(null);
    setWatch(null);
  }, []);

  useEffect(() => stop, [stop]);

  const start = useCallback(async () => {
    if (!settingsRef.current) return;
    setNotice(null);
    setStarting(true);
    try {
      const picked = await pickCaptureSource();
      const sampler = await FrameSampler.create(picked.stream);
      samplerRef.current = sampler;
      // « Arrêter le partage » dans le bandeau de Chrome : fin de la surveillance.
      picked.stream.getVideoTracks()[0]?.addEventListener('ended', () => stop(), { once: true });

      const session = new ScreenSession(
        sampler,
        (image, signal) => {
          const s = settingsRef.current!;
          return requestScreen(
            s.backendUrl,
            { requestId: newRequestId(), image: { mime: image.mime, data: image.data }, language: s.preferredLanguage },
            { signal, timeoutMs: Math.max(s.timeoutMs, 15_000) },
          );
        },
        (event) => {
          if (event.type === 'state') setWatch(event.state);
          else if (event.type === 'error') setNotice(event.message);
          else if (event.type === 'same') setWaiting(false);
          else if (event.type === 'result') {
            const r = event.result;
            setNotice(null);
            if (r.status === 'no_question') {
              setWaiting(true);
              return;
            }
            record({
              at: Date.now(),
              source: 'screen',
              status: r.status,
              question: r.question,
              choices: r.choices,
              correct: r.choiceIndices,
              answer: r.answer,
              answerText: r.answerText,
              explanation: r.explanation,
              confidence: r.confidence,
              answerStatus: r.answerStatus,
              provider: r.provider,
              model: r.model,
              totalMs: event.totalMs,
              serverMs: r.processingTimeMs,
              cached: r.cached,
              preview: event.preview,
            });
          }
        },
        screenSettings,
      );
      sessionRef.current = session;
      setSource({ label: picked.label, surface: picked.surface });
      session.start();
    } catch (err) {
      stop();
      if (!(err instanceof CaptureCancelledError)) {
        setNotice(err instanceof Error ? err.message : 'Impossible de démarrer la capture.');
      }
    } finally {
      setStarting(false);
    }
  }, [record, screenSettings, stop]);

  const changeSettings = useCallback((patch: Partial<ScreenSettings>) => {
    setScreenSettings((prev) => {
      const next = { ...prev, ...patch };
      void screenStorage.saveSettings(next);
      sessionRef.current?.updateSettings(next);
      return next;
    });
  }, []);

  const answerManually = useCallback(async () => {
    const s = settingsRef.current;
    const entry = parseManualEntry(manualText);
    if (!s || !entry) {
      setNotice('Écrivez la question sur la première ligne, puis une proposition par ligne.');
      return;
    }
    setManualBusy(true);
    setNotice(null);
    const started = performance.now();
    try {
      const r = await requestAnswer(
        s.backendUrl,
        { requestId: newRequestId(), question: entry.question, choices: entry.choices, language: s.preferredLanguage },
        { timeoutMs: Math.max(s.timeoutMs, 15_000) },
      );
      record({
        at: Date.now(),
        source: 'manual',
        status: 'answered',
        question: entry.question,
        choices: entry.choices,
        correct: r.choiceIndices,
        answer: r.choiceIndices.map((i) => LETTERS[i]).join(', '),
        answerText: r.answer,
        explanation: '',
        confidence: r.confidence,
        answerStatus: r.status,
        provider: r.provider,
        model: r.model,
        totalMs: Math.round(performance.now() - started),
        serverMs: r.latencyMs,
        cached: r.cached,
      });
      setManualText('');
    } catch (err) {
      setNotice(err instanceof ApiClientError || err instanceof Error ? err.message : 'Erreur inconnue.');
    } finally {
      setManualBusy(false);
    }
  }, [manualText, record]);

  if (!settings) {
    return (
      <div className="grid h-40 place-items-center">
        <Loader2 size={18} className="animate-spin text-zinc-400" />
      </div>
    );
  }

  const capturing = source !== null;
  const activeProvider = health?.providers.find((p) => p.configured && p.available);
  const avg = averageMs(history);

  return (
    <MotionConfig reducedMotion="user">
      <div className="flex min-h-screen flex-col" data-testid="qa-sidepanel">
        <header className="flex items-center gap-2.5 border-b border-zinc-900/[0.06] bg-white px-4 py-3 dark:border-white/[0.06] dark:bg-night-raised">
          <Logo size={28} />
          <div className="min-w-0 flex-1">
            <Wordmark />
            <div className="flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400" data-testid="qa-server-status">
              <StatusDot tone={!health ? 'neutral' : health.online ? (health.status === 'ok' ? 'success' : 'warning') : 'danger'} />
              {!health
                ? 'Serveur local…'
                : !health.online
                  ? 'Serveur local injoignable — lancez Lancer-QuickAnswer.bat'
                  : activeProvider
                    ? `Serveur local connecté · ${PROVIDER_LABEL[activeProvider.name] ?? activeProvider.name}`
                    : 'Serveur connecté · aucune IA disponible'}
            </div>
          </div>
        </header>

        <main className="flex-1 space-y-3 p-3">
          {/* Source de capture */}
          <Card>
            <div className="flex items-center gap-2.5">
              <span
                className={cx(
                  'grid h-8 w-8 shrink-0 place-items-center rounded-lg',
                  capturing ? 'bg-red-500/10 text-red-600 dark:text-red-400' : 'bg-zinc-900/[0.04] text-zinc-500 dark:bg-white/[0.05] dark:text-zinc-400',
                )}
              >
                {capturing ? <SurfaceIcon surface={source.surface} /> : <Smartphone size={15} />}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-semibold" data-testid="qa-capture-label">
                  {capturing ? source.label || SURFACE_LABEL[source.surface] : 'Écran du téléphone projeté'}
                </div>
                <div className="flex items-center gap-1.5 text-[11.5px] text-zinc-500 dark:text-zinc-400">
                  {capturing ? (
                    <>
                      <span className="relative flex h-2 w-2">
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-60" />
                        <span className="relative inline-flex h-2 w-2 rounded-full bg-red-500" />
                      </span>
                      <span data-testid="qa-capture-active">Capture active · {SURFACE_LABEL[source.surface]}</span>
                    </>
                  ) : (
                    'Aucune capture en cours'
                  )}
                </div>
              </div>
            </div>

            {!capturing && (
              <p className="mt-2.5 text-[11.5px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                Cliquez sur « Démarrer », puis choisissez dans la fenêtre de Chrome la <strong>fenêtre</strong> de projection
                (AirPlay pour iPhone, scrcpy pour Android) ou l’<strong>onglet</strong> qui affiche le téléphone.
              </p>
            )}

            <div className="mt-3 flex gap-2">
              {capturing ? (
                <Button variant="secondary" className="flex-1" onClick={stop} data-testid="qa-stop">
                  <Square size={12} fill="currentColor" />
                  Arrêter
                </Button>
              ) : (
                <Button variant="primary" className="flex-1" onClick={() => void start()} disabled={starting} data-testid="qa-start">
                  {starting ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} fill="currentColor" />}
                  Démarrer l’analyse
                </Button>
              )}
            </div>

            {capturing && watch && (
              <div
                className={cx(
                  'mt-2.5 flex items-start gap-2 rounded-lg px-2.5 py-2 text-[11.5px] leading-snug',
                  watch === 'black'
                    ? 'bg-red-500/10 text-red-700 dark:text-red-300'
                    : 'bg-zinc-900/[0.035] text-zinc-600 dark:bg-white/[0.04] dark:text-zinc-400',
                )}
                data-testid="qa-watch-state"
                data-state={watch}
              >
                {watch === 'analyzing' ? (
                  <Loader2 size={13} className="mt-px shrink-0 animate-spin" />
                ) : watch === 'black' ? (
                  <MonitorOff size={13} className="mt-px shrink-0" />
                ) : (
                  <span className="mt-[3px]">
                    <StatusDot tone={STATE_META[watch].tone} pulse />
                  </span>
                )}
                <span>
                  {STATE_META[watch].label}
                  {watch === 'black' && (
                    <>
                      {' '}— l’application bloque peut-être la capture (contenu protégé) ou l’écran du téléphone est éteint.
                      Pour une application protégée, utilisez la <strong>saisie manuelle</strong> ci-dessous.
                    </>
                  )}
                </span>
              </div>
            )}

            {notice && (
              <p className="mt-2.5 flex items-start gap-2 rounded-lg bg-amber-500/10 px-2.5 py-2 text-[11.5px] leading-snug text-amber-800 dark:text-amber-300" role="alert">
                <AlertTriangle size={13} className="mt-px shrink-0" />
                {notice}
              </p>
            )}
          </Card>

          {/* Dernière question */}
          {view ? <ResultCard view={view} dimmed={waiting} /> : <EmptyResult capturing={capturing} />}

          {/* Saisie manuelle (applications qui bloquent la capture) */}
          <Card>
            <Disclosure
              open={showManual}
              onToggle={() => setShowManual((v) => !v)}
              icon={<Keyboard size={14} />}
              title="Saisie manuelle"
              hint="Pour les applications qui bloquent la capture"
            >
              <textarea
                value={manualText}
                onChange={(e) => setManualText(e.target.value)}
                rows={5}
                placeholder={'Quelle est la capitale du Canada ?\nToronto\nOttawa\nMontréal'}
                className="mt-2 w-full resize-y rounded-lg border border-zinc-200 bg-white px-2.5 py-2 text-[12.5px] leading-relaxed text-zinc-900 placeholder:text-zinc-400 focus:border-accent-500 focus:outline-none focus:ring-2 focus:ring-accent-500/20 dark:border-white/10 dark:bg-white/[0.04] dark:text-zinc-100"
                data-testid="qa-manual-input"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void answerManually();
                }}
              />
              <div className="mt-2 flex items-center justify-between gap-2">
                <span className="text-[11px] text-zinc-500 dark:text-zinc-400">1re ligne : la question · puis une proposition par ligne · Ctrl+Entrée</span>
                <Button variant="primary" onClick={() => void answerManually()} disabled={manualBusy || !manualText.trim()} data-testid="qa-manual-submit">
                  {manualBusy ? <Loader2 size={13} className="animate-spin" /> : null}
                  Répondre
                </Button>
              </div>
            </Disclosure>
          </Card>

          {/* Historique */}
          <Card>
            <div className="flex items-center justify-between">
              <h2 className="text-[12.5px] font-semibold">Historique</h2>
              <div className="flex items-center gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                <span className="inline-flex items-center gap-1" data-testid="qa-average">
                  <Clock3 size={12} /> moyenne {formatLatency(avg)}
                </span>
                {history.length > 0 && (
                  <button
                    type="button"
                    className="rounded p-1 hover:bg-zinc-900/[0.05] dark:hover:bg-white/[0.07]"
                    title="Effacer l’historique"
                    aria-label="Effacer l’historique"
                    onClick={() => void screenStorage.clearHistory().then(() => setHistory([]))}
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            </div>
            {history.length === 0 ? (
              <p className="mt-2 text-[11.5px] text-zinc-500 dark:text-zinc-400">Les questions analysées apparaîtront ici.</p>
            ) : (
              <ol className="mt-2 divide-y divide-zinc-900/[0.06] dark:divide-white/[0.06]" data-testid="qa-history">
                {history.map((h) => (
                  <li key={h.id} className="py-2">
                    <div className="line-clamp-2 text-[12px] text-zinc-700 dark:text-zinc-300">{h.question}</div>
                    <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px]">
                      <span className="min-w-0 truncate font-semibold text-emerald-700 dark:text-emerald-400">
                        {h.answer ? `${h.answer} — ` : ''}
                        {h.answerText}
                      </span>
                      <span className="shrink-0 text-zinc-400">
                        {formatLatency(h.totalMs)} · {formatRelative(h.at)}
                      </span>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </Card>

          {/* Paramètres */}
          <Card>
            <Disclosure
              open={showSettings}
              onToggle={() => setShowSettings((v) => !v)}
              icon={<Settings2 size={14} />}
              title="Paramètres de capture et d’IA"
            >
              <div className="mt-1 divide-y divide-zinc-900/[0.06] dark:divide-white/[0.06]">
                <Row label="Fréquence d’analyse" hint="Images comparées par seconde, en local">
                  <Segmented
                    label="Fréquence d’analyse"
                    value={String(screenSettings.fps) as '2' | '4' | '6'}
                    options={[
                      { value: '2', label: '2/s' },
                      { value: '4', label: '4/s' },
                      { value: '6', label: '6/s' },
                    ]}
                    onChange={(v) => changeSettings({ fps: Number(v) as ScreenSettings['fps'] })}
                  />
                </Row>
                <Row label="Sensibilité" hint="Forte : réagit aux petits changements de texte">
                  <Segmented
                    label="Sensibilité"
                    value={screenSettings.sensitivity}
                    options={[
                      { value: 'low', label: 'Faible' },
                      { value: 'normal', label: 'Normale' },
                      { value: 'high', label: 'Forte' },
                    ]}
                    onChange={(v) => changeSettings({ sensitivity: v })}
                  />
                </Row>
                <Row label="Qualité d’image" hint="Haute : petits textes ou écran entier partagé">
                  <Segmented
                    label="Qualité d’image"
                    value={screenSettings.quality}
                    options={[
                      { value: 'standard', label: 'Standard' },
                      { value: 'high', label: 'Haute' },
                    ]}
                    onChange={(v) => changeSettings({ quality: v })}
                  />
                </Row>
                <div className="py-2 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                  Lecture et réponse : {activeProvider ? `${PROVIDER_LABEL[activeProvider.name] ?? activeProvider.name} (${activeProvider.model})` : '—'}.
                  Le modèle et l’ordre des IA se règlent dans <code>server/.env</code> (la clé ne quitte jamais le serveur).
                  Serveur : <code>{settings.backendUrl}</code>.
                </div>
              </div>
            </Disclosure>
          </Card>
        </main>
      </div>
    </MotionConfig>
  );
}

function Card({ children }: { children: ReactNode }) {
  return (
    <section className="rounded-xl border border-zinc-900/[0.06] bg-white p-3.5 shadow-soft dark:border-white/[0.06] dark:bg-night-raised">
      {children}
    </section>
  );
}

function Disclosure({
  open,
  onToggle,
  icon,
  title,
  hint,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  icon: ReactNode;
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <>
      <button type="button" onClick={onToggle} className="flex w-full items-center gap-2 text-left" aria-expanded={open}>
        <span className="text-zinc-500 dark:text-zinc-400">{icon}</span>
        <span className="min-w-0 flex-1">
          <span className="block text-[12.5px] font-semibold">{title}</span>
          {hint && <span className="block text-[11px] text-zinc-500 dark:text-zinc-400">{hint}</span>}
        </span>
        <ChevronDown size={14} className={cx('text-zinc-400 transition-transform', open && 'rotate-180')} />
      </button>
      {open && children}
    </>
  );
}

function SurfaceIcon({ surface }: { surface: SurfaceKind }) {
  if (surface === 'monitor') return <Monitor size={15} />;
  if (surface === 'browser') return <AppWindow size={15} />;
  return <Smartphone size={15} />;
}

function EmptyResult({ capturing }: { capturing: boolean }) {
  return (
    <Card>
      <p className="text-center text-[12px] text-zinc-500 dark:text-zinc-400">
        {capturing ? 'En attente d’une question à l’écran…' : 'La question détectée et la réponse proposée s’afficheront ici.'}
      </p>
    </Card>
  );
}

function ResultCard({ view, dimmed }: { view: ResultView; dimmed: boolean }) {
  if (view.status !== 'answered') {
    return (
      <Card>
        <div className="flex items-start gap-2 text-[12px] leading-snug text-amber-800 dark:text-amber-300" data-testid="qa-unreadable">
          <AlertTriangle size={14} className="mt-px shrink-0" />
          <span>
            <strong>Reconnaissance insuffisante.</strong> Le texte est coupé, flou ou masqué : aucune réponse n’est proposée.
            Agrandissez la fenêtre de projection ou passez la qualité d’image sur « Haute ».
          </span>
        </div>
      </Card>
    );
  }
  const uncertain = view.answerStatus !== 'success';
  return (
    <section
      className={cx(
        'rounded-xl border bg-white p-3.5 shadow-soft transition-opacity dark:bg-night-raised',
        uncertain ? 'border-amber-400/50' : 'border-emerald-500/40',
        dimmed && 'opacity-60',
      )}
      data-testid="qa-result"
    >
      <div className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-zinc-400">
        {view.source === 'manual' ? 'Question saisie' : 'Question détectée'}
      </div>
      <p className="mt-1 text-[13.5px] font-semibold leading-snug" data-testid="qa-question">
        {view.question}
      </p>

      {view.choices.length > 0 && (
        <ul className="mt-2.5 space-y-1.5" data-testid="qa-options">
          {view.choices.map((c, i) => {
            const good = view.correct.includes(i);
            return (
              <li
                key={i}
                className={cx(
                  'flex items-start gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px]',
                  good
                    ? 'bg-emerald-500/10 font-semibold text-emerald-800 ring-1 ring-emerald-500/40 dark:text-emerald-300'
                    : 'bg-zinc-900/[0.03] text-zinc-600 dark:bg-white/[0.04] dark:text-zinc-400',
                )}
                data-correct={good || undefined}
              >
                <span className="w-4 shrink-0 font-semibold">{LETTERS[i]}</span>
                <span className="min-w-0 flex-1">{c}</span>
                {good && <CheckCircle2 size={14} className="mt-px shrink-0" />}
              </li>
            );
          })}
        </ul>
      )}

      <div className="mt-3 rounded-lg bg-zinc-900/[0.035] px-3 py-2.5 dark:bg-white/[0.05]">
        <div className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-zinc-400">Réponse proposée</div>
        <div className="mt-0.5 text-[21px] font-bold leading-tight tracking-[-0.01em]" data-testid="qa-answer">
          {view.answer ? `${view.answer} — ` : ''}
          {view.answerText}
        </div>
        {view.explanation && <p className="mt-1 text-[12px] leading-snug text-zinc-600 dark:text-zinc-400" data-testid="qa-explanation">{view.explanation}</p>}
        {uncertain && <p className="mt-1 text-[11.5px] font-medium text-amber-700 dark:text-amber-400">L’IA n’est pas certaine : vérifiez avant de répondre.</p>}
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
        <span data-testid="qa-confidence">Confiance {Math.round(view.confidence * 100)} %</span>
        <span data-testid="qa-time">
          {formatLatency(view.totalMs)}
          {view.source === 'screen' ? ` (IA ${formatLatency(view.serverMs)})` : ''}
        </span>
        <span>
          {PROVIDER_LABEL[view.provider] ?? view.provider}
          {view.cached ? ' · cache' : ''}
        </span>
      </div>

      {view.preview && (
        <details className="mt-2 text-[11px] text-zinc-500 dark:text-zinc-400">
          <summary className="cursor-pointer select-none">Image envoyée</summary>
          <img src={view.preview} alt="Capture envoyée à l’IA" className="mt-1.5 max-h-64 rounded-md border border-zinc-900/[0.08] dark:border-white/10" />
        </details>
      )}
    </section>
  );
}
