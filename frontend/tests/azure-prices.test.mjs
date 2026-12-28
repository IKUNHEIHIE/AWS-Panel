import assert from 'node:assert/strict';
import test from 'node:test';
import {
  diskMeter,
  diskPrice,
  estimate,
  ipPrice,
  money,
  publicIPv4,
  sum,
} from '../src/pages/azure/cost.ts';
import { regionName, sizeName } from '../src/pages/azure/regions.ts';

const rates = {
  compute: {
    'Linux:regular:Standard_B2ats_v2': 0.0123,
    'Linux:spot:Standard_B2ats_v2': 0.01107,
    'Windows:regular:Standard_B2ats_v2': 0.02,
  },
  disk: { 'P6 LRS': 11.7399, 'P10 LRS': 22.67, 'S4 LRS': 1.536, 'E6 LRS': 4.8 },
  ip: { [publicIPv4]: 0.005 },
};
const config = {
  os: 'Linux',
  size: 'Standard_B2ats_v2',
  spot: false,
  os_disk_type: 'Premium_LRS',
  os_disk_gb: 64,
  ip_meters: [],
};

test('regional labels and VM family names are localized only in Chinese', () => {
  assert.equal(regionName('japaneast', true), 'JP 日本东部（东京） (japaneast)');
  assert.equal(regionName('japaneast', false, 'Japan East'), 'Japan East · japaneast');
  assert.equal(regionName('unknown', true, 'New Region'), 'New Region · unknown');
  assert.equal(sizeName(config.size, false), config.size);
  assert.match(sizeName(config.size, true), /突发型/);
});
test('managed disks round up to the next SKU, including non-power-of-two capacities', () => {
  for (const [gb, tier] of [
    [32, 4],
    [33, 6],
    [64, 6],
    [65, 10],
    [128, 10],
    [129, 15],
    [256, 15],
    [512, 20],
    [513, 30],
    [2048, 40],
    [4095, 50],
  ]) {
    assert.equal(diskMeter('Premium_LRS', gb), 'P' + tier + ' LRS');
    assert.equal(diskMeter('StandardSSD_ZRS', gb), 'E' + tier + ' ZRS');
    assert.equal(diskMeter('Standard_LRS', gb), 'S' + tier + ' LRS');
  }
  assert.equal(diskPrice(rates.disk, 'Standard_LRS', 32), 1.536);
  assert.equal(diskPrice(rates.disk, 'Ephemeral', 128), 0);
  assert.equal(diskPrice(rates.disk, 'Premium_LRS', null), null);
  assert.equal(diskPrice(rates.disk, 'Premium_LRS', 65), 22.67);
});
test('Spot updates compute but leaves the disk and optional public IP prices unchanged', () => {
  const regular = estimate(rates, config);
  assert.equal(money(regular.compute, true), '$8.98/月');
  assert.equal(money(regular.total, true), '$20.72/月');
  const withIp = { ...config, ip_meters: [publicIPv4] };
  const spot = estimate(rates, { ...withIp, spot: true });
  assert.equal(money(spot.compute, false), '$8.08/mo');
  assert.equal(money(spot.total, true), '$23.47/月');
  assert.equal(money(estimate(rates, withIp).total, true), '$24.37/月');
  assert.equal(spot.disk, regular.disk);
  assert.equal(spot.ip, 3.65);
  assert.equal(ipPrice(rates.ip, ['IPv6', publicIPv4, publicIPv4]), 7.3);
  assert.equal(ipPrice(rates.ip, []), 0);
});
test('incomplete, pending and missing Spot quotes are not presented as free or replaced with on-demand', () => {
  assert.equal(estimate(rates, { ...config, os: 'Windows' }).hourly, 0.02);
  assert.equal(estimate(rates, { ...config, os: 'Windows', spot: true }).total, null);
  assert.equal(estimate({ ...rates, compute: undefined }, config).total, undefined);
  assert.equal(estimate({ ...rates, disk: null }, config).total, null);
  assert.equal(estimate(rates, { ...config, ip_meters: null }).total, null);
  assert.equal(estimate(rates, { ...config, spot: undefined }).total, null);
  assert.equal(sum([0, 0, 0]), 0);
});
