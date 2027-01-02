import type { AzureVM, PublicIP } from '../../azure';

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

export function ipTargets(vms: AzureVM[], ip: PublicIP, action: 'attach' | 'detach') {
  const matches = vms.filter(
    (vm) =>
      vm.vm_id && vm.name && vm.region === ip.region &&
      (action === 'attach'
        ? canAttach(vm, ip.version)
        : !!ip.address && vm.public_ips.includes(ip.address))
  );
  // Detaching is only valid for the VM already using this address.
  return action === 'detach' && matches.length !== 1 ? [] : matches;
}

export function ipv4Action(vm: Pick<AzureVM, 'private_ips' | 'public_ips'>) {
  const count = vm.public_ips.filter((ip) => !ip.includes(':')).length;
  if (count === 1) return 'ip';
  if (count === 0 && canAttach(vm, 'IPv4')) return 'ipv4';
}

export function canAllocateIPv6(vm: Pick<AzureVM, 'public_ips'>) {
  return !vm.public_ips.some((ip) => ip.includes(':'));
}
