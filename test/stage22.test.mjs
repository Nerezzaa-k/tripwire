import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockKvs } from './mock-kvs.mjs';
import {
  getDecision,
  getReconcileCheckpoint,
  getWatchingDecisions,
  listWatchedDecisionsBatch,
  mutateDecision,
} from '../src/store.js';
import { evaluateDecision, viewForUser } from '../src/evaluate.js';
import {
  handler,
  hourly,
  evalWorker,
  listBroken,
  onIssueChange,
  RateLimitDeferredError,
  requestJiraWithRetry,
} from '../src/index.js';

function cond(overrides = {}) {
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

test('concurrent claims of an existing pending notification post only ONE comment', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.conditions.push(cond({ id: 'c1', status: 'broken', failureKey: 'cancelled', occurrenceId: 'occ-1' }));
      d.pendingNotifications.push({
        occurrenceId: 'occ-1',
        conditionId: 'c1',
        linkedKey: 'KAN-2',
        type: 'not-cancelled',
        failureKey: 'cancelled',
        detectedAt: '2026-12-22',
        status: 'pending',
        claimId: null,
        claimAt: null,
        batchRef: null,
        commentId: null,
      });
      return d;
    },
    { kvs },
  );

  const posted = [];
  const deps = {
    kvs,
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' } } }),
    syncLabels: async () => {},
    postComment: async (k, text) => {
      posted.push({ k, text });
      return { commentId: `cm-${posted.length}` };
    },
    listRecentComments: async () => ({ ok: true, complete: true, comments: [] }),
  };

  await Promise.all([evaluateDecision('KAN-1', deps), evaluateDecision('KAN-1', deps)]);
  assert.equal(posted.length, 1);
  const saved = await getDecision('KAN-1', { kvs });
  assert.equal(saved.pendingNotifications[0].status, 'sent');
  assert.equal(saved.pendingNotifications[0].commentId, 'cm-1');
});

test('successful Jira POST followed by KVS ack failure does not reset to pending or duplicate', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.conditions.push(cond({ id: 'c1' }));
      return d;
    },
    { kvs },
  );

  const jiraComments = [];
  let failNextUpdate = false;
  const wrappedKvs = {
    ...kvs,
    entity: (n) => kvs.entity(n),
    transact: () => {
      const tx = kvs.transact();
      const origExec = tx.execute.bind(tx);
      tx.execute = async () => {
        if (failNextUpdate) {
          failNextUpdate = false;
          throw new Error('Simulated KVS ack outage');
        }
        return origExec();
      };
      return tx;
    },
  };

  let clock = 1000;
  const deps = {
    kvs: wrappedKvs,
    now: () => clock,
    staleClaimMs: 500,
    expectedAppAccountId: 'app-tripwire',
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' } } }),
    syncLabels: async () => {},
    postComment: async (_k, text) => {
      // Trigger KVS ack failure right after Jira POST succeeds!
      failNextUpdate = true;
      jiraComments.push({
        id: 'cm-99',
        text,
        authorAccountId: 'app-tripwire',
        authorAccountType: 'app',
      });
      return { commentId: 'cm-99' };
    },
    listRecentComments: async () => ({ ok: true, complete: true, comments: [...jiraComments] }),
  };

  await evaluateDecision('KAN-1', deps);
  assert.equal(jiraComments.length, 1);
  // Must stay 'sending' (NOT reset to 'pending')!
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'sending');

  // Advance clock past staleClaimMs -> reconciliation finds cm-99 and marks 'sent' without re-posting!
  clock = 5000;
  await evaluateDecision('KAN-1', deps);
  assert.equal(jiraComments.length, 1);
  const after = await getDecision('KAN-1', { kvs });
  assert.equal(after.pendingNotifications[0].status, 'sent');
  assert.equal(after.pendingNotifications[0].commentId, 'cm-99');
});

test('invocation crash after claim and before POST recovers after staleClaimMs and delivers once', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.conditions.push(cond({ id: 'c1', status: 'broken', failureKey: 'cancelled', occurrenceId: 'occ-1' }));
      d.pendingNotifications.push({
        occurrenceId: 'occ-1',
        conditionId: 'c1',
        linkedKey: 'KAN-2',
        type: 'not-cancelled',
        failureKey: 'cancelled',
        detectedAt: '2026-12-22',
        status: 'sending',
        claimId: 'dead-claim',
        claimAt: new Date(1000).toISOString(),
        batchRef: 'tripwire-deadbeef',
        commentId: null,
      });
      return d;
    },
    { kvs },
  );

  const posted = [];
  const deps = {
    kvs,
    now: () => 500000,
    staleClaimMs: 60000,
    expectedAppAccountId: 'app-tripwire',
    minNegativeSearchesBeforeResend: 1,
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' } } }),
    syncLabels: async () => {},
    postComment: async (_k, text) => {
      posted.push(text);
      return { commentId: 'cm-recovered' };
    },
    listRecentComments: async () => ({ ok: true, complete: true, comments: [] }),
  };

  await evaluateDecision('KAN-1', deps);
  assert.equal(posted.length, 1);
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'sent');
});

test('failed comment search does NOT reset ambiguous notification to pending', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.conditions.push(cond({ id: 'c1', status: 'broken', failureKey: 'cancelled', occurrenceId: 'occ-1' }));
      d.pendingNotifications.push({
        occurrenceId: 'occ-1',
        conditionId: 'c1',
        linkedKey: 'KAN-2',
        type: 'not-cancelled',
        failureKey: 'cancelled',
        detectedAt: '2026-12-22',
        status: 'ambiguous',
        claimId: 'c-amb',
        claimAt: new Date(1000).toISOString(),
        batchRef: 'tripwire-amb1',
        commentId: null,
      });
      return d;
    },
    { kvs },
  );

  const posted = [];
  await evaluateDecision('KAN-1', {
    kvs,
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' } } }),
    syncLabels: async () => {},
    postComment: async (_k, text) => {
      posted.push(text);
      return { commentId: 'cm-dup' };
    },
    listRecentComments: async () => ({ ok: false, comments: [] }),
  });

  assert.equal(posted.length, 0);
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'ambiguous');
});

test('broken -> unavailable -> same broken state preserves occurrenceId and sends no duplicate comment', async () => {
  const kvs = createMockKvs();
  await mutateDecision('KAN-1', (d) => { d.conditions.push(cond()); return d; }, { kvs });

  let mode = 'cancelled';
  const posted = [];
  let clock = 1000;
  const deps = {
    kvs,
    now: () => { clock += 100; return clock; },
    getFields: async () => {
      if (mode === 'forbidden') return { ok: false, reason: 'forbidden' };
      return { ok: true, fields: { status: { name: mode === 'cancelled' ? 'Cancelled' : 'In Progress' } } };
    },
    syncLabels: async () => {},
    postComment: async (_k, text) => { posted.push(text); return { commentId: 'cm-1' }; },
    listRecentComments: async () => ({ ok: true, complete: true, comments: [] }),
  };

  await evaluateDecision('KAN-1', deps);
  const occ1 = (await getDecision('KAN-1', { kvs })).conditions[0].occurrenceId;
  assert.equal(posted.length, 1);

  mode = 'forbidden';
  await evaluateDecision('KAN-1', deps);
  assert.equal((await getDecision('KAN-1', { kvs })).conditions[0].status, 'unavailable');

  mode = 'cancelled';
  await evaluateDecision('KAN-1', deps);
  const final = await getDecision('KAN-1', { kvs });
  assert.equal(final.conditions[0].status, 'broken');
  assert.equal(final.conditions[0].occurrenceId, occ1);
  assert.equal(posted.length, 1);
});

test('older Jira snapshot arriving after newer evaluation is discarded', async () => {
  const kvs = createMockKvs();
  await mutateDecision('KAN-1', (d) => { d.conditions.push(cond()); return d; }, { kvs });

  // Newer observation at t=5000 marks it Cancelled.
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 5000,
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' } }, observedAt: 5000 }),
    syncLabels: async () => {},
    postComment: async () => ({ commentId: 'cm-1' }),
    listRecentComments: async () => ({ ok: true, complete: true, comments: [] }),
  });

  // Older observation from t=2000 says In Progress -> must be discarded!
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 2000,
    getFields: async () => ({ ok: true, fields: { status: { name: 'In Progress' } }, observedAt: 2000 }),
    syncLabels: async () => {},
    postComment: async () => ({ commentId: 'cm-2' }),
    listRecentComments: async () => ({ ok: true, complete: true, comments: [] }),
  });

  assert.equal((await getDecision('KAN-1', { kvs })).conditions[0].status, 'broken');
});

test('notification is dropped if condition recovers before delivery', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.conditions.push(cond({ id: 'c1', status: 'broken', failureKey: 'cancelled', occurrenceId: 'occ-old' }));
      d.pendingNotifications.push({
        occurrenceId: 'occ-old',
        conditionId: 'c1',
        linkedKey: 'KAN-2',
        type: 'not-cancelled',
        failureKey: 'cancelled',
        detectedAt: '2026-12-22',
        status: 'pending',
      });
      return d;
    },
    { kvs },
  );

  const posted = [];
  await evaluateDecision('KAN-1', {
    kvs,
    getFields: async () => ({ ok: true, fields: { status: { name: 'In Progress' } } }),
    syncLabels: async () => {},
    postComment: async (_k, t) => { posted.push(t); return { commentId: 'cm-x' }; },
  });

  assert.equal(posted.length, 0);
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications.length, 0);
});

test('atomic decision + watchlink update rolls back cleanly on transaction failure', async () => {
  const kvs = createMockKvs();
  const failingKvs = {
    ...kvs,
    entity: (n) => kvs.entity(n),
    transact: () => {
      const tx = kvs.transact();
      tx.execute = async () => { throw new Error('Simulated transaction abort'); };
      return tx;
    },
  };

  await assert.rejects(
    () => mutateDecision('KAN-1', (d) => { d.conditions.push(cond({ key: 'KAN-9' })); return d; }, { kvs: failingKvs }),
    /Simulated transaction abort/,
  );

  assert.equal((await getDecision('KAN-1', { kvs })).version, 0);
  assert.deepEqual(await getWatchingDecisions('KAN-9', { kvs }), []);
});

test('restricted condition redacts ALL identifying fields in serialized output and comments', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.conditions.push(
        cond({
          id: 'c-secret',
          type: 'same-owner',
          key: 'SECRET-42',
          ownerId: 'acc-9',
          ownerName: 'Top Secret Owner',
          expected: 'SECRET-42 stays with Top Secret Owner',
          status: 'broken',
          failureKey: 'owner:unassigned',
          failureMessage: 'SECRET-42 moved from Top Secret Owner to unassigned',
          detectedAt: '2026-12-22',
          occurrenceId: 'occ-secret',
        }),
      );
      d.pendingNotifications.push({
        occurrenceId: 'occ-secret',
        conditionId: 'c-secret',
        linkedKey: 'SECRET-42',
        type: 'same-owner',
        failureKey: 'owner:unassigned',
        detectedAt: '2026-12-22',
        status: 'pending',
      });
      return d;
    },
    { kvs },
  );

  const posted = [];
  await evaluateDecision('KAN-1', {
    kvs,
    getFields: async () => ({ ok: true, fields: { assignee: null } }),
    syncLabels: async () => {},
    postComment: async (_k, text) => { posted.push(text); return { commentId: 'cm-1' }; },
  });

  // Generic comment MUST be posted and must not leak linked issue key, condition type, or owner name.
  assert.equal(posted.length, 1);
  assert.doesNotMatch(posted[0], /SECRET-42|same-owner|Top Secret Owner/);

  const record = await getDecision('KAN-1', { kvs });
  const serializedView = JSON.stringify(await viewForUser({}, record.conditions, async () => false));
  assert.doesNotMatch(serializedView, /SECRET-42|same-owner|Top Secret Owner|2026-12-22|occ-secret/);
});

test('invalid reconciliation checkpoint is ignored and zero-condition dirty labels are still batched', async () => {
  const kvs = createMockKvs();
  await kvs.set('tripwire:reconcile-checkpoint', { lastDecisionKey: 'invalid key!' });
  assert.equal(await getReconcileCheckpoint({ kvs }), null);

  // Decision with 0 conditions but dirty watched label still appears in reconciliation batch.
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.labelsSynced = { watched: true, broken: false };
      return d;
    },
    { kvs },
  );
  const batch = await listWatchedDecisionsBatch(null, 25, { kvs });
  assert.deepEqual(batch.keys, ['KAN-1']);
});

test('final-condition removal cleans up Jira labels', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.labelsSynced = { watched: true, broken: true };
      return d;
    },
    { kvs },
  );

  const synced = [];
  await evaluateDecision('KAN-1', {
    kvs,
    getFields: async () => ({ ok: true, fields: null }),
    syncLabels: async (_k, labels) => { synced.push(labels); },
    postComment: async () => ({ commentId: 'cm-0' }),
  });

  assert.deepEqual(synced, [{ watched: false, broken: false }]);
  assert.deepEqual((await getDecision('KAN-1', { kvs })).labelsSynced, { watched: false, broken: false });
});

test('long Retry-After throws RateLimitDeferredError immediately without inline retry', async () => {
  let calls = 0;
  const who = {
    requestJira: async () => {
      calls += 1;
      return {
        status: 429,
        ok: false,
        headers: { get: (h) => (h.toLowerCase() === 'retry-after' ? '45' : null) },
      };
    },
  };

  await assert.rejects(
    () => requestJiraWithRetry(who, '/rest/api/3/issue/KAN-2', {}, { allowRetry: true, maxInlineWaitSec: 5 }),
    (err) => err instanceof RateLimitDeferredError && err.retryAfter === 45,
  );
  assert.equal(calls, 1);
});

test('backend entry-point exports all manifest-referenced handlers', () => {
  assert.equal(typeof handler, 'function');
  assert.equal(typeof onIssueChange, 'function');
  assert.equal(typeof hourly, 'function');
  assert.equal(typeof evalWorker, 'function');
  assert.equal(typeof listBroken, 'function');
});
