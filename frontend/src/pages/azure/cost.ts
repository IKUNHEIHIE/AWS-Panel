// undefined = waiting for prices, null = not quoted. Never turn a missing meter into zero.
export type Amount = number | undefined | null;
export type Sheet = Record<string, number> | undefined | null;
export type Prices = { compute: Sheet; disk: Sheet; ip: Sheet };
export const publicIPv4 = 'Standard IPv4 Static Public IP';
export const hours = 730;

const diskTypes: Record<string, [string, string]> = {
  Premium_LRS: ['P', 'LRS'],
  Premium_ZRS: ['P', 'ZRS'],
  StandardSSD_LRS: ['E', 'LRS'],
  StandardSSD_ZRS: ['E', 'ZRS'],
  Standard_LRS: ['S', 'LRS'],
};
const levels = [1, 2, 3, 4, 6, 10, 15, 20, 30, 40, 50, 60, 70, 80];

export function diskMeter(type?: string | null, gb?: number | null) {
  if (!type || !diskTypes[type] || !gb || !Number.isInteger(gb) || gb < 1 || gb > 32767) return;
  const [prefix, redundancy] = diskTypes[type];
  // HDD pricing starts at S4 (32 GiB). All three families round up, never prorate by GiB.
  const index = Math.max(prefix === 'S' ? 3 : 0, Math.ceil(Math.log2(gb)) - 2);
  return prefix + levels[index] + ' ' + redundancy;
}

function lookup(sheet: Sheet, key: string): Amount {
  if (sheet === undefined) return undefined;
  const n = sheet?.[key];
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}
export function monthly(hourly: Amount): Amount {
  return hourly == null ? hourly : hourly * hours;
}
export function hourlyPrice(sheet: Sheet, size?: string, spot?: boolean, os = 'Linux'): Amount {
  if (!size || spot == null || !['Linux', 'Windows'].includes(os)) return null;
  return lookup(sheet, os + ':' + (spot ? 'spot' : 'regular') + ':' + size);
}
export function diskPrice(sheet: Sheet, type?: string | null, gb?: number | null): Amount {
  if (type === 'Ephemeral') return 0;
  const meter = diskMeter(type, gb);
  return meter ? lookup(sheet, meter) : null;
}
export function sum(values: Amount[]): Amount {
  if (values.includes(undefined)) return undefined;
  if (values.includes(null)) return null;
  return values.reduce<number>((amount, n) => amount + n!, 0);
}
export function ipPrice(sheet: Sheet, meters?: string[] | null): Amount {
  if (!meters) return null;
  return sum(meters.map((m) => (m === 'IPv6' ? 0 : monthly(lookup(sheet, m)))));
}
export function money(n: Amount, zh: boolean) {
  return n === undefined
    ? zh
      ? '查询中…'
      : 'Loading…'
    : n === null
      ? zh
        ? '暂无报价'
        : 'N/A'
      : '$' + n.toFixed(2) + (zh ? '/月' : '/mo');
}
export type Configuration = {
  size?: string;
  spot?: boolean;
  os: string;
  os_disk_type?: string | null;
  os_disk_gb?: number | null;
  ip_meters?: string[] | null;
};
export function estimate(prices: Prices, config: Configuration) {
  const hourly = hourlyPrice(prices.compute, config.size, config.spot, config.os);
  const compute = monthly(hourly);
  const disk = diskPrice(prices.disk, config.os_disk_type, config.os_disk_gb);
  const ip = ipPrice(prices.ip, config.ip_meters);
  const total = sum([compute, disk, ip]);
  return { hourly, compute, disk, ip, total };
}
