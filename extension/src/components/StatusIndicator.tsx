import { AnimatePresence, motion } from 'framer-motion';
import type { Connection, Phase } from '../content/panel-store';
import { cx } from './ui';

type Tone = 'neutral' | 'live' | 'accent' | 'success' | 'warning' | 'danger';

export const PHASE_META: Record<Phase, { label: string; tone: Tone; pulse?: boolean }> = {
  initializing: { label: 'Initialisation…', tone: 'neutral' },
  watching: { label: 'Surveillance active', tone: 'live', pulse: true },
  paused: { label: 'En pause', tone: 'neutral' },
  detected: { label: 'Question détectée', tone: 'accent' },
  analyzing: { label: 'Analyse en cours…', tone: 'accent', pulse: true },
  answered: { label: 'Réponse disponible', tone: 'success' },
  uncertain: { label: 'Réponse incertaine', tone: 'warning' },
  network_error: { label: 'Erreur réseau', tone: 'danger' },
  api_unavailable: { label: 'API indisponible', tone: 'danger' },
  disabled: { label: 'Extension désactivée', tone: 'neutral' },
};

const DOT: Record<Tone, string> = {
  neutral: 'bg-zinc-400 dark:bg-zinc-500',
  live: 'bg-emerald-500',
  accent: 'bg-accent-500',
  success: 'bg-emerald-500',
  warning: 'bg-amber-500',
  danger: 'bg-red-500',
};

const TEXT: Record<Tone, string> = {
  neutral: 'text-zinc-500 dark:text-zinc-400',
  live: 'text-emerald-700 dark:text-emerald-400',
  accent: 'text-accent-700 dark:text-accent-300',
  success: 'text-emerald-700 dark:text-emerald-400',
  warning: 'text-amber-700 dark:text-amber-400',
  danger: 'text-red-600 dark:text-red-400',
};

export function StatusDot({ tone, pulse }: { tone: Tone; pulse?: boolean }) {
  return (
    <span className="relative inline-flex h-1.5 w-1.5 shrink-0">
      {pulse && <span className={cx('absolute inset-0 rounded-full opacity-60 animate-ping2', DOT[tone])} />}
      <span className={cx('relative inline-flex h-1.5 w-1.5 rounded-full', DOT[tone])} />
    </span>
  );
}

/** Indicateur de l'état de traitement (pastille + libellé animé). */
export function StatusIndicator({ phase }: { phase: Phase }) {
  const meta = PHASE_META[phase];
  return (
    <div
      role="status"
      aria-live="polite"
      data-phase={phase}
      className="inline-flex h-6 items-center gap-1.5 rounded-full bg-zinc-900/[0.04] px-2 dark:bg-white/[0.05]"
    >
      <StatusDot tone={meta.tone} pulse={meta.pulse} />
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={phase}
          initial={{ opacity: 0, y: 3 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -3 }}
          transition={{ duration: 0.15 }}
          className={cx('whitespace-nowrap text-[11px] font-medium', TEXT[meta.tone])}
        >
          {meta.label}
        </motion.span>
      </AnimatePresence>
    </div>
  );
}

const CONNECTION_META: Record<Connection, { label: string; tone: Tone }> = {
  checking: { label: 'Connexion au serveur…', tone: 'neutral' },
  online: { label: 'Serveur connecté', tone: 'success' },
  degraded: { label: 'Serveur connecté (un fournisseur IA en pause)', tone: 'warning' },
  offline: { label: 'Serveur injoignable', tone: 'danger' },
};

/** Indicateur de connexion au backend. */
export function ConnectionIndicator({ connection, detail }: { connection: Connection; detail?: string }) {
  const meta = CONNECTION_META[connection];
  const title = detail ? `${meta.label} — ${detail}` : meta.label;
  return (
    <span
      title={title}
      aria-label={title}
      data-connection={connection}
      className="grid h-7 w-5 place-items-center"
    >
      <span className={cx('h-2 w-2 rounded-full ring-2 ring-white dark:ring-night', DOT[meta.tone])} />
    </span>
  );
}
