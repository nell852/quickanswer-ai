import { questionFingerprint } from '../utils/text-normalizer';

/**
 * Évite de traiter plusieurs fois la même question :
 *  - la question actuellement affichée n'est jamais renvoyée ;
 *  - une question revue dans une courte fenêtre (clignotement, re-rendu
 *    React…) est ignorée ;
 *  - les questions déjà vues dans la session sont mémorisées (leur réponse
 *    est alors servie depuis le cache local, sans appel réseau).
 */
export class DuplicateManager {
  private current: string | null = null;
  private readonly recent = new Map<string, number>();

  constructor(
    private readonly windowMs = 1500,
    private readonly maxEntries = 300,
    private readonly now: () => number = Date.now,
  ) {}

  fingerprint(question: string, choices: string[], context = ''): string {
    return questionFingerprint(question, choices, context);
  }

  get currentHash(): string | null {
    return this.current;
  }

  shouldProcess(hash: string): boolean {
    if (hash === this.current) return false;
    const last = this.recent.get(hash);
    if (last !== undefined && this.now() - last < this.windowMs) return false;
    return true;
  }

  markProcessed(hash: string): void {
    this.current = hash;
    this.recent.delete(hash);
    this.recent.set(hash, this.now());
    while (this.recent.size > this.maxEntries) {
      const oldest = this.recent.keys().next().value;
      if (oldest === undefined) break;
      this.recent.delete(oldest);
    }
  }

  seenInSession(hash: string): boolean {
    return this.recent.has(hash);
  }

  /** La question courante a disparu : la même question pourra être retraitée. */
  releaseCurrent(): void {
    this.current = null;
  }

  reset(): void {
    this.current = null;
    this.recent.clear();
  }
}
