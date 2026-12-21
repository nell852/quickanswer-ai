import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, Check, Flag, Loader2, RotateCcw, ServerCrash, Timer, WifiOff, Zap } from 'lucide-react';
import type { AnswerResult, ClientError } from '@quickanswer/shared';
import type { Phase } from '../content/panel-store';
import { Button, PROVIDER_LABEL, cx, formatLatency } from './ui';

interface AnswerCardProps {
  phase: Phase;
  answer: AnswerResult | null;
  error: ClientError | null;
  fromCache: boolean;
  totalLatencyMs: number | null;
  feedbackSent: boolean;
  onRetry: () => void;
  onReport: () => void;
}

const fade = {
  initial: { opacity: 0, y: 6 },
  animate: { opacity: 1, y: 0 },
  // Sortie instantanée : une réponse périmée ne reste jamais affichée, et la
  // suivante n'attend pas la fin d'une animation pour apparaître.
  exit: { opacity: 0, transition: { duration: 0 } },
  transition: { duration: 0.16, ease: [0.2, 0.8, 0.2, 1] as const },
};

/** Réponse générée, confiance, temps de réponse et état de traitement. */
export function AnswerCard(props: AnswerCardProps) {
  const { phase, answer, error } = props;
  const view =
    phase === 'detected' || phase === 'analyzing'
      ? 'loading'
      : (phase === 'network_error' || phase === 'api_unavailable') && error
        ? 'error'
        : answer
          ? 'answer'
          : null;

  return (
    <AnimatePresence mode="wait" initial={false}>
      {view === 'loading' && <Loading key="loading" />}
      {view === 'error' && error && <ErrorState key="error" phase={phase} error={error} onRetry={props.onRetry} />}
      {view === 'answer' && answer && <AnswerBody key={`answer-${answer.requestId}`} {...props} answer={answer} />}
    </AnimatePresence>
  );
}

function Loading() {
  return (
    <motion.div {...fade} className="rounded-xl border border-zinc-900/[0.06] bg-zinc-50/80 p-3.5 dark:border-white/[0.06] dark:bg-white/[0.03]">
      <div className="mb-3 flex items-center gap-1.5 text-[11.5px] font-medium text-accent-700 dark:text-accent-300">
        <Loader2 size={13} className="animate-spin" />
        Analyse en cours
      </div>
      <div className="space-y-2">
        {[68, 42].map((w) => (
          <div key={w} className="relative h-3 overflow-hidden rounded-md bg-zinc-200/70 dark:bg-white/[0.06]" style={{ width: `${w}%` }}>
            <div className="absolute inset-0 -translate-x-full animate-shimmer bg-gradient-to-r from-transparent via-white/70 to-transparent dark:via-white/10" />
          </div>
        ))}
      </div>
    </motion.div>
  );
}

function ErrorState({ phase, error, onRetry }: { phase: Phase; error: ClientError; onRetry: () => void }) {
  const network = phase === 'network_error';
  const Icon = network ? WifiOff : ServerCrash;
  const title = network ? 'Erreur réseau' : 'API indisponible';
  const canRetry = error.code !== 'CONTEXT_INVALIDATED';
  return (
    <motion.div
      {...fade}
      role="alert"
      className="rounded-xl border border-red-500/15 bg-red-50/70 p-3.5 dark:border-red-400/15 dark:bg-red-500/[0.07]"
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-lg bg-red-500/10 text-red-600 dark:text-red-400">
          <Icon size={13} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[12.5px] font-semibold text-red-700 dark:text-red-300">{title}</div>
          <p className="mt-0.5 text-[12px] leading-snug text-red-700/80 dark:text-red-300/80">{error.message}</p>
          {canRetry && (
            <Button variant="secondary" className="mt-2.5 h-7 px-2.5 text-[12px]" onClick={onRetry}>
              <RotateCcw size={12} />
              Réessayer
            </Button>
          )}
        </div>
      </div>
    </motion.div>
  );
}

function AnswerBody({
  answer,
  fromCache,
  totalLatencyMs,
  feedbackSent,
  onReport,
}: AnswerCardProps & { answer: AnswerResult }) {
  const uncertain = answer.status !== 'success' || answer.confidence < 0.6;
  const pct = Math.round(answer.confidence * 100);
  return (
    <motion.section
      {...fade}
      aria-label="Réponse"
      className={cx(
        'rounded-xl border p-3.5',
        uncertain
          ? 'border-amber-500/20 bg-amber-50/60 dark:border-amber-400/15 dark:bg-amber-500/[0.06]'
          : 'border-zinc-900/[0.06] bg-zinc-50/80 dark:border-white/[0.06] dark:bg-white/[0.03]',
      )}
    >
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-zinc-400 dark:text-zinc-500">
          Réponse
        </span>
        {fromCache && (
          <span className="inline-flex items-center gap-1 rounded-full bg-zinc-900/[0.05] px-1.5 py-0.5 text-[10px] font-medium text-zinc-500 dark:bg-white/[0.06] dark:text-zinc-400">
            <Zap size={9} fill="currentColor" />
            Cache
          </span>
        )}
      </div>

      <p
        key={answer.requestId}
        data-testid="qa-answer"
        className="qa-shine-text text-[17px] font-semibold leading-snug tracking-[-0.015em] text-zinc-900 dark:text-white"
      >
        {answer.answer}
      </p>

      {uncertain && (
        <div className="mt-2 flex items-center gap-1.5 text-[11.5px] font-medium text-amber-700 dark:text-amber-400">
          <AlertTriangle size={12} />
          {answer.status === 'ambiguous'
            ? 'Question ambiguë — à vérifier'
            : answer.status === 'unknown'
              ? 'Réponse inconnue de l’IA'
              : 'Réponse incertaine — à vérifier'}
        </div>
      )}

      <div className="mt-3">
        <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
          <span>Confiance</span>
          <span data-testid="qa-confidence" className="font-medium tabular-nums text-zinc-700 dark:text-zinc-300">
            {pct}%
          </span>
        </div>
        <div className="h-1 overflow-hidden rounded-full bg-zinc-900/[0.07] dark:bg-white/[0.08]">
          <motion.div
            initial={{ width: 0 }}
            animate={{ width: `${pct}%` }}
            transition={{ duration: 0.5, ease: [0.2, 0.8, 0.2, 1] }}
            className={cx('h-full rounded-full', uncertain ? 'bg-amber-500' : 'bg-accent-600 dark:bg-accent-400')}
          />
        </div>
      </div>

      <div className="mt-3 flex items-center gap-3 text-[11px] text-zinc-500 dark:text-zinc-400">
        <span className="inline-flex items-center gap-1 tabular-nums" title="Temps réel entre la détection et l’affichage">
          <Timer size={11} />
          <span data-testid="qa-latency">{formatLatency(totalLatencyMs ?? answer.latencyMs)}</span>
        </span>
        <span className="truncate" title={`${PROVIDER_LABEL[answer.provider]} · ${answer.model}`}>
          {PROVIDER_LABEL[answer.provider] ?? answer.provider} · {answer.model}
        </span>
        <button
          type="button"
          onClick={onReport}
          disabled={feedbackSent}
          className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-zinc-400 transition-colors hover:bg-zinc-900/[0.05] hover:text-zinc-700 disabled:hover:bg-transparent dark:hover:bg-white/[0.06] dark:hover:text-zinc-200"
          title="Signaler une réponse incorrecte"
        >
          {feedbackSent ? <Check size={11} /> : <Flag size={11} />}
          {feedbackSent ? 'Merci' : 'Signaler'}
        </button>
      </div>
    </motion.section>
  );
}
