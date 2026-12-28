import type { AzureVM } from '../../azure';

export const networkDefaults = { publicIP: false, public_ipv6: true };

export function validIPv6Source(value?: string) {
  const text = value?.trim();
  if (!text) return true;
  const match = /^([\da-f:.]+)(?:\/([1-9]\d{0,2}))?$/i.exec(text);
  if (!match || Number(match[2]) > 128) return false;
  try {
    // Bracketed hosts must be IPv6 literals. No network request is made.
    return new URL('https://[' + match[1] + ']/').hostname.startsWith('[');
  } catch {
    return false;
  }
}

export function launchNetwork({
  publicIP,
  public_ipv6,
  ssh_source,
  ssh_source_ipv6,
}: typeof networkDefaults & { ssh_source?: string; ssh_source_ipv6?: string }) {
  return {
    public_ipv6,
    ...(publicIP ? { ssh_source: ssh_source?.trim() } : {}),
    ...(public_ipv6 && ssh_source_ipv6?.trim() ? { ssh_source_ipv6: ssh_source_ipv6.trim() } : {}),
  };
}

export function canAttach(vm: Pick<AzureVM, 'private_ips' | 'public_ips'>, version: string) {
  const matches = (ip: string) => (ip.includes(':') ? 'IPv6' : 'IPv4') === version;
  return vm.private_ips.some(matches) && !vm.public_ips.some(matches);
}
