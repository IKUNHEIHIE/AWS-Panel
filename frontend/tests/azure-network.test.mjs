import assert from 'node:assert/strict';
import test from 'node:test';
import { canAllocateIPv6, canAttach, ipTargets, ipv4Action, launchNetwork, networkDefaults } from '../src/pages/azure/network.ts';
import { ipPrice, publicIPv4 } from '../src/pages/azure/cost.ts';

test('the default opens SSH over public IPv6 without allocating a paid IPv4', () => {
  assert.deepEqual(launchNetwork(networkDefaults), {
    public_ipv4: false, public_ipv6: true, open_ssh: true,
  });
  assert.equal(ipPrice(undefined, ['IPv6']), 0);
  assert.equal(ipPrice({ [publicIPv4]: 0.005 }, ['IPv6', publicIPv4]), 3.65);
});

test('SSH follows the public IP switches without requiring a source address', () => {
  for (const public_ipv6 of [true, false]) {
    assert.deepEqual(launchNetwork({ publicIP: true, public_ipv6 }), {
      public_ipv4: true, public_ipv6, open_ssh: true,
    });
  }
  assert.deepEqual(launchNetwork({ publicIP: false, public_ipv6: false }), {
    public_ipv4: false, public_ipv6: false, open_ssh: false,
  });
});

test('only offer attachment to the available address family', () => {
  const vm = { private_ips: ['10.0.0.4', 'fd00:10::4'], public_ips: ['2001:db8::5'] };
  assert.equal(canAttach(vm, 'IPv4'), true);
  assert.equal(canAttach(vm, 'IPv6'), false);
  vm.public_ips = ['203.0.113.8'];
  assert.equal(canAttach(vm, 'IPv6'), true);
  assert.equal(canAttach(vm, 'IPv4'), false);
  vm.private_ips = ['10.0.0.4'];
  assert.equal(canAttach(vm, 'IPv6'), false);
});

test('allocate public IPv4 on an unbound primary address, swap only a single existing IPv4', () => {
  for (const v6 of [[], ['2001:db8::5']]) {
    const vm = { private_ips: ['10.0.0.4', 'fd00::4'], public_ips: [...v6] };
    assert.equal(ipv4Action(vm), 'ipv4');
    vm.public_ips.push('192.0.2.7');
    assert.equal(ipv4Action(vm), 'ip');
    vm.public_ips.push('192.0.2.8');
    assert.equal(ipv4Action(vm), undefined);
  }
  assert.equal(ipv4Action({ private_ips: ['fd00::4'], public_ips: [] }), undefined);
});

test('allocate IPv6 independently of public IPv4 and existing private IPv6', () => {
  for (const public_ips of [[], ['192.0.2.4']]) {
    const vm = { private_ips: ['10.0.0.4'], public_ips };
    assert.equal(canAllocateIPv6(vm), true);
    assert.equal(canAttach(vm, 'IPv6'), false);
    vm.private_ips.push('fd00::4');
    assert.equal(canAllocateIPv6(vm), true);
    assert.equal(canAttach(vm, 'IPv6'), true);
    public_ips.push('2001:db8::1');
    assert.equal(canAllocateIPv6(vm), false);
  }
});

test('detach can confirm only the unique VM using the selected address in this region', () => {
  const vm = { vm_id: 'id1', name: 'demo', region: 'eastus', public_ips: ['192.0.2.3', '2001:db8::1'] };
  const other = { ...vm, vm_id: 'id2', name: 'other' };
  for (const address of vm.public_ips) {
    const ip = { address, region: vm.region };
    assert.deepEqual(ipTargets([vm, { ...other, region: 'westus' }], ip, 'detach'), [vm]);
    assert.deepEqual(ipTargets([vm, other], ip, 'detach'), []);
    assert.deepEqual(ipTargets([{ ...vm, vm_id: undefined }], ip, 'detach'), []);
    assert.deepEqual(ipTargets([{ ...vm, public_ips: [] }], ip, 'detach'), []);
  }
});

test('attach still offers a choice of compatible VMs', () => {
  const ip = { region: 'eastus', version: 'IPv4', address: '192.0.2.1' };
  const vm = { region: ip.region, vm_id: 'a', name: 'vm', private_ips: ['10.0.0.4'], public_ips: [] };
  const next = { ...vm, vm_id: 'b', name: 'vm2' };
  assert.deepEqual(ipTargets([vm, next, { ...vm, public_ips: ['192.0.2.2'] }], ip, 'attach'), [vm, next]);
});
