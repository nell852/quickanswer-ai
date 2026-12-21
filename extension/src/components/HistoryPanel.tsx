import { motion } from 'framer-motion';
import { History, Trash2 } from 'lucide-react';
import type { HistoryEntry } from '@quickanswer/shared';
import { Button, cx, formatRelative } from './ui';

/** Historique des dernières questions (stocké localement, jamais envoyé). */
export function HistoryPanel({ history, onClear }: { history: HistoryEntry[]; onClear: () => void }) {
  if (history.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
        <span className="grid h-9 w-9 place-items-center rounded-xl bg-zinc-900/[0.04] text-zinc-400 dark:bg-white/[0.05]">
          <History size={16} />
        </span>
        <p className="text-[12.5px] font-medium text-zinc-700 dark:text-zinc-300">Aucun historique</p>
        <p className="max-w-[220px] text-[11.5px] leading-snug text-zinc-500 dark:text-zinc-400">
          Les questions traitées apparaîtront ici. Elles restent stockées sur cet ordinateur.
        </p>
      </div>
    );
  }

  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-zinc-400 dark:text-zinc-500">
          {history.length} question{history.length > 1 ? 's' : ''}
        </span>
        <Button variant="danger" className="h-6 px-2 text-[11px]" onClick={onClear}>
          <Trash2 size={11} />
          Effacer
        </Button>
      </div>
      <ul className="space-y-1.5" aria-label="Historique">
        {history.map((entry, i) => (
          <motion.li
            key={entry.id}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.18, delay: Math.min(i, 8) * 0.025 }}
            className="rounded-lg border border-zinc-900/[0.05] px-2.5 py-2 dark:border-white/[0.06]"
          >
            <p className="line-clamp-2 text-[11.5px] leading-snug text-zinc-500 dark:text-zinc-400" title={entry.question}>
              {entry.question}
            </p>
            <p className="mt-1 text-[12.5px] font-semibold text-zinc-900 dark:text-zinc-100">{entry.answer}</p>
            <div className="mt-1 flex items-center gap-2 text-[10.5px] text-zinc-400 dark:text-zinc-500">
              <span>{formatRelative(entry.at)}</span>
              <span aria-hidden>·</span>
              <span
                className={cx(
                  'tabular-nums',
                  entry.confidence < 0.6 || entry.status !== 'success' ? 'text-amber-600 dark:text-amber-400' : '',
                )}
              >
                {Math.round(entry.confidence * 100)}%
              </span>
              <span aria-hidden>·</span>
              <span className="truncate">{entry.host}</span>
            </div>
          </motion.li>
        ))}
      </ul>
    </div>
  );
}
