import type { azure, Scope } from '../../azure';
import { createList as list } from '../instances/inventory.ts';
export type { InventoryList } from '../instances/inventory.ts';

export type Impact = 'vm' | 'ip' | 'both' | 'none';
type Source = Pick<typeof azure, 'list' | 'publicIps'>;
const prefix = 'azure_inventory_v1:';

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
