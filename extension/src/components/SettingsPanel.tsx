import { Monitor, Moon, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ExtensionSettings, LanguagePreference, PanelSize, SiteConfig, ThemePreference } from '@quickanswer/shared';
import { normalizeBackendUrl } from '../services/storage';
import { validateSelector } from '../utils/question-validator';
import { Button, LANGUAGE_LABEL, Row, SectionTitle, Segmented, Toggle, cx, inputBaseClass, inputClass } from './ui';

export interface SettingsPanelProps {
  settings: ExtensionSettings;
  onUpdate: (patch: Partial<ExtensionSettings>) => Promise<unknown> | void;
  /** Site courant (pour le démarrage auto et les sélecteurs CSS). */
  site?: SiteConfig | null;
  onUpdateSite?: (patch: Partial<Omit<SiteConfig, 'host'>>) => Promise<unknown> | void;
  /** Appelé après validation d'une nouvelle URL de backend (ex. demande de permission). */
  onBackendUrlChange?: (url: string) => Promise<boolean> | boolean;
  onClearHistory?: () => void;
  historyCount?: number;
  variant?: 'panel' | 'popup';
}

/** Paramètres de l'extension (partagé entre le panneau flottant et la popup). */
export function SettingsPanel({
  settings,
  onUpdate,
  site,
  onUpdateSite,
  onBackendUrlChange,
  onClearHistory,
  historyCount,
  variant = 'panel',
}: SettingsPanelProps) {
  return (
    <div className="divide-y divide-zinc-900/[0.05] dark:divide-white/[0.06]" data-testid="qa-settings">
      <div className="pb-2">
        <SectionTitle>Détection</SectionTitle>
        <Row label="Détection automatique" hint="Interrupteur global de QuickAnswer AI.">
          <Toggle checked={settings.enabled} label="Détection automatique" onChange={(v) => onUpdate({ enabled: v })} />
        </Row>
        <Row label="Faire briller la réponse" hint="Entoure la bonne proposition d'un halo lumineux sur la page.">
          <Toggle
            checked={settings.highlightOnPage}
            label="Faire briller la réponse sur la page"
            onChange={(v) => onUpdate({ highlightOnPage: v })}
          />
        </Row>
        {site && onUpdateSite && (
          <Row label="Démarrage automatique" hint={`Surveiller ${site.host} dès l'ouverture.`}>
            <Toggle
              checked={site.autoStart}
              label="Démarrage automatique"
              onChange={(v) => onUpdateSite({ autoStart: v })}
            />
          </Row>
        )}
      </div>

      <div className="py-2">
        <SectionTitle>Apparence</SectionTitle>
        <Row label="Thème">
          <Segmented<ThemePreference>
            label="Thème"
            value={settings.theme}
            onChange={(theme) => onUpdate({ theme })}
            options={[
              { value: 'light', label: 'Clair', icon: <Sun size={11} /> },
              { value: 'dark', label: 'Sombre', icon: <Moon size={11} /> },
              { value: 'system', label: 'Auto', icon: <Monitor size={11} /> },
            ]}
          />
        </Row>
        <Row label="Taille du panneau">
          <Segmented<PanelSize>
            label="Taille du panneau"
            value={settings.panelSize}
            onChange={(panelSize) => onUpdate({ panelSize })}
            options={[
              { value: 'compact', label: 'S' },
              { value: 'comfortable', label: 'M' },
              { value: 'large', label: 'L' },
            ]}
          />
        </Row>
        <Row label="Langue préférée" hint="Utilisée si la langue de la question n'est pas reconnue.">
          <select
            aria-label="Langue préférée"
            value={settings.preferredLanguage}
            onChange={(e) => onUpdate({ preferredLanguage: e.target.value as LanguagePreference })}
            className={cx(inputBaseClass, 'w-[124px] cursor-pointer pr-1')}
          >
            {Object.entries(LANGUAGE_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Row>
      </div>

      <BackendSection settings={settings} onUpdate={onUpdate} onBackendUrlChange={onBackendUrlChange} />

      {site && onUpdateSite && <SelectorsSection site={site} onUpdateSite={onUpdateSite} />}

      {onClearHistory && (
        <div className="pt-2">
          <SectionTitle>Données</SectionTitle>
          <Row
            label="Historique local"
            hint={historyCount !== undefined ? `${historyCount} entrée${historyCount > 1 ? 's' : ''} sur cet ordinateur.` : undefined}
          >
            <Button variant="danger" className="h-7 px-2.5 text-[12px]" onClick={onClearHistory} disabled={historyCount === 0}>
              Effacer
            </Button>
          </Row>
        </div>
      )}

      {variant === 'panel' && (
        <p className="pt-3 text-[11px] leading-snug text-zinc-400 dark:text-zinc-500">
          La liste des sites autorisés se gère depuis l'icône QuickAnswer AI de la barre d'outils.
        </p>
      )}
    </div>
  );
}

function BackendSection({
  settings,
  onUpdate,
  onBackendUrlChange,
}: Pick<SettingsPanelProps, 'settings' | 'onUpdate' | 'onBackendUrlChange'>) {
  const [url, setUrl] = useState(settings.backendUrl);
  const [timeout, setTimeoutValue] = useState(String(settings.timeoutMs / 1000));
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => setUrl(settings.backendUrl), [settings.backendUrl]);
  useEffect(() => setTimeoutValue(String(settings.timeoutMs / 1000)), [settings.timeoutMs]);

  const saveUrl = async () => {
    const normalized = normalizeBackendUrl(url);
    if (!normalized) {
      setMessage('URL invalide (http:// ou https:// attendu).');
      return;
    }
    if (normalized === settings.backendUrl) {
      setMessage(null);
      return;
    }
    if (onBackendUrlChange && !(await onBackendUrlChange(normalized))) {
      setMessage('Permission refusée pour ce serveur.');
      return;
    }
    await onUpdate({ backendUrl: normalized });
    setMessage('Enregistré.');
  };

  const saveTimeout = () => {
    const seconds = Number(timeout.replace(',', '.'));
    if (!Number.isFinite(seconds) || seconds < 2 || seconds > 60) {
      setMessage('Délai entre 2 et 60 secondes.');
      return;
    }
    void onUpdate({ timeoutMs: Math.round(seconds * 1000) });
    setMessage(null);
  };

  return (
    <div className="py-2">
      <SectionTitle>Serveur</SectionTitle>
      <label className="mb-1 block pt-1 text-[12.5px] font-medium text-zinc-800 dark:text-zinc-200" htmlFor="qa-backend-url">
        URL du backend
      </label>
      <div className="flex gap-1.5">
        <input
          id="qa-backend-url"
          className={inputClass}
          value={url}
          spellCheck={false}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void saveUrl()}
          placeholder="http://localhost:3000"
        />
        <Button className="h-8 shrink-0" onClick={() => void saveUrl()}>
          OK
        </Button>
      </div>
      <Row label="Délai maximal" hint="Au-delà, la requête est abandonnée.">
        <div className="flex items-center gap-1">
          <input
            aria-label="Délai maximal en secondes"
            className={cx(inputBaseClass, 'w-14 text-right tabular-nums')}
            value={timeout}
            inputMode="decimal"
            onChange={(e) => setTimeoutValue(e.target.value)}
            onBlur={saveTimeout}
            onKeyDown={(e) => e.key === 'Enter' && saveTimeout()}
          />
          <span className="text-[12px] text-zinc-500">s</span>
        </div>
      </Row>
      {message && <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{message}</p>}
      <p className="mt-1 text-[11px] leading-snug text-zinc-400 dark:text-zinc-500">
        Les clés Claude / Grok / Gemini / Groq / OpenRouter sont configurées uniquement sur le serveur.
      </p>
    </div>
  );
}

function SelectorsSection({
  site,
  onUpdateSite,
}: {
  site: SiteConfig;
  onUpdateSite: NonNullable<SettingsPanelProps['onUpdateSite']>;
}) {
  const [question, setQuestion] = useState(site.questionSelector ?? '');
  const [choices, setChoices] = useState(site.choicesSelector ?? '');
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    setQuestion(site.questionSelector ?? '');
    setChoices(site.choicesSelector ?? '');
  }, [site.host, site.questionSelector, site.choicesSelector]);

  const qValid = validateSelector(question);
  const cValid = validateSelector(choices);

  const save = async () => {
    if (qValid === false || cValid === false) {
      setStatus('Sélecteur CSS invalide.');
      return;
    }
    await onUpdateSite({ questionSelector: question.trim() || undefined, choicesSelector: choices.trim() || undefined });
    setStatus('Sélecteurs enregistrés.');
  };

  return (
    <div className="py-2">
      <SectionTitle>Sélecteurs CSS · {site.host}</SectionTitle>
      <p className="mb-2 text-[11px] leading-snug text-zinc-500 dark:text-zinc-400">
        Optionnel. Laissez vide pour la détection automatique.
      </p>
      <div className="space-y-1.5">
        <input
          aria-label="Sélecteur de la question"
          className={cx(inputClass, 'font-mono text-[11.5px]', qValid === false && 'border-red-400 focus:border-red-500')}
          placeholder="Question — ex. .quiz-question h2"
          value={question}
          spellCheck={false}
          onChange={(e) => setQuestion(e.target.value)}
        />
        <input
          aria-label="Sélecteur des propositions"
          className={cx(inputClass, 'font-mono text-[11.5px]', cValid === false && 'border-red-400 focus:border-red-500')}
          placeholder="Propositions — ex. .answers button"
          value={choices}
          spellCheck={false}
          onChange={(e) => setChoices(e.target.value)}
        />
      </div>
      <div className="mt-2 flex items-center gap-2">
        <Button className="h-7 px-2.5 text-[12px]" onClick={() => void save()}>
          Enregistrer
        </Button>
        {status && <span className="text-[11px] text-zinc-500 dark:text-zinc-400">{status}</span>}
      </div>
    </div>
  );
}
