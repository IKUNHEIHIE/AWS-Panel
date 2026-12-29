import assert from 'node:assert/strict';
import test from 'node:test';
import { createList } from '../src/pages/instances/inventory.ts';
import { createAwsRegions } from '../src/pages/instances/awsRegions.ts';
import { clearSessionWhere, preference, readSession, savePreference, writeSession } from '../src/storage.ts';

function storage(t) {
  const values = new Map();
  const reads = [];
  const store = {
    getItem(key) { reads.push(key); return values.get(key) ?? null; },
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
    key: i => [...values.keys()][i],
    get length() { return values.size; },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: store });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous);
    else delete globalThis.sessionStorage;
  });
  return { values, store, reads };
}

test('opening one AWS service restores only its list and refresh never parses the old list again', async t => {
  const { values, reads } = storage(t);
  const prefix = 'awspanel_region_v2:one:east:';
  const data = { instances: ['original'] };
  values.set(prefix + 'ls', JSON.stringify({ snapshot: { stale: false, loading: false, data } }));
  const region = createAwsRegions(() => ({
    listLightsail: async () => ({ instances: ['updated'] }),
  })).forRegion('one', 'east');
  assert.deepEqual(reads, []);
  const list = region.lightsail;
  await list.load();
  assert.deepEqual(list.get().data, data);
  assert.equal(list.get(), list.get());
  await list.refresh();
  assert.deepEqual(reads, [prefix + 'ls']);
  assert.deepEqual(JSON.parse(values.get(prefix + 'ls')).snapshot.data.instances, ['updated']);
});

test('malformed or interrupted snapshots recover without leaving the list permanently busy', async t => {
  const { values } = storage(t);
  for (const raw of ['{', 'null', '[]', '{"snapshot":{}}',
    '{"snapshot":{"loading":true,"stale":false}}', '{"snapshot":{"loading":false,"stale":false}}']) {
    values.set('list', raw);
    let calls = 0;
    const list = createList('list', async () => { ++calls; return []; });
    assert.equal(list.get().loading, false);
    assert.equal(list.get().stale, true);
    await Promise.all([list.load(), list.load()]);
    await createList('list', async () => { ++calls; }).load();
    assert.equal(calls, 1);
    assert.deepEqual(list.get().data, []);
  }
});

test('storage quota errors discard only obsolete snapshots and retain the current list in memory', async t => {
  const { values, store } = storage(t);
  const list = createList('list', async () => ['current']);
  list.seed(['previous'], 0);
  writeSession('task', { operation: 'pending' });
  store.setItem = () => { throw Error('quota'); };
  await list.refresh();
  assert.deepEqual(list.get().data, ['current']);
  assert.equal(values.has('list'), false);
  writeSession('task', { state: 'updated' });
  assert.deepEqual(readSession('task', {}), { operation: 'pending' });
});

test('a malformed preference can be repaired and later patches preserve other fields', t => {
  const { values } = storage(t);
  values.set('prefs', '{');
  writeSession('prefs', { region: 'east' });
  writeSession('prefs', { tab: 'ip' });
  assert.deepEqual(readSession('prefs', {}), { region: 'east', tab: 'ip' });
});

test('disposed lists release rows and skip queued reads even if the same key is reused', async t => {
  storage(t);
  let calls = 0;
  const old = createList('same', async () => { ++calls; return ['late']; });
  old.seed(['old'], 0);
  const pending = old.refresh();
  old.dispose();
  const next = createList('same', async () => ['new']);
  await Promise.all([pending, next.refresh()]);
  assert.equal(calls, 0);
  assert.equal(old.get().data, undefined);
  assert.deepEqual(next.get().data, ['new']);
});

test('disabled browser storage still permits updates and in-memory inventory reuse', async t => {
  for (const key of ['sessionStorage', 'localStorage']) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, get() { throw Error('blocked'); } });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  savePreference('lang', 'en');
  assert.equal(preference('lang'), null);
  const list = createList('list', async () => ['available']);
  await list.load();
  clearSessionWhere(() => true);
  assert.deepEqual(list.get().data, ['available']);
});

test('signing out clears panel snapshots, jobs and launch references without touching other apps', async t => {
  const { values } = storage(t);
  const session = await import('../src/storage.ts');
  const review = await import('../src/pages/ec2/launchReview.ts');
  t.after(session.beginPanelSession);
  const key = review.launchScope('temporary', 'east');
  const launch = review.newLaunchRef();
  review.updateLaunch(key, null, launch);
  const generation = session.sessionGeneration();
  for (const k of ['awspanel_ce_account', 'aws_inventory_changes_v1', 'ec2_inventory_v1:test',
    'azure_subscriptions', 'azure_account', 'azure_job_abc', 'azure_tasks_ip_test',
    'azure_inventory_v1:x', 'azure_capabilities_v1:y', 'azure_op_old', 'another_app']) {
    session.writeSession(k, { value: 1 });
  }
  session.endPanelSession();
  review.clearLaunchRefs();
  assert.notEqual(session.sessionGeneration(), generation);
  assert.equal(review.pendingLaunch(key), null);
  assert.equal(review.updateLaunch(key, launch, review.newLaunchRef()), false);
  session.writeSession('awspanel_ce_account', { value: 2 });
  session.replaceSnapshot('azure_inventory_v1:x', { value: 2 });
  assert.deepEqual([...values.keys()], ['another_app']);
  session.beginPanelSession();
  session.writeSession('awspanel_ce_account', { value: 3 });
  assert.deepEqual(session.readSession('awspanel_ce_account', {}), { value: 3 });
});
