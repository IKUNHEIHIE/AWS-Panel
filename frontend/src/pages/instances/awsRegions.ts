import type { api } from '../../api';
import { createList } from './inventory.ts';

type Source = Pick<typeof api, 'listLightsail' | 'listVpcs' | 'listEips'>;
const prefix = 'awspanel_region_v2:';

// The old preference keys mix rows from different regions. Read only the
// preference there. Each manual query now writes to its own regional snapshot.
export function createAwsRegions(client: (account: string) => Source) {
  const entries = new Map<string, ReturnType<typeof create>>();
  function create(key: string, account: string, region: string) {
    const scoped = client(account);
    return {
      vpcs: createList(key + ':vpcs', () => scoped.listVpcs(region)),
      eips: createList(key + ':eips', () => scoped.listEips(region)),
      lightsail: createList(key + ':ls', () => scoped.listLightsail(region)),
    };
  }
  return {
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
      for (const [key, entry] of entries) {
        if (!key.startsWith(match)) continue;
        for (const list of Object.values(entry)) list.dispose();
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
