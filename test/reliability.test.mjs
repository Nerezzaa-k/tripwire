import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import api from '@forge/api';
import { kvs as sdk } from '@forge/kvs';
import { createMockKvs } from './mock-kvs.mjs';
import { getDecision, mutateDecision, acquireReconcileLease, releaseReconcileLease,
  getReconcileCheckpoint, setReconcileCheckpoint, getWatchingDecisions } from '../src/store.js';
import { evaluateDecision } from '../src/evaluate.js';
import { handler, listBroken, getAppAccountId, listRecentComments, runHourlyReconciliation,
  createResolverHandlers, RateLimitDeferredError } from '../src/index.js';

const key = 'KAN-1';
const context = { extension: { issue: { key } } };
const call = (functionKey, payload = {}) => handler({ call: { functionKey, payload }, context });
const response = (data, status = 200) => ({ status, ok: status === 200, json: async () => data });
const rule = (id = 'a') => ({ id, type: 'not-cancelled', key: 'DEP-2', status: 'healthy' });
const seed = (kvs, k = key, conditions = [rule()]) =>
  mutateDecision(k, d => { d.conditions = conditions; return d; }, { kvs });
const read = kvs => getDecision(key, { kvs });
const cancelled = { status: { name: 'Cancelled' }, updated: '2026-12-20T00:00:00Z' };
const noop = async () => {};
const evaluation = kvs => ({
  kvs, expectedAppAccountId: 'app', syncLabels: noop, postComment: noop,
  getFields: async () => ({ ok: true, fields: cancelled }),
});

test('F1/F2 manifests agree and the actual identity request accepts only an app account', async () => {
  const manifest = parse(readFileSync('manifest.yml', 'utf8'));
  const template = parse(readFileSync('manifest.template.yml', 'utf8'));
  assert.equal(manifest.app.id, 'ari:cloud:ecosystem::app/5a9e6af5-00dc-4eaa-9749-9fd8c03cee1a');
  assert.equal(template.app.id, 'APP_ID');
  template.app.id = manifest.app.id;
  assert.deepEqual(template, manifest);
  assert.ok(manifest.permissions.scopes.includes('read:jira-user'));
  for (const accountType of ['app', 'atlassian', undefined]) {
    let path;
    const identity = await getAppAccountId({ requestJira: async p => {
      path = p.value_ ?? p.value ?? String(p);
      return response({ accountType, accountId: 'abc' });
    } });
    assert.equal(path, '/rest/api/3/myself');
    assert.equal(identity.ok, accountType === 'app');
  }
});

test('F3 invalid final pages and unread tails are never negative evidence', async () => {
  const a = { id: '1', created: '2026-12-19T00:00:00Z', body: { content: [] } };
  const b = { ...a, id: '2', created: '2026-12-20T00:00:00Z' };
  for (const page of [
    { comments: [a, b] }, { comments: [a, a] }, { comments: [b, a], maxResults: 1 },
    { comments: [b, a], isLast: false }, { comments: [a] }, { comments: [] },
    { comments: [b, { ...a, created: 'bad' }] },
  ]) {
    const result = await listRecentComments(key, { sinceIso: '2026-12-21', maxPages: 1 },
      async () => response({ startAt: 0, total: 2, ...page }));
    assert.equal(result.complete, false);
  }
});

test('F4 racing negatives count once, a second ambiguous POST reaches review and stays there', async () => {
  const kvs = createMockKvs();
  await seed(kvs);
  let clock = 1000, posts = 0, arrived = 0;
  const barrier = Promise.withResolvers();
  const deps = { ...evaluation(kvs), now: () => clock, minReconcileDelayMs: 10,
    maxAmbiguousAttempts: 3,
    postComment: async () => { posts++; throw Object.assign(new Error(), { ambiguous: true }); },
    listRecentComments: async () => {
      if (++arrived === 2) barrier.resolve();
      await barrier.promise;
      return { ok: true, complete: true, comments: [] };
    },
  };
  const run = () => evaluateDecision(key, deps);
  await run();
  clock += 20;
  await Promise.all([run(), run()]);
  assert.equal((await read(kvs)).pendingNotifications[0].reconcileAttempts, 1);
  assert.equal(posts, 1);
  for (let i = 0; i < 8; i++) { clock += 1000; await run(); }
  assert.equal(posts, 2);
  assert.equal((await read(kvs)).pendingNotifications[0].status, 'delivery-review');
});

test('F7 one response evaluates every rule and a delayed 404 cannot clobber success', async () => {
  const kvs = createMockKvs();
  await seed(kvs, key, [rule(), { ...rule('b'), type: 'done-by', date: '2026-12-19' }]);
  const started = Promise.withResolvers(), done = Promise.withResolvers();
  const old = evaluateDecision(key, { ...evaluation(kvs), now: () => 1,
    getFields: async () => { started.resolve(); await done.promise; return { ok: true, fields: null }; } });
  await started.promise;
  await evaluateDecision(key, { ...evaluation(kvs), now: () => 2 });
  done.resolve();
  await old;
  const stored = await read(kvs);
  assert.deepEqual(stored.conditions.map(c => c.status), ['broken', 'broken']);
  assert.equal(stored.observations['DEP-2'].fetchedAt, 2);
});

test('F9 a fresh occurrence on the same decision inherits Retry-After after removal', async () => {
  const kvs = createMockKvs();
  await seed(kvs);
  let posts = 0;
  await evaluateDecision(key, { ...evaluation(kvs), now: () => 1000,
    postComment: async () => { posts++; throw new RateLimitDeferredError(120); } });
  await seed(kvs, key, [{ ...rule('b'), key: 'DEP-3' }]);
  const run = time => evaluateDecision(key, { ...evaluation(kvs), now: () => time,
    postComment: async () => { posts++; } });
  await run(2000);
  assert.equal(posts, 1);
  await run(121001);
  assert.equal(posts, 2);
});

test('F11 concurrent lease acquisition has one winner and expired release cannot rewind checkpoint', async () => {
  const kvs = createMockKvs();
  let time = 0;
  const deps = { kvs, now: () => time };
  const acquired = await Promise.all(['a','b'].map(id => acquireReconcileLease(id, 10, deps)));
  assert.equal(acquired.filter(Boolean).length, 1);
  const old = acquired[0] ? 'a' : 'b';
  time = 11;
  assert.ok(await acquireReconcileLease('c', 10, deps));
  await setReconcileCheckpoint(key, { ...deps, ownerId: 'c' });
  await releaseReconcileLease(old, deps);
  await assert.rejects(setReconcileCheckpoint(null, { ...deps, ownerId: old }));
  assert.equal(await getReconcileCheckpoint(deps), key);
  assert.equal(await acquireReconcileLease('d', 10, deps), false);
});

test('F8/F11 interrupted failure write stops scan, budget resumes at first unprocessed key', async () => {
  const kvs = createMockKvs();
  for (const k of [key, 'KAN-2', 'KAN-3']) await seed(kvs, k);
  const transact = kvs.transact;
  kvs.transact = () => {
    const tx = transact();
    const set = tx.set;
    tx.set = (k,v,o) => {
      if (o.entityName === 'reconcile-failure') throw new Error('storage interrupted');
      return set.call(tx,k,v,o);
    };
    return tx;
  };
  let time = 0;
  const deps = { kvs, repair: noop, now: () => time, maxRunMs: 100 };
  await assert.rejects(runHourlyReconciliation({ ...deps, enqueue: async () => { throw new Error(); } }), /interrupted/);
  assert.equal(await getReconcileCheckpoint(deps), null);
  kvs.transact = transact;
  const seen = [];
  await runHourlyReconciliation({ ...deps, enqueue: async k => { seen.push(k); time += 110; } });
  assert.equal(await getReconcileCheckpoint(deps), key);
  await runHourlyReconciliation({ ...deps, enqueue: async k => seen.push(k) });
  assert.deepEqual(seen, [key, 'KAN-2', 'KAN-3']);
});

test('F5/F6 registered handlers bind preview to current owner, reject stale Keep and redact restricted IDs', async t => {
  const kvs = createMockKvs();
  for (const name of ['get','set','delete','entity','transact']) t.mock.method(sdk, name, kvs[name]);
  let owner = 'Bob', allowed = true;
  const legacy = { id: 'SECRET', key: 'DEP-2', type: 'same-owner', ownerId: 'alice',
    ownerName: 'Alice', accepted: 'moved from Alice to someone' };
  const who = user => ({ requestJira: async p => {
    const path = p.value_ ?? p.value ?? String(p);
    if (path.includes('mypermissions')) return response({ permissions: { EDIT_ISSUES: { havePermission: true } } });
    if (path.includes('properties')) return response({ value: { conditions: [legacy] } });
    if (path.includes('myself')) return response({ accountType: 'app', accountId: 'app' });
    if (user && !allowed && path.includes('DEP-2')) return response({}, 403);
    return response({ fields: { assignee: { accountId: owner, displayName: owner } } });
  } });
  t.mock.method(api, 'asApp', () => who(false));
  t.mock.method(api, 'asUser', () => who(true));
  const [preview] = (await call('list')).conditions;
  assert.match(preview.failureMessage, /Bob/);
  owner = 'Charlie';
  assert.ok((await call('keep', preview)).error);
  assert.equal((await read(kvs)).conditions[0].acceptedFailureKey, null);
  const [fresh] = (await call('list')).conditions;
  assert.notEqual(fresh.occurrenceId, preview.occurrenceId);
  assert.equal((await call('keep', fresh)).conditions[0].status, 'accepted');
  allowed = false;
  assert.doesNotMatch(JSON.stringify(await call('list')), /legacy-|DEP-2|Charlie|SECRET/);
  assert.ok((await call('remove', fresh)).error);
  assert.equal((await read(kvs)).conditions.length, 1);
});

test('F6 concurrent first Remove and migration cannot resurrect a removed watchlink', async () => {
  const kvs = createMockKvs();
  const deps = { kvs, requireRead: noop, requireEdit: noop, canRead: async () => true,
    getAppAccountId: async () => ({ ok: true, accountId: 'app' }),
    getActualLabels: async () => ({ labels: null }), evalDeps: evaluation(kvs),
    readLegacy: async () => response({ value: { conditions: [rule()] } }) };
  const handlers = createResolverHandlers(deps);
  const [preview] = (await handlers.list({ context })).conditions;
  const [removed] = await Promise.all([handlers.remove({ context, payload: preview }), handlers.recheck({ context })]);
  assert.equal(removed.error, undefined);
  assert.deepEqual((await read(kvs)).conditions, []);
  assert.deepEqual(await getWatchingDecisions('DEP-2', { kvs }), []);
});

test('F10 Add resolver refuses an unverified property 404', async () => {
  const kvs = createMockKvs();
  const handlers = createResolverHandlers({ kvs, requireRead: noop, requireEdit: noop,
    getFields: async () => ({ ok: true, fields: cancelled }),
    readLegacy: async () => response({}, 404), verifyIssueExists: async () => response({}, 403) });
  const result = await handlers.add({ context, payload: { type: 'not-cancelled', target: 'DEP-2' } });
  assert.ok(result.error);
  assert.equal((await read(kvs)).version, 0);
});

test('Rovo reports partial coverage without exhausting an unbounded search', async t => {
  const kvs = createMockKvs();
  t.mock.method(sdk, 'entity', kvs.entity);
  let calls = 0;
  t.mock.method(api, 'asUser', () => ({ requestJira: async () => {
    calls++;
    return response({ issues: Array.from({ length: 80 }, (_,i) => ({ key: 'KAN-' + i })), nextPageToken: 'next' });
  } }));
  const result = await listBroken();
  assert.equal(calls, 1);
  assert.equal(result.totalCandidates, null);
  assert.equal(result.truncated, true);
  assert.equal(result.inspected, 50);
});

test('F7 a newly added rule runs even at the exact timestamp of a previously evaluated rule', async () => {
  const kvs = createMockKvs();
  await seed(kvs);
  const deps = { ...evaluation(kvs), now: () => 1 };
  await evaluateDecision(key, deps);
  await mutateDecision(key, d => {
    d.conditions.push({ ...rule('b'), type: 'done-by', date: '2026-12-19' });
    return d;
  }, { kvs });
  await evaluateDecision(key, deps);
  assert.deepEqual((await read(kvs)).conditions.map(c => c.status), ['broken', 'broken']);
});

test('F11 simultaneous hourly runs enqueue a due failure overlapping the scan only once', async () => {
  const kvs = createMockKvs();
  await seed(kvs);
  const deps = { kvs, now: () => 0, repair: noop, enqueue: async () => { throw new Error(); } };
  await runHourlyReconciliation(deps);
  const seen = [];
  const run = () => runHourlyReconciliation({ ...deps, now: () => 70000, enqueue: async k => seen.push(k) });
  const runs = await Promise.all([run(), run()]);
  assert.equal(runs.filter(r => r.skipped).length, 1);
  assert.deepEqual(seen, [key]);
  assert.equal(await kvs.entity('reconcile-failure').get(key), undefined);
});

test('F3/F4 incomplete searches escalate visibly without authorizing a resend', async () => {
  const kvs = createMockKvs();
  await seed(kvs);
  let clock = 0, posts = 0;
  const deps = { ...evaluation(kvs), now: () => clock,
    postComment: async () => { posts++; throw Object.assign(new Error(), { ambiguous: true }); },
    listRecentComments: async () => ({ ok: true, complete: false, comments: [] }) };
  for (let i = 0; i < 9; i++) {
    await evaluateDecision(key, deps);
    clock += 60000;
  }
  const [notification] = (await read(kvs)).pendingNotifications;
  assert.equal(notification.reconcileAttempts, 0);
  assert.equal(notification.status, 'delivery-review');
  assert.equal(posts, 1);
  const handlers = createResolverHandlers({ kvs, requireRead: noop, canRead: async () => true });
  assert.equal((await handlers.list({ context })).conditions[0].deliveryReview, true);
});
