import type { api } from '../../api.ts';
import type { Ec2Instance } from '../../types';
import { createList } from '../instances/inventory.ts';

const prefix = 'ec2_inventory_v1:';
export function createEc2Inventory(query: typeof api.checkInstances) {
  const entries = new Map<string, ReturnType<typeof createList<Ec2Instance[]>>>();
  return {
    forRegion(account: string, region: string) {
      const key = prefix + account + ':' + region;
      let entry = entries.get(key);
      if (!entry) {
        entry = createList(key, async () => (await query(region, true, account)).instances);
        entries.set(key, entry);
      }
      return entry;
    },
    clear(account?: string) {
      const match = account ? prefix + account + ':' : prefix;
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
        /* Session storage may be unavailable. */
      }
    },
  };
}
