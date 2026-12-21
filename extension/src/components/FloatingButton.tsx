import { motion } from 'framer-motion';
import { Loader2, Zap } from 'lucide-react';
import { useRef } from 'react';
import type { Phase } from '../content/panel-store';
import { PHASE_META } from './StatusIndicator';
import { cx } from './ui';

const RING: Record<string, string> = {
  neutral: 'ring-zinc-300 dark:ring-zinc-600',
  live: 'ring-emerald-400/70',
  accent: 'ring-accent-400/80',
  success: 'ring-emerald-400/80',
  warning: 'ring-amber-400/80',
  danger: 'ring-red-400/80',
};

/**
 * Pastille flottante affichée quand le panneau est réduit.
 * Cliquer l'ouvre ; la faire glisser la déplace (seuil de 4 px).
 */
export function FloatingButton({
  phase,
  x,
  y,
  onOpen,
  onMove,
  onMoveEnd,
}: {
  phase: Phase;
  x: number;
  y: number;
  onOpen: () => void;
  onMove: (x: number, y: number) => void;
  onMoveEnd: () => void;
}) {
  const drag = useRef<{ startX: number; startY: number; originX: number; originY: number; moved: boolean } | null>(null);
  const meta = PHASE_META[phase];

  return (
    <motion.button
      type="button"
      aria-label={`Ouvrir QuickAnswer AI — ${meta.label}`}
      title={`QuickAnswer AI — ${meta.label}`}
      data-testid="qa-floating-button"
      initial={{ opacity: 0, scale: 0.8 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.8 }}
      transition={{ duration: 0.18 }}
      style={{ left: x, top: y }}
      className={cx(
        'pointer-events-auto fixed grid h-11 w-11 cursor-pointer place-items-center rounded-full',
        'bg-accent-600 text-white shadow-panel ring-2 ring-offset-2 ring-offset-white dark:bg-accent-500 dark:shadow-panel-dark dark:ring-offset-night',
        'transition-transform duration-150 hover:scale-105 focus-visible:outline-none',
        RING[meta.tone],
      )}
      onPointerDown={(e) => {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        drag.current = { startX: e.clientX, startY: e.clientY, originX: x, originY: y, moved: false };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        const dx = e.clientX - d.startX;
        const dy = e.clientY - d.startY;
        if (!d.moved && Math.hypot(dx, dy) < 4) return;
        d.moved = true;
        onMove(d.originX + dx, d.originY + dy);
      }}
      onPointerUp={() => {
        const d = drag.current;
        drag.current = null;
        if (d?.moved) onMoveEnd();
        else onOpen();
      }}
    >
      {phase === 'analyzing' || phase === 'detected' ? (
        <Loader2 size={18} className="animate-spin" />
      ) : (
        <Zap size={18} strokeWidth={2.4} fill="currentColor" />
      )}
    </motion.button>
  );
}
