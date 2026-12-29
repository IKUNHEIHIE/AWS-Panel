import { readSession, writeSession } from '../../storage.ts';

const key = 'aws_inventory_changes_v1';
const listeners = new Set<() => void>();
let changes = readSession<{ dates: Record<string, number> }>(key, { dates: {} }).dates;
export const awsChanges = {
  subscribe(fn: () => void) {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  get: () => changes,
  mark(account: string, region: string) {
    changes = { ...changes, [account + ':' + region]: Date.now() };
    writeSession(key, { dates: changes });
    listeners.forEach((fn) => fn());
  },
  clear() {
    changes = {};
    writeSession(key, { dates: changes });
  },
};

export function outdated(
  changes: Record<string, number>,
  account: string,
  region: string,
  started: number
) {
  return (
    (changes[account + ':' + region] ?? -1) >= started || (changes[account + ':*'] ?? -1) >= started
  );
}
