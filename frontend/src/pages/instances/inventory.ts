import { readSession, writeSession } from '../../storage.ts';

type Snapshot<T> = {
  data?: T;
  updatedAt?: number;
  error?: string;
  stale: boolean;
  loading: boolean;
};

export function createList<T>(key: string, query: (current: () => boolean) => Promise<T>) {
  const saved = readSession<{ snapshot?: Snapshot<T> }>(key, {}).snapshot;
  let snapshot: Snapshot<T> = saved ?? { stale: true, loading: false };
  let pending: Promise<void> | undefined;
  let revision = 0;
  let disposed = false;
  const listeners = new Set<() => void>();

  function publish(next: Snapshot<T>) {
    snapshot = next;
    // A reload must never restore a request as still running.
    if (!next.loading) writeSession(key, { snapshot: next });
    listeners.forEach((listener) => listener());
  }
  function load(force = false): Promise<void> {
    if (pending) return pending;
    if (disposed || (!force && !snapshot.stale)) return Promise.resolve();
    const request = ++revision;
    pending = Promise.resolve()
      .then(() => query(() => request === revision))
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
            ...snapshot,
            error: String(err?.message || err),
            stale: false,
            loading: false,
          });
        }
      );
    publish({ ...snapshot, loading: true, error: undefined });
    return pending;
  }
  return {
    get: () => snapshot,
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
    seed(data: T, expected: number) {
      if (disposed || revision !== expected || pending) return;
      ++revision;
      publish({ data, updatedAt: Date.now(), stale: false, loading: false });
    },
    invalidate() {
      if (disposed) return;
      ++revision;
      pending = undefined;
      publish({ ...snapshot, stale: true, loading: false, error: undefined });
    },
    dispose() {
      disposed = true;
      ++revision;
      pending = undefined;
      listeners.clear();
    },
  };
}

export type InventoryList<T> = Pick<ReturnType<typeof createList<T>>, 'subscribe' | 'get' | 'load'>;
