import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { AnswerResult, DetectedQuestion } from '@quickanswer/shared';
import { FloatingPanel } from '../src/components/FloatingPanel';
import { createPanelHost, mountPanel } from '../src/content/mount-panel';
import { PanelContext } from '../src/content/panel-context';
import { type PanelActions, type PanelState, createStore, initialPanelState } from '../src/content/panel-store';
import { DEFAULT_PANEL, DEFAULT_SETTINGS } from '../src/services/storage';
import type { QuickAnswerController } from '../src/content/controller';
import { setMatchMedia } from './setup';

afterEach(() => cleanup());

const noop: PanelActions = {
  startMonitoring: () => undefined,
  stopMonitoring: () => undefined,
  retry: () => undefined,
  close: () => undefined,
  reportIncorrect: async () => undefined,
  refreshHealth: async () => undefined,
};

const geometryStore = {
  getPanelGeometry: async () => DEFAULT_PANEL,
  savePanelGeometry: async () => undefined,
};

const question: DetectedQuestion = {
  requestId: 'qa_1',
  hash: 'abcdef123456',
  question: 'Quel est le plus grand océan du monde ?',
  choices: ['Océan Atlantique', 'Océan Pacifique', 'Océan Indien'],
  language: 'fr',
  detectedAt: 0,
};

const answer: AnswerResult = {
  requestId: 'qa_1',
  answer: 'Océan Pacifique',
  confidence: 0.99,
  status: 'success',
  language: 'fr',
  choiceIndex: 1,
  choiceIndices: [1],
  provider: 'groq',
  model: 'llama-3.3-70b-versatile',
  cached: false,
  latencyMs: 640,
};

function renderPanel(patch: Partial<PanelState> = {}) {
  const store = createStore<PanelState>({
    ...initialPanelState('quiz.example.com'),
    phase: 'watching',
    monitoring: true,
    connection: 'online',
    ...patch,
  });
  const utils = render(
    <PanelContext.Provider value={{ store, actions: noop }}>
      <FloatingPanel geometryStore={geometryStore} />
    </PanelContext.Provider>,
  );
  return { store, ...utils };
}

describe('11. Affichage des réponses dans le panneau', () => {
  it('affiche l’état d’attente puis la question, la réponse, la confiance et le temps', async () => {
    const { store } = renderPanel();
    expect(await screen.findByText("En attente d'une question…")).toBeTruthy();
    expect(screen.getByRole('status').getAttribute('data-phase')).toBe('watching');

    act(() => store.setState({ phase: 'analyzing', question }));
    expect(await screen.findByText('Analyse en cours')).toBeTruthy();
    expect(screen.getByTestId('qa-question').textContent).toBe(question.question);

    act(() => store.setState({ phase: 'answered', answer, totalLatencyMs: 1240 }));
    expect((await screen.findByTestId('qa-answer')).textContent).toBe('Océan Pacifique');
    expect(screen.getByTestId('qa-confidence').textContent).toBe('99%');
    expect(screen.getByTestId('qa-latency').textContent).toBe('1,24 s');
    expect(screen.getByText(/Groq · llama-3.3-70b-versatile/)).toBeTruthy();
    // La bonne proposition est surlignée.
    const correct = document.querySelector('[data-correct]');
    expect(correct?.textContent).toContain('Océan Pacifique');
  });

  it('signale une réponse incertaine', async () => {
    renderPanel({ phase: 'uncertain', question, answer: { ...answer, confidence: 0.42, status: 'uncertain' } });
    expect(await screen.findByText('Réponse incertaine — à vérifier')).toBeTruthy();
  });

  it('affiche les erreurs réseau / API sans réponse inventée', async () => {
    renderPanel({
      phase: 'api_unavailable',
      question,
      error: { code: 'API_UNAVAILABLE', message: 'Les fournisseurs IA sont temporairement indisponibles.' },
    });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('API indisponible', { selector: 'div' })).toBeTruthy();
    expect(screen.queryByTestId('qa-answer')).toBeNull();
    expect(screen.getByText('Réessayer')).toBeTruthy();
  });

  it('affiche l’état "Extension désactivée"', async () => {
    renderPanel({ phase: 'disabled', settings: { ...DEFAULT_SETTINGS, enabled: false } });
    expect(await screen.findByText('Extension désactivée', { selector: 'p' })).toBeTruthy();
  });

  it('se masque quand le panneau est fermé', async () => {
    const { store } = renderPanel();
    await screen.findByTestId('qa-panel');
    act(() => store.setState({ visible: false }));
    expect(screen.queryByTestId('qa-panel')).toBeNull();
  });
});

describe('12. Mode sombre', () => {
  it('applique le thème sombre choisi', async () => {
    renderPanel({ settings: { ...DEFAULT_SETTINGS, theme: 'dark' } });
    const root = await screen.findByTestId('qa-root');
    expect(root.getAttribute('data-theme')).toBe('dark');
    expect(root.classList.contains('dark')).toBe(true);
  });

  it('suit le thème du système en mode "system"', async () => {
    setMatchMedia(true);
    renderPanel({ settings: { ...DEFAULT_SETTINGS, theme: 'system' } });
    expect((await screen.findByTestId('qa-root')).classList.contains('dark')).toBe(true);
  });

  it('reste clair en mode "light" même si le système est sombre', async () => {
    setMatchMedia(true);
    renderPanel({ settings: { ...DEFAULT_SETTINGS, theme: 'light' } });
    const root = await screen.findByTestId('qa-root');
    expect(root.getAttribute('data-theme')).toBe('light');
    expect(root.classList.contains('dark')).toBe(false);
  });
});

describe('Isolation Shadow DOM', () => {
  it('monte le panneau dans un Shadow DOM avec ses propres styles', async () => {
    const store = createStore<PanelState>({ ...initialPanelState('quiz.example.com'), phase: 'watching', monitoring: true });
    const controller = { store, actions: noop } as unknown as QuickAnswerController;
    const { host, mountPoint } = createPanelHost(document);
    const mounted = mountPanel(controller, host, mountPoint);

    expect(document.documentElement.contains(host)).toBe(true);
    expect(host.style.zIndex).toBe('2147483647');
    const shadow = host.shadowRoot!;
    expect(shadow.querySelector('style')).toBeTruthy();
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(shadow.querySelector('[data-testid="qa-panel"]')).toBeTruthy();
    // Les styles du site ne s'appliquent pas à l'intérieur.
    expect(document.querySelector('[data-testid="qa-panel"]')).toBeNull();
    expect(mounted.contains(host)).toBe(true);
    act(() => mounted.unmount());
    expect(document.documentElement.contains(host)).toBe(false);
  });
});
