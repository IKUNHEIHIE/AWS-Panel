import { useMemo, useSyncExternalStore } from 'react';
import { inventory, quotaCache, type AzureAccount, type Scope } from '../../azure';

function watch(scope: Scope, month: string) {
  const { vm, ip, idle, refreshOverview } = inventory.forScope(scope);
  const cache = quotaCache.forScope(scope);
  const costs = cache.costs(month, false);
  return { scope, refreshOverview, lists: { vm, ip, idle, costs, plan: cache.subscriptionType } };
}

export function useAzureSources(azureAccounts: AzureAccount[], month: string) {
  const sources = useMemo(
    () =>
      azureAccounts.flatMap((account) =>
        account.subscriptions.map((sub) => ({
          key: account.id + ':' + sub.id,
          account,
          sub,
          ...watch({ account_id: account.id, subscription: sub.id }, month),
        }))
      ),
    [azureAccounts, month]
  );
  // Subscribe once per scope. React checks for a change during mount, so
  // an unchanged inventory doesn't need a second initial render.
  const observer = useMemo(() => {
    const lists = sources.flatMap(source => Object.values(source.lists));
    let previous = lists.map(list => list.get());
    return {
      subscribe(notify: () => void) {
        const stops = lists.map(list => list.subscribe(notify));
        return () => stops.forEach(stop => stop());
      },
      get() {
        if (lists.some((list, index) => previous[index] !== list.get())) {
          previous = lists.map(list => list.get());
        }
        return previous;
      },
    };
  }, [sources]);
  const snapshots = useSyncExternalStore(observer.subscribe, observer.get);
  return { sources, snapshots };
}

export type AzureSource = ReturnType<typeof useAzureSources>['sources'][number];
