import type { AuditLogEntry } from '../types';

export function filterAuditLogs(logs: AuditLogEntry[], module: string, failedOnly: boolean, keyword: string) {
  const search = keyword.trim().toLowerCase();
  return logs.filter(({ ok, action, region, target, detail }) => {
    if (failedOnly && ok) return false;
    if (search && ![action, region, target, detail].some(value => value?.toLowerCase().includes(search))) return false;
    // AWS writes module:operation, Azure writes Azure.Operation.
    switch (module) {
      case 'all': return true;
      case 'azure': return action.startsWith('Azure.');
      case 'firewall': return action.includes('firewall') || action.includes('open_sg')
        || /^Azure\.(Create|Update|Delete)Rule$/.test(action);
      case 'misc': return /^(accounts:|settings:|Azure\.(Save|Remove)Account$)/.test(action);
      default: return action.startsWith(module + ':');
    }
  });
}
