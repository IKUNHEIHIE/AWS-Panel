import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canAttach,
  launchNetwork,
  networkDefaults,
  validIPv6Source,
} from '../src/pages/azure/network.ts';
import { ipPrice, publicIPv4 } from '../src/pages/azure/cost.ts';

test('new VMs request only public IPv6 with no public SSH by default', () => {
  assert.deepEqual(launchNetwork(networkDefaults), { public_ipv6: true });
  assert.equal(ipPrice(undefined, ['IPv6']), 0);
  assert.equal(ipPrice({ [publicIPv4]: 0.005 }, ['IPv6', publicIPv4]), 3.65);
});

test('only enabled families contribute SSH sources to a launch', () => {
  const fields = {
    ...networkDefaults,
    ssh_source: '203.0.113.8',
    ssh_source_ipv6: ' 2001:db8::8/128 ',
  };
  assert.deepEqual(launchNetwork(fields), {
    public_ipv6: true,
    ssh_source_ipv6: '2001:db8::8/128',
  });
  assert.deepEqual(launchNetwork({ ...fields, public_ipv6: false }), { public_ipv6: false });
  assert.deepEqual(launchNetwork({ ...fields, publicIP: true, public_ipv6: false }), {
    public_ipv6: false,
    ssh_source: '203.0.113.8',
  });
  assert.deepEqual(launchNetwork({ ...fields, publicIP: true }), {
    public_ipv6: true,
    ssh_source: '203.0.113.8',
    ssh_source_ipv6: '2001:db8::8/128',
  });
});

test('optional IPv6 SSH rules reject open access, malformed CIDR and IPv4', () => {
  for (const v of [undefined, '', ' ', '2001:db8::5', '2001:db8::5/128', '2001:db8:ab::/64'])
    assert.equal(validIPv6Source(v), true);
  for (const v of [
    '::/0',
    '0:0:0:0:0:0:0:0/0',
    '::/129',
    '::/64/1',
    '*',
    ':::/4',
    '2001:db8::1%eth0',
    '192.0.2.1',
    '[::1]',
  ])
    assert.equal(validIPv6Source(v), false);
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
