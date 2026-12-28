import type { Ec2Instance } from '../../types';

export const powerLabels = {
  start: ['启动', 'Start'],
  stop: ['关机', 'Stop'],
  reboot: ['重启', 'Restart'],
  terminate: ['删除', 'Delete'],
};
export type PowerAction = keyof typeof powerLabels;
export type PowerRequest = { action: PowerAction; rows: Ec2Instance[]; batch: boolean };
export function eligible(action: PowerAction, state: string) {
  if (action === 'terminate') return ['running', 'stopped', 'stopping', 'pending'].includes(state);
  return action === 'start' ? state === 'stopped' : state === 'running';
}
export function powerRequest(
  action: PowerAction,
  selection: Ec2Instance[],
  row?: Ec2Instance
): PowerRequest {
  return { action, rows: row ? [row] : [...selection], batch: !row };
}
