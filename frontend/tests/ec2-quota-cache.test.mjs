import assert from 'node:assert/strict';
import test from 'node:test';
import { cachedQuotas, quotaSchema } from '../src/pages/ec2/quotaCacheVersion.ts';

test('old cached GPU quotas are hidden until explicitly refreshed', () => {
  const previous = [{ code: 'L-417A185B', name: 'On-Demand G & VT', value: 3 }];
  assert.deepEqual(cachedQuotas(previous), { rows: [], outdated: true });
  assert.deepEqual(cachedQuotas([], undefined), { rows: [], outdated: false });
  const current = [{ code: 'L-DB2E81BA', name: 'On-Demand G & VT', value: 3 }];
  assert.deepEqual(cachedQuotas(current, quotaSchema), { rows: current, outdated: false });
});
