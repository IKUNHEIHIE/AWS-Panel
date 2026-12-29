import assert from 'node:assert/strict';
import test from 'node:test';
import { canAttach, launchNetwork, networkDefaults } from '../src/pages/azure/network.ts';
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
