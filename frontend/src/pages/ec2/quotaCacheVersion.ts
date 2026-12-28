import type { QuotaItem } from '../../types';

export const quotaSchema = 2;
export function cachedQuotas(value: QuotaItem[] | undefined, version?: number) {
  return {
    rows: version === quotaSchema && Array.isArray(value) ? value : [],
    outdated: version !== quotaSchema && Array.isArray(value) && value.length > 0,
  };
}
