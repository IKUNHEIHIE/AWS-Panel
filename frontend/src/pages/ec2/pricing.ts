import type { InstanceTypeInfo } from '../../types';

export interface OnDemandPriceEntry {
  hourly: number;
  monthly: number;
}

export interface EbsPriceRates {
  fallback_types?: string[];
  gp3: number;
  gp2: number;
  st1: number;
  sc1: number;
}

export const DEFAULT_EBS_RATES: EbsPriceRates = {
  fallback_types: ['gp3', 'gp2', 'st1', 'sc1'],
  gp3: 0.08,
  gp2: 0.1,
  st1: 0.045,
  sc1: 0.015,
};

export interface SpotPriceEntry {
  min_hourly: number;
  max_hourly: number;
  min_monthly: number;
  max_monthly: number;
  cheapest_az: string;
  az_hourly?: Record<string, number>;
}

export function generatePassword(len = 16): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
  const arr = new Uint32Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, (x) => chars[x % chars.length]).join('');
}

/** Fallback On-Demand monthly USD estimate (US East Linux 730h/mo baseline) */
export function estimateOnDemandMonthlyNum(it: InstanceTypeInfo): number {
  const t = it.instance_type;
  const known: Record<string, number> = {
    't2.nano': 4.23,
    't2.micro': 8.47,
    't2.small': 16.79,
    't2.medium': 33.87,
    't3.nano': 3.8,
    't3.micro': 7.59,
    't3.small': 15.18,
    't3.medium': 30.37,
    't3.large': 60.74,
    't3a.nano': 3.43,
    't3a.micro': 6.86,
    't3a.small': 13.72,
    't3a.medium': 27.45,
    't3a.large': 54.9,
    't4g.nano': 3.07,
    't4g.micro': 6.13,
    't4g.small': 12.26,
    't4g.medium': 24.53,
    't4g.large': 49.06,
    't9g.nano': 3.8,
    't9g.micro': 7.61,
    't9g.small': 15.21,
    't9g.medium': 30.41,
    't9g.large': 60.82,
    't8i.micro': 9.13,
    't8i.small': 18.25,
    't8i.medium': 36.44,
    't8i.large': 72.88,
    'c5.large': 62.05,
    'c6i.large': 62.05,
    'c7i-flex.large': 58.9,
    'c7i.large': 65.1,
    'c7g.medium': 26.4,
    'c7g.large': 52.9,
    'm5.large': 70.08,
    'm6i.large': 70.08,
    'm7i-flex.large': 66.5,
    'm7i.large': 73.6,
    'm7g.medium': 29.8,
    'm7g.large': 59.6,
    'r5.large': 91.98,
    'r6i.large': 91.98,
    'g4dn.xlarge': 384,
    'g5.xlarge': 734,
  };
  if (known[t]) return known[t];
  return Math.max(3, Math.round(it.vcpu * 20 + it.memory_gib * 3));
}

export function formatUsdMonthly(val: number): string {
  if (val < 10) return `$${val.toFixed(2)}/mo`;
  if (val < 100) return `$${val.toFixed(1)}/mo`;
  return `$${Math.round(val)}/mo`;
}

// Mirror the server bounds, including templates saved for smaller images.
export function launchSizes(config: {
  disk_gb: number; count: number; data_disk_type: string; data_disk_gb: number;
}, minimum: number) {
  const hdd = ['st1', 'sc1'].includes(config.data_disk_type);
  return {
    disk_gb: Math.max(minimum, config.disk_gb),
    count: Math.min(20, Math.max(1, config.count)),
    data_disk_gb: Math.min(16384, Math.max(hdd ? 125 : 8, config.data_disk_gb)),
  };
}

export function launchEstimate(
  compute: number,
  rates: EbsPriceRates,
  config: {
    disk_gb: number;
    count: number;
    data_disk_type: string;
    data_disk_gb: number;
  }
) {
  const type = config.data_disk_type;
  const dataRate = type === 'sc1' || type === 'st1' || type === 'gp3' ? rates[type] : 0;
  const disks = config.disk_gb * rates.gp3 + config.data_disk_gb * dataRate;
  // Estimate one public IPv4 per machine before credits (AWS VPC pricing).
  const ipv4 = 0.005 * 730;
  return { disks, ipv4, total: (compute + disks + ipv4) * config.count };
}

export function effectiveMonthlyUsdNum(
  it: InstanceTypeInfo,
  isSpot = false,
  spotEntry?: SpotPriceEntry,
  onDemandEntry?: OnDemandPriceEntry
): number {
  const baseOnDemand =
    onDemandEntry && onDemandEntry.monthly > 0
      ? onDemandEntry.monthly
      : estimateOnDemandMonthlyNum(it);
  if (isSpot) {
    if (spotEntry && spotEntry.min_monthly > 0) {
      return spotEntry.min_monthly;
    }
    return Math.max(1, baseOnDemand * 0.35);
  }
  return baseOnDemand;
}

export function estimateMonthlyUsd(
  it: InstanceTypeInfo,
  isSpot = false,
  spotEntry?: SpotPriceEntry,
  onDemandEntry?: OnDemandPriceEntry
): string {
  if (isSpot) {
    if (spotEntry && spotEntry.min_monthly > 0) {
      return `Spot ${formatUsdMonthly(spotEntry.min_monthly)}`;
    }
    const baseOnDemand =
      onDemandEntry && onDemandEntry.monthly > 0
        ? onDemandEntry.monthly
        : estimateOnDemandMonthlyNum(it);
    return `Spot ~${formatUsdMonthly(Math.max(1, baseOnDemand * 0.35))}`;
  }
  if (onDemandEntry && onDemandEntry.monthly > 0) {
    return formatUsdMonthly(onDemandEntry.monthly);
  }
  return `~${formatUsdMonthly(estimateOnDemandMonthlyNum(it))}`;
}

export function groupCategory(instanceType: string, lang: 'zh' | 'en'): string {
  const fam = instanceType.split('.')[0] || '';
  if (fam.startsWith('t'))
    return lang === 'zh' ? '入门突发 (T 系列 · 性价比高)' : 'Burstable (T Family)';
  if (fam.startsWith('m'))
    return lang === 'zh' ? '通用均衡 (M 系列)' : 'General Purpose (M Family)';
  if (fam.startsWith('c'))
    return lang === 'zh' ? '计算优化 (C 系列)' : 'Compute Optimized (C Family)';
  if (fam.startsWith('r') || fam.startsWith('x'))
    return lang === 'zh' ? '内存优化 (R/X 系列)' : 'Memory Optimized (R/X)';
  if (fam.startsWith('g') || fam.startsWith('p'))
    return lang === 'zh' ? 'GPU 加速 (G/P 系列)' : 'GPU Accelerated (G/P)';
  return lang === 'zh' ? '其他机型' : 'Other';
}
