import { AnimatePresence, MotionConfig, motion } from 'framer-motion';
import { History, Minus, Pause, Play, ScanSearch, SlidersHorizontal, Trash2, X } from 'lucide-react';
import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useRef, useState } from 'react';
import type { PanelGeometry } from '@quickanswer/shared';
import { useAnswers } from '../hooks/useAnswers';
import { useResolvedTheme } from '../hooks/useExtensionSettings';
import { useQuestionDetection } from '../hooks/useQuestionDetection';
import { usePanelState } from '../content/panel-context';
import { DEFAULT_PANEL, PANEL_WIDTHS, storage } from '../services/storage';
import { AnswerCard } from './AnswerCard';
import { FloatingButton } from './FloatingButton';
import { HistoryPanel } from './HistoryPanel';
import { QuestionCard } from './QuestionCard';
import { SettingsPanel } from './SettingsPanel';
import { ConnectionIndicator, StatusIndicator } from './StatusIndicator';
import { Button, IconButton, Logo, PROVIDER_LABEL, Wordmark, cx } from './ui';

type View = 'main' | 'history' | 'settings';

const MARGIN = 12;
const MIN_W = 280;
const MIN_H = 200;
const BUTTON_SIZE = 44;

export interface FloatingPanelProps {
  /** Persistance de la position/taille (injectable pour les tests). */
  geometryStore?: Pick<typeof storage, 'getPanelGeometry' | 'savePanelGeometry'>;
}

/**
 * Panneau flottant QuickAnswer AI, rendu dans un Shadow DOM.
 * Déplaçable (en-tête), redimensionnable (coin), réductible en pastille.
 * Seul le panneau capte les événements : le reste de la page reste utilisable.
 */
export function FloatingPanel({ geometryStore = storage }: FloatingPanelProps) {
  const detection = useQuestionDetection();
  const answers = useAnswers();
  const visible = usePanelState((s) => s.visible);
  const theme = useResolvedTheme(detection.settings.theme);
  const [view, setView] = useState<View>('main');
  const [geo, setGeo] = useState<PanelGeometry | null>(null);
  const geoRef = useRef<PanelGeometry | null>(null);
  geoRef.current = geo;

  const baseWidth = PANEL_WIDTHS[detection.settings.panelSize];
  const width = geo?.width ?? baseWidth;

  // Chargement de la géométrie persistée.
  useEffect(() => {
    let alive = true;
    geometryStore
      .getPanelGeometry()
      .catch(() => DEFAULT_PANEL)
      .then((g) => alive && setGeo(g));
    return () => {
      alive = false;
    };
  }, [geometryStore]);

  // Changer la taille dans les paramètres réinitialise une largeur personnalisée.
  const lastSize = useRef(detection.settings.panelSize);
  useEffect(() => {
    if (lastSize.current !== detection.settings.panelSize) {
      lastSize.current = detection.settings.panelSize;
      setGeo((g) => (g ? { ...g, width: null, height: null } : g));
    }
  }, [detection.settings.panelSize]);

  const clamp = useCallback(
    (g: PanelGeometry): PanelGeometry => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const w = Math.min(g.width ?? baseWidth, vw - MARGIN * 2);
      const x = g.x < 0 ? vw - w - 20 : g.x;
      return {
        ...g,
        x: Math.max(MARGIN, Math.min(x, vw - w - MARGIN)),
        y: Math.max(MARGIN, Math.min(g.y, vh - 56)),
      };
    },
    [baseWidth],
  );

  // Reste dans la fenêtre lors d'un redimensionnement du navigateur.
  useEffect(() => {
    const onResize = () => setGeo((g) => (g ? clamp(g) : g));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [clamp]);

  const persist = useCallback(() => {
    if (geoRef.current) void geometryStore.savePanelGeometry(geoRef.current).catch(() => undefined);
  }, [geometryStore]);

  const update = useCallback(
    (patch: Partial<PanelGeometry>, save = false) => {
      setGeo((g) => {
        const next = clamp({ ...(g ?? DEFAULT_PANEL), ...patch });
        geoRef.current = next;
        return next;
      });
      if (save) queueMicrotask(persist);
    },
    [clamp, persist],
  );

  /* ------------------------------ Déplacement ------------------------------ */
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);
  const onHeaderPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if ((e.target as HTMLElement).closest('button, a, input, select')) return;
    if (!geo) return;
    const current = clamp(geo);
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { sx: e.clientX, sy: e.clientY, ox: current.x, oy: current.y };
  };
  const onHeaderPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d) return;
    update({ x: d.ox + e.clientX - d.sx, y: d.oy + e.clientY - d.sy });
  };
  const onHeaderPointerUp = () => {
    if (dragRef.current) persist();
    dragRef.current = null;
  };

  /* --------------------------- Redimensionnement -------------------------- */
  const panelRef = useRef<HTMLElement | null>(null);
  const resizeRef = useRef<{ sx: number; sy: number; ow: number; oh: number } | null>(null);
  const onResizePointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    e.stopPropagation();
    const rect = panelRef.current?.getBoundingClientRect();
    e.currentTarget.setPointerCapture(e.pointerId);
    resizeRef.current = { sx: e.clientX, sy: e.clientY, ow: rect?.width ?? width, oh: rect?.height ?? 360 };
  };
  const onResizePointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const r = resizeRef.current;
    if (!r) return;
    update({
      width: Math.round(Math.max(MIN_W, Math.min(r.ow + e.clientX - r.sx, window.innerWidth - MARGIN * 2))),
      height: Math.round(Math.max(MIN_H, Math.min(r.oh + e.clientY - r.sy, window.innerHeight - MARGIN * 2))),
    });
  };
  const onResizePointerUp = () => {
    if (resizeRef.current) persist();
    resizeRef.current = null;
  };

  if (!visible || !geo) return null;

  const g = clamp(geo);
  const { phase, question, monitoring, connection, backend, settings } = detection;
  const availableProviders = backend?.providers.filter((p) => p.available).map((p) => PROVIDER_LABEL[p.name]) ?? [];

  return (
    <MotionConfig reducedMotion="user">
      <div className={cx(theme === 'dark' && 'dark', 'font-sans antialiased')} data-theme={theme} data-testid="qa-root">
        <AnimatePresence initial={false}>
          {g.minimized ? (
            <FloatingButton
              key="button"
              phase={phase}
              x={g.x + (g.width ?? width) - BUTTON_SIZE}
              y={g.y}
              onOpen={() => update({ minimized: false }, true)}
              onMove={(bx, by) => update({ x: bx - (g.width ?? width) + BUTTON_SIZE, y: by })}
              onMoveEnd={persist}
            />
          ) : (
            <motion.section
              key="panel"
              ref={panelRef}
              role="dialog"
              aria-label="QuickAnswer AI"
              data-testid="qa-panel"
              initial={{ opacity: 0, scale: 0.97, y: -6 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: -6 }}
              transition={{ duration: 0.2, ease: [0.2, 0.8, 0.2, 1] }}
              style={{
                left: g.x,
                top: g.y,
                width: Math.min(g.width ?? width, window.innerWidth - MARGIN * 2),
                height: g.height ?? undefined,
                maxHeight: g.height ? undefined : `min(72vh, ${window.innerHeight - g.y - MARGIN}px)`,
                transformOrigin: 'top right',
              }}
              className={cx(
                'pointer-events-auto fixed flex flex-col overflow-hidden rounded-2xl border text-left',
                'border-zinc-900/[0.07] bg-white/[0.97] text-zinc-900 shadow-panel backdrop-blur-xl',
                'dark:border-white/[0.08] dark:bg-night/[0.96] dark:text-zinc-100 dark:shadow-panel-dark',
              )}
            >
              {/* En-tête : poignée de déplacement */}
              <header
                className="flex h-12 shrink-0 cursor-grab touch-none select-none items-center gap-2 border-b border-zinc-900/[0.05] pl-3 pr-2 active:cursor-grabbing dark:border-white/[0.06]"
                onPointerDown={onHeaderPointerDown}
                onPointerMove={onHeaderPointerMove}
                onPointerUp={onHeaderPointerUp}
                onPointerCancel={onHeaderPointerUp}
              >
                <Logo />
                <Wordmark />
                <ConnectionIndicator
                  connection={connection}
                  detail={availableProviders.length ? `IA : ${availableProviders.join(', ')}` : undefined}
                />
                <div className="ml-auto flex items-center gap-0.5">
                  {settings.enabled && (
                    <IconButton
                      label={monitoring ? 'Mettre la surveillance en pause' : 'Reprendre la surveillance'}
                      onClick={monitoring ? detection.stopMonitoring : detection.startMonitoring}
                    >
                      {monitoring ? <Pause size={14} /> : <Play size={14} />}
                    </IconButton>
                  )}
                  <IconButton label="Réduire" onClick={() => update({ minimized: true }, true)}>
                    <Minus size={15} />
                  </IconButton>
                  <IconButton label="Fermer" onClick={detection.close}>
                    <X size={15} />
                  </IconButton>
                </div>
              </header>

              <div className="flex shrink-0 items-center justify-between px-3 pt-2.5">
                <StatusIndicator phase={phase} />
                {view !== 'main' && (
                  <button
                    type="button"
                    onClick={() => setView('main')}
                    className="text-[11.5px] font-medium text-accent-600 hover:text-accent-700 dark:text-accent-400 dark:hover:text-accent-300"
                  >
                    ← Retour
                  </button>
                )}
              </div>

              {/* Corps */}
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3 pt-2.5">
                <AnimatePresence mode="wait" initial={false}>
                  <motion.div
                    key={view}
                    initial={{ opacity: 0, x: view === 'main' ? -8 : 8 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: view === 'main' ? -8 : 8 }}
                    transition={{ duration: 0.16 }}
                  >
                    {view === 'main' && (
                      <MainView
                        phase={phase}
                        hasQuestion={!!question}
                        monitoring={monitoring}
                        enabled={settings.enabled}
                        onStart={detection.startMonitoring}
                      >
                        {question && (
                          <div className="space-y-3">
                            <QuestionCard question={question} correctIndices={answers.answer?.choiceIndices ?? []} />
                            <AnswerCard
                              phase={phase}
                              answer={answers.answer}
                              error={answers.error}
                              fromCache={answers.fromCache}
                              totalLatencyMs={answers.totalLatencyMs}
                              feedbackSent={answers.feedbackSent}
                              onRetry={answers.retry}
                              onReport={() => void answers.reportIncorrect()}
                            />
                          </div>
                        )}
                      </MainView>
                    )}
                    {view === 'history' && (
                      <HistoryPanel history={answers.history} onClear={() => void answers.clearHistory()} />
                    )}
                    {view === 'settings' && (
                      <SettingsPanel
                        variant="panel"
                        settings={settings}
                        onUpdate={(patch) => storage.saveSettings(patch)}
                        site={detection.site}
                        onUpdateSite={(patch) => (detection.site ? storage.upsertSite(detection.site.host, patch) : undefined)}
                      />
                    )}
                  </motion.div>
                </AnimatePresence>
              </div>

              {/* Pied */}
              <footer className="flex h-11 shrink-0 items-center gap-1 border-t border-zinc-900/[0.05] px-2 dark:border-white/[0.06]">
                <IconButton
                  label="Historique"
                  active={view === 'history'}
                  onClick={() => setView(view === 'history' ? 'main' : 'history')}
                  className="gap-1 px-2"
                >
                  <History size={14} />
                  <span className="text-[11.5px] font-medium tabular-nums">{answers.history.length}</span>
                </IconButton>
                <IconButton
                  label="Effacer l'historique"
                  onClick={() => void answers.clearHistory()}
                  disabled={answers.history.length === 0}
                >
                  <Trash2 size={13} />
                </IconButton>
                <IconButton
                  label="Paramètres"
                  active={view === 'settings'}
                  onClick={() => setView(view === 'settings' ? 'main' : 'settings')}
                >
                  <SlidersHorizontal size={14} />
                </IconButton>
                <span className="ml-auto truncate pr-1 text-[10.5px] text-zinc-400 dark:text-zinc-500">
                  {detection.host}
                </span>
              </footer>

              {/* Poignée de redimensionnement */}
              <span
                aria-hidden
                className="absolute bottom-0 right-0 h-4 w-4 cursor-nwse-resize touch-none"
                onPointerDown={onResizePointerDown}
                onPointerMove={onResizePointerMove}
                onPointerUp={onResizePointerUp}
                onPointerCancel={onResizePointerUp}
              >
                <svg viewBox="0 0 16 16" className="h-4 w-4 text-zinc-300 dark:text-zinc-600">
                  <path d="M11 15L15 11M6 15L15 6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
                </svg>
              </span>
            </motion.section>
          )}
        </AnimatePresence>
      </div>
    </MotionConfig>
  );
}

function MainView({
  phase,
  hasQuestion,
  monitoring,
  enabled,
  onStart,
  children,
}: {
  phase: string;
  hasQuestion: boolean;
  monitoring: boolean;
  enabled: boolean;
  onStart: () => void;
  children: React.ReactNode;
}) {
  if (!enabled || phase === 'disabled') {
    return (
      <Empty
        title="Extension désactivée"
        text="Activez la détection automatique dans les paramètres ou depuis l'icône de l'extension."
      />
    );
  }
  if (hasQuestion) return <>{children}</>;
  if (!monitoring) {
    return (
      <Empty title="Surveillance en pause" text="Reprenez la surveillance pour détecter les questions de cette page.">
        <Button variant="primary" className="mt-3" onClick={onStart}>
          <Play size={12} />
          Démarrer
        </Button>
      </Empty>
    );
  }
  return (
    <Empty
      title="En attente d'une question…"
      text="Les nouvelles questions affichées sur cette page sont détectées et analysées automatiquement."
    />
  );
}

function Empty({ title, text, children }: { title: string; text: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center px-2 py-7 text-center" data-testid="qa-empty">
      <span className="grid h-10 w-10 place-items-center rounded-xl bg-accent-50 text-accent-600 dark:bg-accent-500/10 dark:text-accent-400">
        <ScanSearch size={18} />
      </span>
      <p className="mt-3 text-[13px] font-semibold text-zinc-800 dark:text-zinc-100">{title}</p>
      <p className="mt-1 max-w-[240px] text-[12px] leading-snug text-zinc-500 dark:text-zinc-400">{text}</p>
      {children}
    </div>
  );
}
