import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockKvs } from './mock-kvs.mjs';
import { getDecision, mutateDecision } from '../src/store.js';
import {
  DEFAULT_MIN_RECONCILE_DELAY_MS,
  evaluateDecision,
  isTrustedAppComment,
} from '../src/evaluate.js';
import {
  AppError,
  evalWorker,
  getActualLabels,
  getFields,
  listRecentComments,
  migrateLegacyPropertyIfNeeded,
  postComment,
  runHourlyReconciliation,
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

test('B1: isTrustedAppComment rejects missing author, unknown type, human, and other apps', () => {
  const appId = 'app-tripwire-123';
  assert.equal(isTrustedAppComment({ text: '[tripwire-1]' }, appId), false);
  assert.equal(isTrustedAppComment({ authorAccountId: 'u1', authorAccountType: 'unknown' }, appId), false);
  assert.equal(isTrustedAppComment({ authorAccountId: 'u1', authorAccountType: 'atlassian' }, appId), false);
  assert.equal(isTrustedAppComment({ authorAccountId: 'other-app', authorAccountType: 'app' }, appId), false);
  assert.equal(isTrustedAppComment({ authorAccountId: appId, authorAccountType: 'app' }, appId), true);
});

test('B2: listRecentComments rejects repeated pages, empty nonzero total, missing total, bad startAt, and duplicate IDs', async () => {
  const cases = [
    // Empty page with nonzero total
    async () => ({ ok: true, json: async () => ({ startAt: 0, total: 5, comments: [] }) }),
    // Missing total
    async () => ({ ok: true, json: async () => ({ startAt: 0, comments: [{ id: '1', body: {} }] }) }),
    // Contradictory startAt offset
    async () => ({ ok: true, json: async () => ({ startAt: 10, total: 1, comments: [{ id: '1', body: {} }] }) }),
    // Duplicate IDs on same page
    async () => ({ ok: true, json: async () => ({ startAt: 0, total: 2, comments: [{ id: '1', body: {} }, { id: '1', body: {} }] }) }),
  ];

  for (const fetchFn of cases) {
    const res = await listRecentComments('KAN-1', { pageSize: 50 }, fetchFn);
    assert.equal(res.complete, false);
  }
});

test('B3: delayed visibility protection keeps ambiguous across immediate search and delivers/reconciles once', async () => {
  assert.ok(DEFAULT_MIN_RECONCILE_DELAY_MS >= 10000);
  const kvs = createMockKvs();
  await mutateDecision('KAN-1', (d) => { d.conditions.push(cond()); return d; }, { kvs });

  let clock = 10000;
  let postMode = '500';
  const posted = [];
  const jiraComments = [];

  const deps = {
    kvs,
    now: () => clock,
    expectedAppAccountId: 'app-1',
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' }, updated: '2026-12-22T10:00:00Z' } }),
    syncLabels: async () => {},
    postComment: async (_k, text) => {
      if (postMode === '500') {
        jiraComments.push({ id: 'cm-delayed', text, authorAccountId: 'app-1', authorAccountType: 'app' });
        const err = new Error('500');
        err.ambiguous = true;
        throw err;
      }
      posted.push(text);
      return { commentId: 'cm-2' };
    },
    // First search doesn't see the comment yet (eventual consistency delay).
    listRecentComments: async () => ({ ok: true, complete: true, comments: clock < 20000 ? [] : [...jiraComments] }),
  };

  // 1. POST returns 500 -> ambiguous with nextReconcileAt = 10000 + 15000 = 25000.
  await evaluateDecision('KAN-1', deps);
  const after500 = await getDecision('KAN-1', { kvs });
  assert.equal(after500.pendingNotifications[0].status, 'ambiguous');
  assert.ok(after500.pendingNotifications[0].nextReconcileAt);

  // 2. Immediate recheck at t=12000 (invisible) -> must NOT resend!
  clock = 12000;
  postMode = 'ok';
  await evaluateDecision('KAN-1', deps);
  assert.equal(posted.length, 0);
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'ambiguous');

  // 3. Delayed check at t=30000 (now visible) -> reconciles to sent with zero duplicates!
  clock = 30000;
  await evaluateDecision('KAN-1', deps);
  assert.equal(posted.length, 0);
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'sent');
});

test('B4: legacy accepted and broken states map to current failureKeys without spurious alerts', async () => {
  const kvs = createMockKvs();
  await migrateLegacyPropertyIfNeeded('KAN-1', {
    kvs,
    requireEdit: async () => {},
    canRead: async () => true,
    readLegacy: async () => ({
      status: 200,
      ok: true,
      json: async () => ({
        value: {
          conditions: [
            { id: 'old-1', type: 'not-cancelled', key: 'KAN-2', accepted: 'KAN-2 was cancelled', detectedAt: '2026-12-20' },
            { id: 'old-2', type: 'done-by', key: 'KAN-3', date: '2026-12-19', broken: 'KAN-3 was not done by 2026-12-19', detectedAt: '2026-12-20' },
          ],
        },
      }),
    }),
  });

  const posted = [];
  await evaluateDecision('KAN-1', {
    kvs,
    today: '2026-12-22',
    getFields: async (k) =>
      k === 'KAN-2'
        ? { ok: true, fields: { status: { name: 'Cancelled' } } }
        : { ok: true, fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } },
    syncLabels: async () => {},
    postComment: async (_k, t) => { posted.push(t); return { commentId: 'cm-x' }; },
  });

  const after = await getDecision('KAN-1', { kvs });
  assert.equal(after.conditions[0].status, 'accepted');
  assert.equal(after.conditions[1].status, 'broken');
  assert.equal(posted.length, 0, 'legacy accepted/broken must not generate a new alert when unchanged');
});

test('B5 & B10: malformed legacy properties are rejected and read-only users cannot trigger migration', async () => {
  const kvs = createMockKvs();

  // Malformed conditions string
  await assert.rejects(
    () =>
      migrateLegacyPropertyIfNeeded('KAN-1', {
        kvs,
        requireEdit: async () => {},
        readLegacy: async () => ({ status: 200, ok: true, json: async () => ({ value: { conditions: 'bad' } }) }),
      }),
    (e) => e instanceof AppError && e.code === 'E_MIGRATION',
  );

  // Missing conditions field
  await assert.rejects(
    () =>
      migrateLegacyPropertyIfNeeded('KAN-1', {
        kvs,
        requireEdit: async () => {},
        readLegacy: async () => ({ status: 200, ok: true, json: async () => ({ value: {} }) }),
      }),
    (e) => e instanceof AppError && e.code === 'E_MIGRATION',
  );

  // Read-only user rejected before migration
  await assert.rejects(
    () =>
      migrateLegacyPropertyIfNeeded('KAN-1', {
        kvs,
        requireEdit: async () => { throw new AppError('E_PERMISSION', 'No edit permission'); },
      }),
    (e) => e instanceof AppError && e.code === 'E_PERMISSION',
  );
  assert.equal((await getDecision('KAN-1', { kvs })).version, 0);
});

test('B6: temporary 404 does not advance observation ordering, and deadline re-evaluates on same updatedAt', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => { d.conditions.push(cond({ type: 'done-by', date: '2026-12-20', expected: 'KAN-2 is done by 2026-12-20' })); return d; },
    { kvs },
  );

  // 1. Temporary 404 at t=9000 -> must NOT set observations['KAN-2']!
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 9000,
    today: '2026-12-19',
    getFields: async () => ({ ok: true, fields: null }),
    syncLabels: async () => {},
    postComment: async () => ({ commentId: 'cm-1' }),
  });
  assert.equal((await getDecision('KAN-1', { kvs })).observations['KAN-2'], undefined);

  // 2. Valid response with updated='2026-12-19T10:00:00Z' -> healthy on 2026-12-19.
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 10000,
    today: '2026-12-19',
    getFields: async () => ({ ok: true, fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } }, updated: '2026-12-19T10:00:00Z' } }),
    syncLabels: async () => {},
    postComment: async () => ({ commentId: 'cm-2' }),
  });
  assert.equal((await getDecision('KAN-1', { kvs })).conditions[0].status, 'healthy');

  // 3. Same updated='2026-12-19T10:00:00Z' on 2026-12-21 -> deadline check still runs and marks broken!
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 11000,
    today: '2026-12-21',
    getFields: async () => ({ ok: true, fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } }, updated: '2026-12-19T10:00:00Z' } }),
    syncLabels: async () => {},
    postComment: async () => ({ commentId: 'cm-3' }),
  });
  assert.equal((await getDecision('KAN-1', { kvs })).conditions[0].status, 'broken');
});

test('B7: hourly reconciliation advances checkpoint past permanently failing item and >100 decisions', async () => {
  const kvs = createMockKvs();
  for (let i = 1; i <= 105; i += 1) {
    const key = `KAN-${String(i).padStart(3, '0')}`;
    await mutateDecision(key, (d) => { d.conditions.push(cond({ key: `DEP-${i}` })); return d; }, { kvs });
  }

  const enqueued = [];
  const enqueue = async (key) => {
    if (key === 'KAN-002') throw new Error('Simulated queue failure for KAN-002');
    enqueued.push(key);
  };

  await runHourlyReconciliation({ kvs, batchSize: 50, enqueue, repair: async () => {} });
  await runHourlyReconciliation({ kvs, batchSize: 50, enqueue, repair: async () => {} });
  await runHourlyReconciliation({ kvs, batchSize: 50, enqueue, repair: async () => {} });

  assert.equal(enqueued.length, 104);
  assert.ok(enqueued.includes('KAN-105'));
});

test('B8 & B9: label failure does not block notification delivery, and worker preserves Retry-After', async () => {
  const kvs = createMockKvs();
  await mutateDecision('KAN-1', (d) => { d.conditions.push(cond()); return d; }, { kvs });

  const posted = [];
  const errRes = await evalWorker(
    { body: { decisionKey: 'KAN-1', reconcile: true } },
    {
      expectedAppAccountId: 'app-1',
      getActualLabels: async () => ({ labels: { watched: false, broken: false }, error: null }),
      evalDeps: {
        kvs,
        getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' }, updated: '2026-12-22T10:00:00Z' } }),
        syncLabels: async () => { throw new Error('Simulated persistent label failure'); },
        postComment: async (_k, text) => { posted.push(text); return { commentId: 'cm-b9' }; },
      },
    },
  );

  assert.equal(posted.length, 1, 'notification must still be delivered when label sync fails');
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'sent');
  assert.equal(errRes.retryOptions.retryReason, 'FUNCTION_RETRY_REQUEST');

  // Verify postComment HTTP 429 Retry-After 120 propagates through evalWorker
  await assert.rejects(
    () =>
      postComment('KAN-1', 'hi', {
        requestJira: async () => ({
          status: 429,
          ok: false,
          headers: { get: (h) => (h.toLowerCase() === 'retry-after' ? '120' : null) },
        }),
      }),
    (e) => e.name === 'RateLimitDeferredError' && e.retryAfter === 120,
  );

  // Verify getFields HTTP 500 returns retryable and getActualLabels propagates error
  const f500 = await getFields({ requestJira: async () => ({ status: 500, ok: false }) }, 'KAN-2');
  assert.equal(f500.reason, 'retryable');
  const lblErr = await getActualLabels('KAN-1', { requestJira: async () => ({ status: 500, ok: false }) });
  assert.ok(lblErr.error);
});
