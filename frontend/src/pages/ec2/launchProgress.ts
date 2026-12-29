import type { Ec2Instance } from '../../types';

export type LaunchPause = 'interrupted' | 'timeout' | 'inactive';
export const progressLimitMs = 3 * 60 * 1000;

// A partial batch, a duplicate row or a different instance must never complete this launch.
export function launchProgress(ids: string[], rows: Ec2Instance[], elapsed: number) {
  const found = new Map(rows.map(row => [row.instance_id, row]));
  const matched = ids.flatMap(id => found.get(id) ?? []);
  const ready = matched.length === ids.length && matched.every(
    row => row.state === 'running' && Boolean(row.public_ip)
  );
  const inactive = matched.some(row =>
    ['stopped', 'stopping', 'terminated', 'shutting-down'].includes(row.state)
  );
  const pause: LaunchPause | undefined = ready ? undefined
    : inactive ? 'inactive' : elapsed >= progressLimitMs ? 'timeout' : undefined;
  return { matched, pause, polling: !ready && !pause };
}
