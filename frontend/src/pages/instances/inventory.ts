import { readSession, replaceSnapshot } from '../../storage.ts';

type Snapshot<T> = {
  data?: T;
  updatedAt?: number;
  error?: string;
  stale: boolean;
  loading: boolean;
};

type Query<T> = (current: () => boolean) => Promise<T>;

export function createList<T>(key: string, query: Query<T>) {
  let snapshot: Snapshot<T> | undefined;
  let pending: Promise<void> | undefined;
  let revision = 0;
  let disposed = false;
  const listeners = new Set<() => void>();

  // A region owns several independent lists. Restore only the ones in use.
  function get(): Snapshot<T> {
    if (!snapshot) {
      const saved = readSession<{ snapshot?: Snapshot<T> }>(key, {}).snapshot;
      snapshot = saved && saved.loading === false && typeof saved.stale === 'boolean' &&
        (saved.stale || saved.data !== undefined || typeof saved.error === 'string')
        ? saved : { stale: true, loading: false };
    }
    return snapshot;
  }

  function publish(next: Snapshot<T>) {
    snapshot = next;
    // A reload must never restore a request as still running.
    if (!next.loading) replaceSnapshot(key, { snapshot: next });
    listeners.forEach((listener) => listener());
  }
  function load(force = false, fetch: Query<T> = query): Promise<void> {
    if (pending) return pending;
    if (disposed || (!force && !get().stale)) return Promise.resolve();
    const request = ++revision;
    pending = Promise.resolve()
      .then(() => {
        if (request === revision) return fetch(() => request === revision);
      })
      .then(
        (data) => {
          if (request !== revision) return;
          pending = undefined;
          publish({ data, updatedAt: Date.now(), stale: false, loading: false });
        },
        (err) => {
          if (request !== revision) return;
          pending = undefined;
          // Keep the last successful list and require an explicit retry, even
          // after switching views. An empty list is also a valid result.
          publish({
            ...get(),
            error: String(err?.message || err),
            stale: false,
            loading: false,
          });
        }
      );
    publish({ ...get(), loading: true, error: undefined });
    return pending;
  }
  return {
    get,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    revision: () => revision,
    pending: () => pending,
    load,
    refresh: () => load(true),
    refreshWith: (fetch: Query<T>) => load(true, fetch),
    seed(data: T, expected: number, updatedAt = Date.now()) {
      if (disposed || revision !== expected || pending) return;
      ++revision;
      publish({ data, updatedAt, stale: false, loading: false });
    },
    invalidate() {
      if (disposed) return;
      ++revision;
      pending = undefined;
      publish({ ...get(), stale: true, loading: false, error: undefined });
    },
    dispose() {
      disposed = true;
      ++revision;
      pending = undefined;
      snapshot = { stale: true, loading: false };
      listeners.clear();
    },
  };
}

export type InventoryList<T> = Pick<ReturnType<typeof createList<T>>, 'subscribe' | 'get' | 'load'>;
