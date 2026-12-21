import { createContext, useContext, useSyncExternalStore } from 'react';
import type { PanelActions, PanelState, Store } from './panel-store';

export interface PanelContextValue {
  store: Store<PanelState>;
  actions: PanelActions;
}

export const PanelContext = createContext<PanelContextValue | null>(null);

export function usePanelContext(): PanelContextValue {
  const ctx = useContext(PanelContext);
  if (!ctx) throw new Error('PanelContext manquant.');
  return ctx;
}

/** Lecture d'une tranche de l'état (re-rendu seulement si elle change). */
export function usePanelState<T>(selector: (s: PanelState) => T): T {
  const { store } = usePanelContext();
  return useSyncExternalStore(store.subscribe, () => selector(store.getState()));
}
