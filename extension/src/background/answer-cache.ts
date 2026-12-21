import type { AnswerResult } from '@quickanswer/shared';

/**
 * Cache des réponses déjà obtenues, persisté dans chrome.storage.session :
 * il survit aux redémarrages du service worker (MV3 l'arrête après ~30 s
 * d'inactivité) mais est effacé à la fermeture du navigateur.
 */
export const ANSWER_CACHE_KEY = 'qa_answer_cache';

type Entries = Record<string, { result: AnswerResult; at: number }>;

export class AnswerCache {
  private memory: Entries | null = null;
  private loading: Promise<Entries> | null = null;

  constructor(
    private readonly area: chrome.storage.StorageArea,
    private readonly maxEntries = 200,
    private readonly ttlMs = 6 * 60 * 60 * 1000,
    private readonly now: () => number = Date.now,
  ) {}

  private async load(): Promise<Entries> {
    if (this.memory) return this.memory;
    if (!this.loading) {
      this.loading = this.area.get(ANSWER_CACHE_KEY).then((data) => {
        const raw = data[ANSWER_CACHE_KEY];
        this.memory = raw && typeof raw === 'object' ? (raw as Entries) : {};
        return this.memory;
      });
    }
    return this.loading;
  }

  async get(hash: string): Promise<AnswerResult | null> {
    const entries = await this.load();
    const entry = entries[hash];
    if (!entry) return null;
    if (this.now() - entry.at > this.ttlMs) {
      delete entries[hash];
      return null;
    }
    return entry.result;
  }

  async set(hash: string, result: AnswerResult): Promise<void> {
    const entries = await this.load();
    entries[hash] = { result, at: this.now() };
    const keys = Object.keys(entries);
    if (keys.length > this.maxEntries) {
      keys
        .sort((a, b) => (entries[a]?.at ?? 0) - (entries[b]?.at ?? 0))
        .slice(0, keys.length - this.maxEntries)
        .forEach((k) => delete entries[k]);
    }
    await this.area.set({ [ANSWER_CACHE_KEY]: entries });
  }

  async clear(): Promise<void> {
    this.memory = {};
    await this.area.set({ [ANSWER_CACHE_KEY]: {} });
  }
}
