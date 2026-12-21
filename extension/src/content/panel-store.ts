import type {
  AnswerResult,
  BackendStatus,
  ClientError,
  DetectedQuestion,
  ExtensionSettings,
  SiteConfig,
} from '@quickanswer/shared';
import { DEFAULT_SETTINGS } from '../services/storage';

/** États visuels du panneau. */
export type Phase =
  | 'initializing'
  | 'watching'
  | 'paused'
  | 'detected'
  | 'analyzing'
  | 'answered'
  | 'uncertain'
  | 'network_error'
  | 'api_unavailable'
  | 'disabled';

export type Connection = 'checking' | 'online' | 'degraded' | 'offline';

export interface PanelState {
  phase: Phase;
  connection: Connection;
  backend: BackendStatus | null;
  question: DetectedQuestion | null;
  answer: AnswerResult | null;
  fromCache: boolean;
  error: ClientError | null;
  /** Temps réel mesuré entre la détection et l'affichage de la réponse. */
  totalLatencyMs: number | null;
  monitoring: boolean;
  visible: boolean;
  feedbackSent: boolean;
  host: string;
  site: SiteConfig | null;
  settings: ExtensionSettings;
}

export interface Store<T> {
  getState(): T;
  setState(patch: Partial<T> | ((s: T) => Partial<T>)): void;
  subscribe(listener: () => void): () => void;
}

export function createStore<T extends object>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    setState(patch) {
      const next = typeof patch === 'function' ? patch(state) : patch;
      state = { ...state, ...next };
      listeners.forEach((l) => l());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function initialPanelState(host: string): PanelState {
  return {
    phase: 'initializing',
    connection: 'checking',
    backend: null,
    question: null,
    answer: null,
    fromCache: false,
    error: null,
    totalLatencyMs: null,
    monitoring: false,
    visible: true,
    feedbackSent: false,
    host,
    site: null,
    settings: DEFAULT_SETTINGS,
  };
}

/** Actions déclenchables depuis l'interface. */
export interface PanelActions {
  startMonitoring(): void;
  stopMonitoring(): void;
  retry(): void;
  close(): void;
  reportIncorrect(): Promise<void>;
  refreshHealth(): Promise<void>;
}
