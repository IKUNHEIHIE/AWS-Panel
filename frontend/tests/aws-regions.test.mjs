import assert from 'node:assert/strict';
import test from 'node:test';
import { outdated } from '../src/pages/instances/overviewChanges.ts';
import { createAwsRegions } from '../src/pages/instances/awsRegions.ts';

test('only the changed AWS scope becomes stale and in-flight summaries cannot hide a change', () => {
  const dates = { 'A:east': 8, 'B:*': 20 };
  assert.equal(outdated(dates, 'A', 'east', 6), true);
  assert.equal(outdated(dates, 'A', 'west', 6), false);
  assert.equal(outdated(dates, 'A', 'east', 9), false);
  assert.equal(outdated(dates, 'B', 'west', 10), true);
});

test('late AWS responses stay in their account and region, even after a page reload', async (t) => {
  const saved = new Map();
  globalThis.sessionStorage = {
    getItem: (k) => saved.get(k),
    setItem: (k, v) => saved.set(k, v),
    removeItem: (k) => saved.delete(k),
    key: (i) => [...saved.keys()][i],
    get length() {
      return saved.size;
    },
  };
  t.after(() => {
    delete globalThis.sessionStorage;
  });
  const calls = [];
  let finish;
  const clients = (account) => ({
    listLightsail(region) {
      calls.push([account, region]);
      if (account === 'A' && region === 'east')
        return new Promise((resolve) => {
          finish = resolve;
        });
      return Promise.resolve({ instances: [account + region] });
    },
  });
  const cache = createAwsRegions(clients);
  const a = cache.forRegion('A', 'east');
  const west = cache.forRegion('A', 'west');
  const b = cache.forRegion('B', 'east');
  assert.deepEqual(calls, []);
  const old = a.lightsail.refresh();
  await Promise.all([west.lightsail.refresh(), b.lightsail.refresh()]);
  finish({ instances: ['Aeast'] });
  await old;
  assert.deepEqual(west.lightsail.get().data.instances, ['Awest']);
  const restored = createAwsRegions(clients);
  assert.deepEqual(restored.forRegion('A', 'east').lightsail.get().data.instances, ['Aeast']);
  assert.equal(b.lightsail.get().data.instances[0], 'Beast');
  assert.equal(calls.length, 3);
  cache.clear('A');
  assert.equal(createAwsRegions(clients).forRegion('A', 'east').lightsail.get().data, undefined);
  assert.deepEqual(
    createAwsRegions(clients).forRegion('B', 'east').lightsail.get().data.instances,
    ['Beast']
  );
});

test('a mutation cannot be undone by a pending EIP refresh or an old VPC response', async () => {
  let finish;
  const cache = createAwsRegions((account) => ({
    listEips: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    listVpcs: async (region) => ({ vpcs: [account, region] }),
  }));
  const a = cache.forRegion('A', 'east');
  const pending = a.eips.refresh();
  await a.vpcs.refresh();
  a.eips.invalidate();
  finish({ eips: ['released'] });
  await pending;
  assert.equal(a.eips.get().data, undefined);
  assert.equal(a.eips.get().stale, true);
  assert.deepEqual(a.vpcs.get().data.vpcs, ['A', 'east']);
});

test('EIP writes stay locked across navigation until refresh, with errors scoped to the region', async () => {
  const cache = createAwsRegions(() => ({}));
  const actions = cache.forRegion('A', 'east').addressActions;
  let finish;
  const calls = [];
  const update = async () => {
    calls.push('allocate');
    throw new Error('allocated but binding unconfirmed');
  };
  const pending = actions.run(update, () => new Promise((resolve) => {
    calls.push('refresh');
    finish = resolve;
  }));
  await actions.run(update, async () => {});
  const restored = cache.forRegion('A', 'east').addressActions;
  assert.equal(restored.get().busy, true);
  assert.equal(cache.forRegion('B', 'east').addressActions.get().busy, false);
  await restored.run(update, async () => {});
  finish();
  await pending;
  assert.deepEqual(calls, ['allocate', 'refresh']);
  assert.equal(restored.get().busy, false);
  assert.match(restored.get().warning, /unconfirmed/);
  assert.equal(cache.forRegion('A', 'west').addressActions.get().warning, undefined);
});
