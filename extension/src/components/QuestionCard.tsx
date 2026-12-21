import { motion } from 'framer-motion';
import { Check, ImageIcon } from 'lucide-react';
import type { DetectedQuestion } from '@quickanswer/shared';
import { cx } from './ui';

const LETTERS = 'ABCDEFGHIJ';

/** Dernière question détectée et ses propositions (bonne réponse surlignée). */
export function QuestionCard({
  question,
  correctIndices,
}: {
  question: DetectedQuestion;
  /** Proposition(s) correcte(s) — plusieurs pour un QCM à réponses multiples. */
  correctIndices: number[];
}) {
  const isMcq = question.choices.length > 0;
  const imageCount = question.images?.length ?? 0;
  return (
    <motion.section
      key={question.hash}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22, ease: [0.2, 0.8, 0.2, 1] }}
      aria-label="Question détectée"
      className="space-y-2"
    >
      <div className="flex items-center justify-between">
        <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-zinc-400 dark:text-zinc-500">
          Question
        </span>
        <span className="flex items-center gap-1 text-[10.5px] font-medium text-zinc-400 dark:text-zinc-500">
          {question.language !== 'auto' && <span className="uppercase">{question.language}</span>}
          {isMcq && (
            <>
              <span aria-hidden>·</span>
              <span>QCM · {question.choices.length} choix</span>
            </>
          )}
          {question.multiple && (
            <>
              <span aria-hidden>·</span>
              <span data-testid="qa-multiple">plusieurs réponses</span>
            </>
          )}
          {imageCount > 0 && (
            <>
              <span aria-hidden>·</span>
              <span data-testid="qa-images" className="inline-flex items-center gap-0.5" title="Images lues par l’IA">
                <ImageIcon size={10} />
                {imageCount}
              </span>
            </>
          )}
        </span>
      </div>

      <p
        data-testid="qa-question"
        className="line-clamp-4 text-[13.5px] leading-[1.55] text-zinc-800 dark:text-zinc-200"
        title={question.question}
      >
        {question.question}
      </p>

      {isMcq && (
        <ul className="grid gap-1">
          {question.choices.map((choice, i) => {
            const correct = correctIndices.includes(i);
            return (
              <li
                key={`${i}-${choice}`}
                data-correct={correct || undefined}
                className={cx(
                  'flex items-center gap-2 rounded-lg border px-2 py-1.5 text-[12.5px] transition-colors duration-300',
                  correct
                    ? 'qa-choice-glow border-accent-500/40 bg-accent-50 text-accent-900 dark:border-accent-400/30 dark:bg-accent-500/10 dark:text-accent-100'
                    : 'border-zinc-900/[0.06] text-zinc-600 dark:border-white/[0.06] dark:text-zinc-400',
                )}
              >
                <span
                  className={cx(
                    'grid h-[18px] w-[18px] shrink-0 place-items-center rounded-[5px] text-[10px] font-semibold',
                    correct
                      ? 'bg-accent-600 text-white dark:bg-accent-500'
                      : 'bg-zinc-900/[0.05] text-zinc-500 dark:bg-white/[0.06] dark:text-zinc-400',
                  )}
                >
                  {correct ? <Check size={11} strokeWidth={3} /> : LETTERS[i]}
                </span>
                <span className="min-w-0 flex-1 truncate" title={choice}>
                  {choice}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </motion.section>
  );
}
