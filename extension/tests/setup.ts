import { afterEach, beforeEach } from 'vitest';
import { installChromeMock } from './chrome-mock';

beforeEach(() => {
  installChromeMock();
  if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
    setMatchMedia(false);
  }
});

afterEach(() => {
  if (typeof document !== 'undefined') document.body.innerHTML = '';
});

/** Simule prefers-color-scheme (dark = true). */
export function setMatchMedia(dark: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: dark && query.includes('dark'),
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}
