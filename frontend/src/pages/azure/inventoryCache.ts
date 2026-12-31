import type { azure, AzureAccount, AzureVM, Scope } from '../../azure';
import { clearSessionWhere, readSession, writeSession } from '../../storage.ts';
import { createList as list } from '../instances/inventory.ts';
export type { InventoryList } from '../instances/inventory.ts';

export type Impact = 'vm' | 'ip' | 'both' | 'idle' | 'none';
type Source = Pick<typeof azure, 'list' | 'publicIps' | 'idle'>;
const prefix = 'azure_inventory_v1:';

// A rename or a new default subscription does not affect cached inventories.
export function canReuseInventory(previous: AzureAccount, saved: AzureAccount) {
  if (
    previous.id !== saved.id ||
    previous.tenant !== saved.tenant ||
    previous.app_id !== saved.app_id ||
    previous.proxy_id !== saved.proxy_id
  ) return false;
  const accessible = new Set(saved.subscriptions.map((s) => s.id));
  return previous.subscriptions.every((sub) => accessible.has(sub.id));
}

function regionCounts(vms: Pick<AzureVM, 'region'>[]) {
  const counts = new Map<string, number>();
  for (const vm of vms) {
    const code = vm.region?.trim().toLowerCase();
    if (code) counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts].sort(([a, n], [b, m]) => m - n || a.localeCompare(b));
}

function scopedLists(scope: Scope, key: string, source: Source) {
  const regionKey = key + ':region';
  let lastRegion = readSession<{ region?: string }>(regionKey, {}).region;
  const idle = list(key + ':idle', () => source.idle(scope));
  const ip = list(key + ':ip', () => source.publicIps(scope));
  const query = (overview: boolean) => async (current: () => boolean) => {
    const revision = ip.revision();
    const scanRevision = idle.revision();
    const { public_ips, idle: scan, ...result } = await source.list(scope, overview);
    if (current() && Array.isArray(public_ips)) ip.seed(public_ips, revision);
    if (current() && scan) idle.seed(scan, scanRevision);
    return result;
  };
  const vm = list(key + ':vm', query(false));
  return {
    vm,
    idle,
    refreshOverview: () => vm.refreshWith(query(true)),
    rememberRegion(region?: string) {
      if (!region) return;
      lastRegion = region;
      writeSession(regionKey, { region });
    },
    preferredRegion(available: { value: string }[], filter?: string, legacy?: string) {
      const allowed = new Set(available.map((r) => r.value));
      if (filter && allowed.has(filter)) return filter;
      if (lastRegion && allowed.has(lastRegion)) return lastRegion;
      const { data, stale, error } = vm.get();
      if (data && !stale && !error) {
        const match = regionCounts(data.vms).find(([code]) => allowed.has(code));
        if (match) return match[0];
      }
      return legacy && allowed.has(legacy) ? legacy : undefined;
    },
    ip: {
      ...ip,
      async load() {
        // Switching pages during a VM query can reuse that very response.
        if (ip.get().stale && vm.pending()) await vm.pending();
        return ip.load();
      },
    },
    invalidate(impact: Impact) {
      if (impact !== 'none') idle.invalidate();
      if (impact === 'both' || impact === 'vm') vm.invalidate();
      if (impact === 'both' || impact === 'ip') ip.invalidate();
    },
    dispose() {
      idle.dispose();
      vm.dispose();
      ip.dispose();
    },
  };
}

export function createInventoryCache(source: Source) {
  const entries = new Map<string, ReturnType<typeof scopedLists>>();
  function forScope({ account_id, subscription }: Scope) {
    const key = prefix + account_id + ':' + subscription;
    let entry = entries.get(key);
    if (!entry) {
      entry = scopedLists({ account_id, subscription }, key, source);
      entries.set(key, entry);
    }
    return entry;
  }
  return {
    forScope,
    // Observe existing snapshots, including requests already in flight. Never load a list here.
    distribution(account: Pick<AzureAccount, 'id' | 'subscriptions'>) {
      const lists = account.subscriptions.map(({ id }) =>
        forScope({ account_id: account.id, subscription: id }).vm
      );
      const snapshots = () => lists.map((list) => list.get());
      function summarize(items: ReturnType<typeof snapshots>) {
        const known = items.filter((item) => item.data && !item.stale && !item.error);
        return {
          regions: regionCounts(known.flatMap((item) => item.data!.vms)),
          checked: known.length,
          total: items.length,
          loading: items.some((item) => item.loading),
          needsRefresh: items.some((item) => item.error || (item.stale && item.data)),
        };
      }
      let previous = snapshots();
      let result = summarize(previous);
      return {
        get() {
          const next = snapshots();
          if (next.some((item, i) => item !== previous[i])) {
            previous = next;
            result = summarize(next);
          }
          return result;
        },
        subscribe(notify: () => void) {
          const stops = lists.map((list) => list.subscribe(notify));
          return () => stops.forEach((stop) => stop());
        },
      };
    },
    clear(accountId?: string) {
      const match = accountId ? prefix + accountId + ':' : prefix;
      for (const [key, entry] of entries) {
        if (!key.startsWith(match)) continue;
        entry.dispose();
        entries.delete(key);
      }
      clearSessionWhere(key => key.startsWith(match));
    },
  };
}
