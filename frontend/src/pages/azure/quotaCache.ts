import type { azure, Scope } from '../../azure';
import { createList } from '../instances/inventory.ts';

type Source = Pick<typeof azure, 'subscriptionInfo' | 'subscriptionType' | 'quota' | 'sizes'>;
const prefix = 'azure_capabilities_v1:';
const typeLifetime = 24 * 60 * 60 * 1000;

export function typeExpired(updatedAt?: number) {
  return updatedAt !== undefined && Date.now() - updatedAt >= typeLifetime;
}

export function createQuotaCache(source: Source) {
  const entries = new Map<string, ReturnType<typeof createScope>>();
  function createScope(scope: Scope, key: string) {
    const subscription = createList(key + ':subscription', () => source.subscriptionInfo(scope));
    const type = createList(key + ':type', () => source.subscriptionType(scope));
    const regions = new Map<
      string,
      ReturnType<typeof createList<Awaited<ReturnType<Source['quota']>>>>
    >();
    const sizes = new Map<
      string,
      ReturnType<typeof createList<Awaited<ReturnType<Source['sizes']>>>>
    >();
    return {
      subscription,
      subscriptionType: {
        ...type,
        load() {
          // Check age only on access. A failed request waits for an explicit retry.
          const { updatedAt, error } = type.get();
          return type.load(!error && typeExpired(updatedAt));
        },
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
        subscription.dispose();
        type.dispose();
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
