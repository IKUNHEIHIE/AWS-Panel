import type { azure, Scope } from '../../azure';
import { readSession, writeSession } from '../../storage.ts';

export type Impact = 'vm' | 'ip' | 'both' | 'none';
type Source = Pick<typeof azure, 'list' | 'publicIps'>;
type Snapshot<T> = {
  data?: T;
  updatedAt?: number;
  error?: string;
  stale: boolean;
  loading: boolean;
};

const prefix = 'azure_inventory_v1:';

function list<T>(key: string, query: (current: () => boolean) => Promise<T>) {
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

function scopedLists(scope: Scope, key: string, source: Source) {
  const ip = list(key + ':ip', () => source.publicIps(scope));
  const vm = list(key + ':vm', async (current) => {
    const revision = ip.revision();
    const { public_ips, ...result } = await source.list(scope);
    if (current() && Array.isArray(public_ips)) ip.seed(public_ips, revision);
    return result;
  });
  return {
    vm,
    ip: {
      ...ip,
      async load() {
        // Switching pages during a VM query can reuse that very response.
        if (ip.get().stale && vm.pending()) await vm.pending();
        return ip.load();
      },
    },
    invalidate(impact: Impact) {
      if (impact === 'both' || impact === 'vm') vm.invalidate();
      if (impact === 'both' || impact === 'ip') ip.invalidate();
    },
    dispose() {
      vm.dispose();
      ip.dispose();
    },
  };
}

export function createInventoryCache(source: Source) {
  const entries = new Map<string, ReturnType<typeof scopedLists>>();
  return {
    forScope({ account_id, subscription }: Scope) {
      const key = prefix + account_id + ':' + subscription;
      let entry = entries.get(key);
      if (!entry) {
        entry = scopedLists({ account_id, subscription }, key, source);
        entries.set(key, entry);
      }
      return entry;
    },
    clear(accountId?: string) {
      const match = accountId ? prefix + accountId + ':' : prefix;
      for (const [key, entry] of entries) {
        if (!key.startsWith(match)) continue;
        entry.dispose();
        entries.delete(key);
      }
      try {
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
          const key = sessionStorage.key(i);
          if (key?.startsWith(match)) sessionStorage.removeItem(key);
        }
      } catch {
        // Storage may be disabled. The in-memory cache has still been cleared.
      }
    },
  };
}
export type InventoryList<T> = Pick<ReturnType<typeof list<T>>, 'subscribe' | 'get' | 'load'>;
