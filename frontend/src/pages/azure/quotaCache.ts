import type { azure, Scope } from '../../azure';
import { createList } from '../instances/inventory.ts';

type Source = Pick<typeof azure, 'subscriptionInfo' | 'subscriptionType' | 'quota' | 'sizes' | 'costs' | 'freeUsage'>;
const prefix = 'azure_capabilities_v1:';
const lifetime = 24 * 60 * 60 * 1000;

export function typeExpired(updatedAt?: number) {
  return updatedAt !== undefined && Date.now() - updatedAt >= lifetime;
}

function daily<T>(list: ReturnType<typeof createList<T>>) {
  return {
    ...list,
    load() {
      // Refresh on access only. Failures require an explicit retry.
      const { updatedAt, error } = list.get();
      return list.load(!error && typeExpired(updatedAt));
    },
  };
}

export function createQuotaCache(source: Source) {
  const entries = new Map<string, ReturnType<typeof createScope>>();
  function createScope(scope: Scope, key: string) {
    const subscription = createList(key + ':subscription', () => source.subscriptionInfo(scope));
    const type = daily(createList(key + ':type', () => source.subscriptionType(scope)));
    const usage = new Map<string, ReturnType<typeof daily<Awaited<ReturnType<Source['freeUsage']>>>>>();
    const reports = new Map<string, ReturnType<typeof daily<Awaited<ReturnType<Source['costs']>>>>>();
    const regions = new Map<
      string,
      ReturnType<typeof createList<Awaited<ReturnType<Source['quota']>>>>
    >();
    const sizes = new Map<string, ReturnType<typeof createList<Awaited<ReturnType<Source['sizes']>>>>>();
    return {
      subscription,
      subscriptionType: type,
      freeUsage(month: string) {
        let entry = usage.get(month);
        if (!entry) {
          entry = daily(createList(key + ':usage:' + month, async () => {
            const report = await source.freeUsage(scope);
            if (report.month !== month || !Array.isArray(report.rows))
              throw Error('Invalid usage report month');
            return report;
          }));
          usage.set(month, entry);
        }
        return entry;
      },
      costs(month: string, resources: boolean) {
        const id = key + ':costs:' + month + (resources ? ':resources' : ':services');
        let entry = reports.get(id);
        if (!entry) {
          entry = daily(
            createList(id, async (current) => {
              // A concurrent explicit plan check takes precedence, even if it finishes first.
              const revision = type.pending() ? undefined : type.revision();
              const report = await source.costs(scope, month, resources);
              if (report.month !== month || !Array.isArray(report.rows))
                throw Error('Invalid cost report');
              if (revision !== undefined && current() && report.kind)
                type.seed({ kind: report.kind }, revision);
              return report;
            })
          );
          reports.set(id, entry);
        }
        return entry;
      },
      region(region: string) {
        let entry = regions.get(region);
        if (!entry) {
          entry = createList(key + ':region:' + region, () => source.quota(scope, region));
          regions.set(region, entry);
        }
        return entry;
      },
      sizes(region: string) {
        let entry = sizes.get(region);
        if (!entry) {
          entry = createList(key + ':sizes:' + region, () => source.sizes(scope, region));
          sizes.set(region, entry);
        }
        return entry;
      },
      invalidateUsage() {
        for (const entry of regions.values()) entry.invalidate();
        // Remove inactive regional snapshots so a reload cannot restore obsolete usage.
        try {
          for (let i = sessionStorage.length - 1; i >= 0; i--) {
            const saved = sessionStorage.key(i);
            if (saved?.startsWith(key + ':region:')) sessionStorage.removeItem(saved);
          }
        } catch {
          /* Storage may be unavailable. */
        }
      },
      dispose() {
        for (const entry of usage.values()) entry.dispose();
        subscription.dispose();
        type.dispose();
        for (const entry of reports.values()) entry.dispose();
        for (const entry of regions.values()) entry.dispose();
        for (const entry of sizes.values()) entry.dispose();
      },
    };
  }
  return {
    forScope({ account_id, subscription }: Scope) {
      const key = prefix + account_id + ':' + subscription;
      let entry = entries.get(key);
      if (!entry) {
        entry = createScope({ account_id, subscription }, key);
        entries.set(key, entry);
      }
      return entry;
    },
    clear(accountId?: string) {
      const match = accountId ? prefix + accountId + ':' : prefix;
      for (const [key, entry] of entries) {
        if (key.startsWith(match)) {
          entry.dispose();
          entries.delete(key);
        }
      }
      try {
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
          const key = sessionStorage.key(i);
          if (key?.startsWith(match)) sessionStorage.removeItem(key);
        }
      } catch {
        /* Storage may be unavailable. */
      }
    },
  };
}
