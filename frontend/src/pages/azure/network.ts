import type { AzureVM } from '../../azure';

export const networkDefaults = { publicIP: false, public_ipv6: true };

export function launchNetwork({ publicIP, public_ipv6 }: typeof networkDefaults) {
  return {
    public_ipv4: publicIP,
    public_ipv6,
    open_ssh: publicIP || public_ipv6,
  };
}

export function canAttach(vm: Pick<AzureVM, 'private_ips' | 'public_ips'>, version: string) {
  const matches = (ip: string) => (ip.includes(':') ? 'IPv6' : 'IPv4') === version;
  return vm.private_ips.some(matches) && !vm.public_ips.some(matches);
}

export function canAllocateIPv6(vm: Pick<AzureVM, 'public_ips'>) {
  return !vm.public_ips.some((ip) => ip.includes(':'));
}
