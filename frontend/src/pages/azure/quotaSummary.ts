import type { Quota, Size } from '../../azure';

// Compare only exact Azure identifiers. An absent or incomplete quota is unknown.
export function quotaSummary(quota: Quota, size: Size, spot: boolean) {
  const cpu = Number(size.cpu);
  if (!Number.isFinite(cpu) || cpu <= 0) return { matched: [], missing: true, insufficient: false };
  const identifiers = spot ? ['lowprioritycores'] : ['cores', size.family?.toLowerCase()];
  const matched = identifiers.map((id) =>
    id ? quota.usage.find((q) => q.name.toLowerCase() === id) : undefined
  );
  return {
    matched: matched.filter((q): q is Quota['usage'][number] => !!q),
    missing: matched.some((q) => !q || q.remaining === null),
    insufficient: matched.some(
      (q) => q?.remaining !== null && q?.remaining !== undefined && q.remaining < cpu
    ),
  };
}
