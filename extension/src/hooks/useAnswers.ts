import { useCallback, useEffect, useState } from 'react';
import type { HistoryEntry } from '@quickanswer/shared';
import { usePanelContext, usePanelState } from '../content/panel-context';
import { type StorageService, storage as defaultStorage } from '../services/storage';

/** Historique local des questions/réponses (chrome.storage.local, 50 max). */
export function useHistory(service: Pick<StorageService, 'getHistory' | 'onHistoryChanged' | 'clearHistory'> = defaultStorage) {
  const [history, setHistory] = useState<HistoryEntry[]>([]);

  useEffect(() => {
    let alive = true;
    service.getHistory().then((h) => alive && setHistory(h)).catch(() => undefined);
    const off = service.onHistoryChanged((h) => alive && setHistory(h));
    return () => {
      alive = false;
      off();
    };
  }, [service]);

  const clearHistory = useCallback(async () => {
    await service.clearHistory();
    setHistory([]);
  }, [service]);

  return { history, clearHistory };
}

/** Réponse courante + actions associées. */
export function useAnswers() {
  const { actions } = usePanelContext();
  const answer = usePanelState((s) => s.answer);
  const error = usePanelState((s) => s.error);
  const fromCache = usePanelState((s) => s.fromCache);
  const totalLatencyMs = usePanelState((s) => s.totalLatencyMs);
  const feedbackSent = usePanelState((s) => s.feedbackSent);
  const { history, clearHistory } = useHistory();

  return {
    answer,
    error,
    fromCache,
    totalLatencyMs,
    feedbackSent,
    history,
    clearHistory,
    retry: actions.retry,
    reportIncorrect: actions.reportIncorrect,
  };
}
