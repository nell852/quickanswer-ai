import { Zap } from 'lucide-react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

/** Primitives d'interface partagées par le panneau et la popup. */

export function cx(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

export function Logo({ size = 24 }: { size?: number }) {
  return (
    <span
      aria-hidden
      className="grid shrink-0 place-items-center rounded-[7px] bg-accent-600 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.18)] dark:bg-accent-500"
      style={{ width: size, height: size }}
    >
      <Zap size={Math.round(size * 0.56)} strokeWidth={2.4} fill="currentColor" />
    </span>
  );
}

export function Wordmark() {
  return (
    <span className="truncate text-[13px] font-semibold tracking-[-0.01em] text-zinc-900 dark:text-zinc-50">
      QuickAnswer <span className="text-accent-600 dark:text-accent-400">AI</span>
    </span>
  );
}

export function IconButton({
  label,
  children,
  className,
  active,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cx(
        'inline-flex h-7 min-w-7 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition-colors duration-150',
        'hover:bg-zinc-900/[0.05] hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/50',
        'disabled:pointer-events-none disabled:opacity-40',
        'dark:text-zinc-400 dark:hover:bg-white/[0.07] dark:hover:text-zinc-100',
        active && 'bg-zinc-900/[0.06] text-zinc-900 dark:bg-white/[0.08] dark:text-zinc-100',
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}

export function Button({
  children,
  variant = 'secondary',
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger' }) {
  return (
    <button
      type="button"
      className={cx(
        'inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-3 text-[12.5px] font-medium transition-colors duration-150',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/50 disabled:pointer-events-none disabled:opacity-50',
        variant === 'primary' &&
          'bg-accent-600 text-white shadow-soft hover:bg-accent-700 dark:bg-accent-500 dark:hover:bg-accent-400',
        variant === 'secondary' &&
          'border border-zinc-200 bg-white text-zinc-800 shadow-soft hover:bg-zinc-50 dark:border-white/10 dark:bg-white/[0.04] dark:text-zinc-100 dark:hover:bg-white/[0.08]',
        variant === 'ghost' &&
          'text-zinc-600 hover:bg-zinc-900/[0.05] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.07] dark:hover:text-zinc-100',
        variant === 'danger' &&
          'text-red-600 hover:bg-red-500/10 dark:text-red-400 dark:hover:bg-red-500/15',
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full transition-colors duration-200',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/50 disabled:opacity-50',
        checked ? 'bg-accent-600 dark:bg-accent-500' : 'bg-zinc-300 dark:bg-zinc-700',
      )}
    >
      <span
        className={cx(
          'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform duration-200',
          checked ? 'translate-x-[16px]' : 'translate-x-[2px]',
        )}
      />
    </button>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: Array<{ value: T; label: string; icon?: ReactNode }>;
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-flex rounded-lg bg-zinc-900/[0.05] p-0.5 dark:bg-white/[0.06]"
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cx(
            'inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium transition-all duration-150',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/50',
            value === o.value
              ? 'bg-white text-zinc-900 shadow-soft dark:bg-zinc-700 dark:text-white'
              : 'text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200',
          )}
        >
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2">
      <div className="min-w-0">
        <div className="text-[12.5px] font-medium text-zinc-800 dark:text-zinc-200">{label}</div>
        {hint && <div className="mt-0.5 text-[11px] leading-snug text-zinc-500 dark:text-zinc-400">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

/** Champ de saisie sans largeur imposée (à combiner avec w-full, w-14…). */
export const inputBaseClass = cx(
  'h-8 rounded-lg border border-zinc-200 bg-white px-2.5 text-[12.5px] text-zinc-900 placeholder:text-zinc-400',
  'transition-colors focus:border-accent-500 focus:outline-none focus:ring-2 focus:ring-accent-500/20',
  'dark:border-white/10 dark:bg-white/[0.04] dark:text-zinc-100 dark:placeholder:text-zinc-500',
);

export const inputClass = cx(inputBaseClass, 'w-full');

export function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <h3 className="mb-1 mt-3 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-zinc-400 first:mt-0 dark:text-zinc-500">
      {children}
    </h3>
  );
}

export function formatLatency(ms: number | null | undefined): string {
  if (ms == null) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} s`;
}

export function formatRelative(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return "à l'instant";
  const m = Math.round(s / 60);
  if (m < 60) return `il y a ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `il y a ${h} h`;
  return new Date(at).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
}

export const PROVIDER_LABEL: Record<string, string> = { groq: 'Groq', gemini: 'Gemini', openrouter: 'OpenRouter', xai: 'Grok', anthropic: 'Claude' };

export const LANGUAGE_LABEL: Record<string, string> = {
  auto: 'Automatique',
  fr: 'Français',
  en: 'English',
  es: 'Español',
  de: 'Deutsch',
  it: 'Italiano',
  pt: 'Português',
};
