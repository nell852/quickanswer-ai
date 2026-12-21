/**
 * Implémentation en mémoire de la partie de l'API chrome.* utilisée par
 * l'extension (storage avec événements onChanged, runtime, permissions,
 * scripting, tabs). Permet de tester la logique réelle sans navigateur.
 */
import { vi } from 'vitest';
import manifest from '../manifest.json';

type Listener = (...args: any[]) => any;

class FakeEvent {
  listeners = new Set<Listener>();
  addListener = (l: Listener) => void this.listeners.add(l);
  removeListener = (l: Listener) => void this.listeners.delete(l);
  hasListener = (l: Listener) => this.listeners.has(l);
  emit(...args: unknown[]) {
    this.listeners.forEach((l) => l(...args));
  }
}

function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

export class FakeStorageArea {
  data: Record<string, unknown> = {};
  constructor(
    private readonly name: string,
    private readonly onChanged: FakeEvent,
  ) {}

  async get(keys?: string | string[] | null): Promise<Record<string, unknown>> {
    if (keys == null) return clone(this.data);
    const list = Array.isArray(keys) ? keys : [keys];
    const out: Record<string, unknown> = {};
    for (const k of list) if (k in this.data) out[k] = clone(this.data[k]);
    return out;
  }

  async set(items: Record<string, unknown>): Promise<void> {
    const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
    for (const [k, v] of Object.entries(items)) {
      changes[k] = { oldValue: clone(this.data[k]), newValue: clone(v) };
      this.data[k] = clone(v);
    }
    this.onChanged.emit(changes, this.name);
  }

  async remove(keys: string | string[]): Promise<void> {
    for (const k of Array.isArray(keys) ? keys : [keys]) delete this.data[k];
  }

  async clear(): Promise<void> {
    this.data = {};
  }
}

const DECLARED_ORIGINS: string[] = [
  ...((manifest as { host_permissions?: string[] }).host_permissions ?? []),
  ...((manifest as { optional_host_permissions?: string[] }).optional_host_permissions ?? []),
];

/** Vrai si le motif est inclus dans une seule entrée déclarée (règle de Chrome). */
function isDeclaredOrigin(pattern: string): boolean {
  const m = /^(\*|https?):\/\/([^/]+)\/\*$/.exec(pattern);
  if (!m) return false;
  const [, scheme = '', host = ''] = m;
  return DECLARED_ORIGINS.some((declared) => {
    const d = /^(\*|https?):\/\/([^/]+)\/\*$/.exec(declared);
    if (!d) return false;
    const [, dScheme = '', dHost = ''] = d;
    const schemeOk = dScheme === '*' || dScheme === scheme;
    const hostOk = dHost === '*' || dHost === host || (dHost.startsWith('*.') && host.endsWith(dHost.slice(1)));
    return schemeOk && hostOk;
  });
}

export function createChromeMock(extensionId = 'testextensionid') {
  const storageChanged = new FakeEvent();
  const local = new FakeStorageArea('local', storageChanged);
  const session = new FakeStorageArea('session', storageChanged);
  const granted = new Set<string>(['http://localhost/*', 'http://127.0.0.1/*']);
  const registered = new Map<string, chrome.scripting.RegisteredContentScript>();

  const chromeMock = {
    runtime: {
      id: extensionId as string | undefined,
      getURL: (path: string) => `chrome-extension://${extensionId}/${path}`,
      /** À remplacer dans les tests pour router vers le service worker. */
      sendMessage: vi.fn(async (_message: unknown): Promise<unknown> => undefined),
      onMessage: new FakeEvent(),
      onInstalled: new FakeEvent(),
      onStartup: new FakeEvent(),
    },
    storage: {
      local,
      session,
      onChanged: storageChanged,
    },
    permissions: {
      granted,
      contains: vi.fn(async ({ origins = [] }: { origins?: string[] }) => origins.every((o) => granted.has(o))),
      request: vi.fn(async ({ origins = [] }: { origins?: string[] }) => {
        // Comme Chrome : chaque motif doit être inclus dans UNE entrée du manifest.
        if (!origins.every(isDeclaredOrigin)) {
          throw new Error('Only permissions specified in the manifest may be requested.');
        }
        origins.forEach((o) => granted.add(o));
        return true;
      }),
      remove: vi.fn(async ({ origins = [] }: { origins?: string[] }) => {
        origins.forEach((o) => granted.delete(o));
        return true;
      }),
      onAdded: new FakeEvent(),
      onRemoved: new FakeEvent(),
    },
    scripting: {
      registered,
      getRegisteredContentScripts: vi.fn(async ({ ids }: { ids?: string[] } = {}) =>
        [...registered.values()].filter((s) => !ids || ids.includes(s.id)),
      ),
      registerContentScripts: vi.fn(async (scripts: chrome.scripting.RegisteredContentScript[]) => {
        for (const s of scripts) {
          if (registered.has(s.id)) throw new Error(`Duplicate script ID '${s.id}'`);
          registered.set(s.id, s);
        }
      }),
      updateContentScripts: vi.fn(async (scripts: chrome.scripting.RegisteredContentScript[]) => {
        for (const s of scripts) registered.set(s.id, { ...registered.get(s.id)!, ...s });
      }),
      unregisterContentScripts: vi.fn(async ({ ids }: { ids?: string[] } = {}) => {
        (ids ?? [...registered.keys()]).forEach((id) => registered.delete(id));
      }),
      executeScript: vi.fn(async () => []),
    },
    tabs: {
      query: vi.fn(async () => []),
      sendMessage: vi.fn(async () => undefined),
    },
  };
  return chromeMock;
}

export type ChromeMock = ReturnType<typeof createChromeMock>;

export function installChromeMock(id?: string): ChromeMock {
  const mock = createChromeMock(id);
  (globalThis as unknown as { chrome: unknown }).chrome = mock;
  return mock;
}
