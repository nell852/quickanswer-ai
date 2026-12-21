import { usePanelContext, usePanelState } from '../content/panel-context';

/** État de la détection automatique dans la page courante. */
export function useQuestionDetection() {
  const { actions } = usePanelContext();
  const phase = usePanelState((s) => s.phase);
  const question = usePanelState((s) => s.question);
  const monitoring = usePanelState((s) => s.monitoring);
  const connection = usePanelState((s) => s.connection);
  const backend = usePanelState((s) => s.backend);
  const host = usePanelState((s) => s.host);
  const site = usePanelState((s) => s.site);
  const settings = usePanelState((s) => s.settings);

  return {
    phase,
    question,
    monitoring,
    connection,
    backend,
    host,
    site,
    settings,
    startMonitoring: actions.startMonitoring,
    stopMonitoring: actions.stopMonitoring,
    refreshHealth: actions.refreshHealth,
    close: actions.close,
  };
}
