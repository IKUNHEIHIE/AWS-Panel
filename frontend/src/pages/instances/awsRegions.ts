import type { api } from '../../api';
import { createList } from './inventory.ts';

type Source = Pick<typeof api, 'listLightsail' | 'listVpcs' | 'listEips' |
  'listLightsailBuckets' | 'listCloudFront' | 'listCloudFrontCerts'>;
const prefix = 'awspanel_region_v2:';

// Keep the lock across navigation. A remounted panel must not start a second
// allocation or a competing release until the first list refresh finishes.
function addressActions() {
  type State = { busy: boolean; warning?: string };
  let state: State = { busy: false };
  const listeners = new Set<() => void>();
  function publish(next: State) {
    state = next;
    listeners.forEach((notify) => notify());
  }
  return {
    get: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    dismiss: () => publish({ busy: state.busy }),
    async run(action: () => Promise<void>, refresh: () => Promise<void>) {
      if (state.busy) return;
      publish({ busy: true });
      let warning: string | undefined;
      try {
        await action();
      } catch (e) {
        warning = (e as Error).message;
      } finally {
        try {
          await refresh();
        } finally {
          publish({ busy: false, warning });
        }
      }
    },
  };
}

// The old preference keys mix rows from different regions. Read only the
// preference there. Each manual query now writes to its own regional snapshot.
export function createAwsRegions(client: (account: string) => Source) {
  const entries = new Map<string, ReturnType<typeof create>>();
  const global = new Map<string, ReturnType<typeof cloudFront>>();
  function cloudFront(account: string) {
    const scoped = client(account);
    const key = prefix + account + ':cloudfront';
    return {
      distributions: createList(key, async () => (await scoped.listCloudFront()).distributions),
      certificates: createList(key + ':acm', async () => (await scoped.listCloudFrontCerts()).certificates),
    };
  }
  function create(key: string, account: string, region: string) {
    const scoped = client(account);
    return {
      addressActions: addressActions(),
      vpcs: createList(key + ':vpcs', () => scoped.listVpcs(region)),
      eips: createList(key + ':eips', () => scoped.listEips(region)),
      lightsail: createList(key + ':ls', () => scoped.listLightsail(region)),
      buckets: createList(key + ':buckets', () => scoped.listLightsailBuckets(region)),
    };
  }
  return {
    forCloudFront(account: string) {
      let entry = global.get(account);
      if (!entry) {
        entry = cloudFront(account);
        global.set(account, entry);
      }
      return entry;
    },
    forRegion(account: string, region: string) {
      const key = prefix + account + ':' + region;
      let entry = entries.get(key);
      if (!entry) {
        entry = create(key, account, region);
        entries.set(key, entry);
      }
      return entry;
    },
    clear(account?: string) {
      const match = account ? prefix + account + ':' : prefix;
      for (const [id, entry] of global) {
        if (account && id !== account) continue;
        entry.distributions.dispose();
        entry.certificates.dispose();
        global.delete(id);
      }
      for (const [key, entry] of entries) {
        if (!key.startsWith(match)) continue;
        for (const list of [entry.vpcs, entry.eips, entry.lightsail, entry.buckets]) list.dispose();
        entries.delete(key);
      }
      try {
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
          const key = sessionStorage.key(i);
          if (key?.startsWith(match)) sessionStorage.removeItem(key);
        }
      } catch {
        // Browsers may disable storage.
      }
    },
  };
}
