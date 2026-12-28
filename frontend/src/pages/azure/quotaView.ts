import type { Quota, Size } from '../../azure';
import { supportsFreePreset } from './launchDefaults.ts';

export type QuotaRow = Quota['usage'][number];
export type QuotaReason = 'selected' | 'preset' | 'used';

// Never infer a family from a size name: Azure's SKU metadata is authoritative.
export function relevantQuotas(rows: QuotaRow[], sizes: Size[], selectedSize?: string) {
  const selected = sizes.find((size) => size.name === selectedSize);
  const selectedFamily = selected?.family?.toLowerCase();
  const presetFamilies = new Set(
    sizes
      .filter(supportsFreePreset)
      .map((size) => size.family?.toLowerCase())
      .filter(Boolean)
  );
  return rows
    .map((row) => {
      const id = row.name.toLowerCase();
      const reasons: QuotaReason[] = [];
      if (selectedFamily && selectedFamily === id) reasons.push('selected');
      if (presetFamilies.has(id)) reasons.push('preset');
      if (id.endsWith('family') && row.current !== null && row.current > 0) reasons.push('used');
      const rank =
        id === 'cores'
          ? 0
          : id === 'lowprioritycores'
            ? 1
            : reasons.includes('selected')
              ? 2
              : reasons.includes('preset')
                ? 3
                : 4;
      return { row, reasons, rank, common: rank < 4 || reasons.includes('used') };
    })
    .filter((item) => item.common)
    .sort((a, b) => a.rank - b.rank || a.row.label.localeCompare(b.row.label));
}

export function quotaLabel(row: QuotaRow, zh: boolean) {
  if (!zh) return row.label;
  const name = row.name.toLowerCase();
  if (name === 'cores') return '区域总 vCPU';
  if (name === 'lowprioritycores') return 'Spot 区域总 vCPU';
  return row.label.replace(/^(.*?) Family vCPUs$/i, '$1 系列 vCPU');
}

export function matchesQuota(row: QuotaRow, search: string, zh: boolean) {
  const term = search.trim().toLowerCase();
  return (
    !term ||
    [row.name, row.label, quotaLabel(row, zh)].some((text) => text.toLowerCase().includes(term))
  );
}
