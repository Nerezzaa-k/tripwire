import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockKvs } from './mock-kvs.mjs';
import {
  getDecision,
  getWatchingDecisions,
  mutateDecision,
} from '../src/store.js';
import { evaluateDecision, viewForUser } from '../src/evaluate.js';

function makeCondition(overrides = {}) {
  return {
    id: overrides.id || 'c1',
    type: overrides.type || 'not-cancelled',
    key: overrides.key || 'KAN-2',
    date: overrides.date || null,
    ownerId: overrides.ownerId || null,
    ownerName: overrides.ownerName || null,
    expected: overrides.expected || 'KAN-2 is not cancelled',
    status: 'healthy',
    failureKey: null,
    failureMessage: null,
    detectedAt: null,
    occurrenceId: null,
    acceptedFailureKey: null,
    acceptedAt: null,
    ...overrides,
  };
}

function createEvalHarness(kvs, initialFields) {
  const fieldsByKey = { ...initialFields };
  const labelCalls = [];
  const commentCalls = [];
  let recentComments = [];
  let failLabels = false;
  let failComment = null; // null | 'definite' | 'ambiguous'

  const deps = {
    kvs,
    today: '2026-12-22',
    expectedAppAccountId: 'app-tripwire',
    getFields: async (key) => {
      const val = fieldsByKey[key];
      if (val && val.__forbidden) return { ok: false, reason: 'forbidden' };
      return { ok: true, fields: val ?? null };
    },
    syncLabels: async (key, labels) => {
      if (failLabels) throw new Error('Simulated label API failure');
      labelCalls.push({ key, labels });
    },
    postComment: async (key, text) => {
      if (failComment === 'definite') {
        throw new Error('Simulated 403 comment failure');
      }
      if (failComment === 'ambiguous') {
        // Simulate 503 where the comment actually landed on Jira before the timeout!
        recentComments.push(text);
        const err = new Error('Simulated 503 ambiguous timeout');
        err.ambiguous = true;
        throw err;
      }
      commentCalls.push({ key, text });
      recentComments.push(text);
    },
    listRecentComments: async () => ({
      ok: true,
      complete: true,
      comments: recentComments.map((text, idx) => ({
        id: `cm-${idx}`,
        text,
        authorAccountId: 'app-tripwire',
        authorAccountType: 'app',
      })),
    }),
  };

  return {
    fieldsByKey,
    labelCalls,
    commentCalls,
    deps,
    setFailLabels: (v) => { failLabels = v; },
    setFailComment: (v) => { failComment = v; },
  };
}

test('concurrent evaluations on the same decision generate only ONE comment', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.conditions.push(makeCondition({ type: 'done-by', date: '2026-12-20', expected: 'KAN-2 is done by 2026-12-20' }));
      return d;
    },
    { kvs },
  );

  const harness = createEvalHarness(kvs, {
    'KAN-2': { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
  });

  // Run two evaluations concurrently via Promise.all.
  await Promise.all([
    evaluateDecision('KAN-1', harness.deps),
    evaluateDecision('KAN-1', harness.deps),
  ]);

  assert.equal(harness.commentCalls.length, 1);
  // Comment must not leak restricted details beyond linked key and condition type.
  assert.doesNotMatch(harness.commentCalls[0].text, /In Progress/);
});

test('concurrent condition additions preserve BOTH conditions via optimistic-lock retries', async () => {
  const kvs = createMockKvs();

  await Promise.all([
    mutateDecision(
      'KAN-1',
      (d) => {
        d.conditions.push(makeCondition({ id: 'cA', key: 'KAN-2' }));
        return d;
      },
      { kvs },
    ),
    mutateDecision(
      'KAN-1',
      (d) => {
        d.conditions.push(makeCondition({ id: 'cB', key: 'KAN-3', expected: 'KAN-3 is not cancelled' }));
        return d;
      },
      { kvs },
    ),
  ]);

  const reloaded = await getDecision('KAN-1', { kvs });
  assert.equal(reloaded.conditions.length, 2);
  assert.deepEqual(reloaded.conditions.map((c) => c.id).sort(), ['cA', 'cB']);
});

test('broken -> accepted -> healthy -> same failure alerts again', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.conditions.push(makeCondition({ id: 'c1', type: 'not-cancelled', key: 'KAN-2' }));
      return d;
    },
    { kvs },
  );

  const harness = createEvalHarness(kvs, {
    'KAN-2': { status: { name: 'Cancelled' } },
  });

  // 1. First failure -> 1st alert.
  await evaluateDecision('KAN-1', harness.deps);
  assert.equal(harness.commentCalls.length, 1);

  // 2. Team clicks Keep -> accepted.
  await mutateDecision(
    'KAN-1',
    (d) => {
      const c = d.conditions[0];
      c.status = 'accepted';
      c.acceptedFailureKey = c.failureKey;
      c.acceptedAt = '2026-12-22';
      return d;
    },
    { kvs },
  );
  await evaluateDecision('KAN-1', harness.deps);
  assert.equal((await getDecision('KAN-1', { kvs })).conditions[0].status, 'accepted');

  // 3. Ticket is reopened (genuinely recovers) -> acceptedFailureKey cleared.
  harness.fieldsByKey['KAN-2'] = { status: { name: 'In Progress' } };
  await evaluateDecision('KAN-1', harness.deps);
  const afterRecovery = await getDecision('KAN-1', { kvs });
  assert.equal(afterRecovery.conditions[0].status, 'healthy');
  assert.equal(afterRecovery.conditions[0].acceptedFailureKey, null);

  // 4. Ticket is cancelled AGAIN with the exact same failure -> MUST generate a 2nd alert!
  harness.fieldsByKey['KAN-2'] = { status: { name: 'Cancelled' } };
  await evaluateDecision('KAN-1', harness.deps);
  assert.equal(harness.commentCalls.length, 2);
});

test('comment failure is recovered on next run, and ambiguous 503 reconciles without duplicate', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.conditions.push(makeCondition({ id: 'c1', type: 'not-cancelled', key: 'KAN-2' }));
      return d;
    },
    { kvs },
  );

  const harness = createEvalHarness(kvs, {
    'KAN-2': { status: { name: 'Cancelled' } },
  });

  // 1. Definite comment failure -> state is broken, notification remains pending.
  harness.setFailComment('definite');
  await evaluateDecision('KAN-1', harness.deps);
  assert.equal(harness.commentCalls.length, 0);
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'pending');

  // 2. Ambiguous 503 where Jira actually created the comment -> marked ambiguous.
  harness.setFailComment('ambiguous');
  await evaluateDecision('KAN-1', harness.deps);
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'ambiguous');

  // 3. Next run reconciles via listRecentComments and marks sent WITHOUT posting a duplicate!
  harness.setFailComment(null);
  await evaluateDecision('KAN-1', harness.deps);
  assert.equal(harness.commentCalls.length, 0);
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'sent');
});

test('label failure is reconciled on subsequent evaluation', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.conditions.push(makeCondition({ id: 'c1', type: 'not-cancelled', key: 'KAN-2' }));
      return d;
    },
    { kvs },
  );

  const harness = createEvalHarness(kvs, {
    'KAN-2': { status: { name: 'In Progress' } },
  });
  harness.setFailLabels(true);
  await evaluateDecision('KAN-1', harness.deps);
  assert.equal((await getDecision('KAN-1', { kvs })).labelsSynced.watched, false);

  harness.setFailLabels(false);
  await evaluateDecision('KAN-1', harness.deps);
  assert.equal((await getDecision('KAN-1', { kvs })).labelsSynced.watched, true);
  assert.equal(harness.labelCalls.length, 1);
});

test('reverse watchlink index tracks added and removed linked issues atomically', async () => {
  const kvs = createMockKvs();
  const c1 = makeCondition({ id: 'c1', key: 'KAN-2' });
  const c2 = makeCondition({ id: 'c2', key: 'KAN-3' });

  await mutateDecision('KAN-1', (d) => { d.conditions.push(c1, c2); return d; }, { kvs });
  assert.deepEqual(await getWatchingDecisions('KAN-2', { kvs }), ['KAN-1']);
  assert.deepEqual(await getWatchingDecisions('KAN-3', { kvs }), ['KAN-1']);

  await mutateDecision('KAN-1', (d) => { d.conditions = [c2]; return d; }, { kvs });
  assert.deepEqual(await getWatchingDecisions('KAN-2', { kvs }), []);
  assert.deepEqual(await getWatchingDecisions('KAN-3', { kvs }), ['KAN-1']);
});

test('malformed KVS record throws instead of silently overwriting', async () => {
  const kvs = createMockKvs();
  await kvs.transact().set('KAN-1', { schemaVersion: 1, version: 1, conditions: 'corrupt' }, { entityName: 'decision' }).execute();
  await assert.rejects(() => getDecision('KAN-1', { kvs }), /Malformed conditions/);
});

test('restricted linked issue (403) is marked unavailable and redacted for unauthorized viewers', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.conditions.push(
        makeCondition({
          id: 'c1',
          type: 'same-owner',
          key: 'SECRET-9',
          ownerId: 'acc-1',
          ownerName: 'Secret Owner',
          expected: 'SECRET-9 stays with Secret Owner',
        }),
      );
      return d;
    },
    { kvs },
  );

  const harness = createEvalHarness(kvs, { 'SECRET-9': { __forbidden: true } });
  await evaluateDecision('KAN-1', harness.deps);
  const record = await getDecision('KAN-1', { kvs });
  assert.equal(record.conditions[0].status, 'unavailable');

  // Viewer without read access to SECRET-9 sees redacted output.
  const redacted = await viewForUser({}, record.conditions, async () => false);
  assert.equal(redacted[0].restricted, true);
  assert.equal(redacted[0].failureMessage, null);
  assert.doesNotMatch(JSON.stringify(redacted), /Secret Owner|SECRET-42/);
});
