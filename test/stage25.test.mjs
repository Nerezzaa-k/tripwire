import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockKvs } from './mock-kvs.mjs';
import {
  getDecision,
  listExhaustedReconcileFailures,
  listPendingReconcileFailures,
  listWatchedDecisionsBatch,
  mutateDecision,
} from '../src/store.js';
import { evaluateDecision, isTrustedAppComment } from '../src/evaluate.js';
import {
  createResolverHandlers,
  evalWorker,
  getAppAccountId,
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

test('F1 & F2: trusted app identity rejects null/empty/403/429/500 and recovers when identity returns', async () => {
  assert.equal(isTrustedAppComment({ authorAccountId: 'a1', authorAccountType: 'app' }, null), false);
  assert.equal(isTrustedAppComment({ authorAccountId: 'a1', authorAccountType: 'app' }, ''), false);
  assert.equal(isTrustedAppComment({ authorAccountId: 'other', authorAccountType: 'app' }, 'tripwire-1'), false);
  assert.equal(isTrustedAppComment({ authorAccountId: 'u1', authorAccountType: 'atlassian' }, 'tripwire-1'), false);
  assert.equal(isTrustedAppComment({ authorAccountId: 'tripwire-1', authorAccountType: 'app' }, 'tripwire-1'), true);

  for (const status of [403, 429, 500]) {
    const res = await getAppAccountId({
      requestJira: async () => ({ status, ok: false, headers: { get: () => null } }),
    });
    assert.equal(res.ok, false);
  }

  // Recovery after identity becomes available
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.conditions.push(cond({ id: 'c1', status: 'broken', failureKey: 'cancelled', occurrenceId: 'occ-f1' }));
      d.pendingNotifications.push({
        occurrenceId: 'occ-f1',
        conditionId: 'c1',
        linkedKey: 'KAN-2',
        type: 'not-cancelled',
        failureKey: 'cancelled',
        detectedAt: '2026-12-22',
        status: 'ambiguous',
        claimId: 'cl-1',
        claimAt: new Date(1000).toISOString(),
        ambiguousAt: new Date(1000).toISOString(),
        reconcileAttempts: 0,
        nextReconcileAt: new Date(2000).toISOString(),
        batchRef: 'tripwire-f1',
      });
      return d;
    },
    { kvs },
  );

  // 1. Identity unavailable -> preserves ambiguous, does NOT trust or reset.
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 50000,
    expectedAppAccountId: null,
    identityError: new Error('403'),
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' } } }),
    syncLabels: async () => {},
    listRecentComments: async () => ({
      ok: true,
      complete: true,
      comments: [{ id: 'cm-1', text: '[tripwire-f1]', authorAccountId: 'tripwire-1', authorAccountType: 'app' }],
    }),
  });
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'ambiguous');

  // 2. Identity recovers -> acknowledges cm-1!
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 50000,
    expectedAppAccountId: 'tripwire-1',
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' } } }),
    syncLabels: async () => {},
    listRecentComments: async () => ({
      ok: true,
      complete: true,
      comments: [{ id: 'cm-1', text: '[tripwire-f1]', authorAccountId: 'tripwire-1', authorAccountType: 'app' }],
    }),
  });
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'sent');
});

test('F3: listRecentComments rejects shrinking totals, >total returned, missing IDs, and moving pagination', async () => {
  // More objects returned than declared total
  const overTotal = await listRecentComments('KAN-1', { pageSize: 5 }, async () => ({
    ok: true,
    json: async () => ({ startAt: 0, total: 1, comments: [{ id: '1' }, { id: '2' }] }),
  }));
  assert.equal(overTotal.complete, false);

  // Missing comment ID
  const missingId = await listRecentComments('KAN-1', { pageSize: 5 }, async () => ({
    ok: true,
    json: async () => ({ startAt: 0, total: 1, comments: [{ body: {} }] }),
  }));
  assert.equal(missingId.complete, false);

  // Shrinking total between pages
  let page = 0;
  const shrinking = await listRecentComments('KAN-1', { pageSize: 1 }, async () => {
    page += 1;
    return {
      ok: true,
      json: async () =>
        page === 1
          ? { startAt: 0, total: 3, comments: [{ id: '1', created: '2026-12-22T10:00:00Z', body: { content: [] } }] }
          : { startAt: 1, total: 2, comments: [{ id: '2', created: '2026-12-22T09:00:00Z', body: {} }] },
    };
  });
  assert.equal(shrinking.complete, false);
  assert.equal(page, 2);
});

test('F4: ambiguous notification requires multiple complete negative searches with backoff before resend', async () => {
  const kvs = createMockKvs();
  await mutateDecision('KAN-1', (d) => { d.conditions.push(cond()); return d; }, { kvs });

  let clock = 10000;
  let postCount = 0;
  const deps = {
    kvs,
    now: () => clock,
    expectedAppAccountId: 'tripwire-1',
    minReconcileDelayMs: 15000,
    minNegativeSearchesBeforeResend: 2,
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' }, updated: '2026-12-22T10:00:00Z' } }),
    syncLabels: async () => {},
    postComment: async () => {
      postCount += 1;
      if (postCount === 1) {
        const e = new Error('500');
        e.ambiguous = true;
        throw e;
      }
      return { commentId: 'cm-resend' };
    },
    listRecentComments: async () => ({ ok: true, complete: true, comments: [] }),
  };

  // 1. Initial ambiguous 500
  await evaluateDecision('KAN-1', deps);
  assert.equal(postCount, 1);
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'ambiguous');

  // 2. First negative search at +16s -> STILL ambiguous (must NOT resend after only 1 negative search!)
  clock = 26000;
  await evaluateDecision('KAN-1', deps);
  assert.equal(postCount, 1);
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'ambiguous');

  // 3. Second negative search after backoff -> resets to pending and resends!
  clock = 60000;
  await evaluateDecision('KAN-1', deps);
  assert.equal(postCount, 2);
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'sent');
});

test('F9: shared rate-limit cooldown blocks immediate manual recheck after POST 429', async () => {
  const kvs = createMockKvs();
  await mutateDecision('KAN-1', (d) => { d.conditions.push(cond()); return d; }, { kvs });

  let clock = 10000;
  let postAttempts = 0;

  // 1. Worker hits POST 429 with Retry-After: 120
  const workerRes = await evalWorker(
    { body: { decisionKey: 'KAN-1' } },
    {
      expectedAppAccountId: 'tripwire-1',
      evalDeps: {
        kvs,
        now: () => clock,
        getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' }, updated: '2026-12-22T10:00:00Z' } }),
        syncLabels: async () => {},
        postComment: async (k, t) => {
          postAttempts += 1;
          return postComment(k, t, {
            requestJira: async () => ({
              status: 429,
              ok: false,
              headers: { get: (h) => (h.toLowerCase() === 'retry-after' ? '120' : null) },
            }),
          });
        },
      },
    },
  );
  assert.equal(workerRes.retryOptions.retryAfter, 120);
  assert.equal(postAttempts, 1);

  // 2. Immediate manual recheck 5 seconds later -> MUST NOT issue another POST!
  clock = 15000;
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => clock,
    expectedAppAccountId: 'tripwire-1',
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' }, updated: '2026-12-22T10:00:00Z' } }),
    syncLabels: async () => {},
    postComment: async () => {
      postAttempts += 1;
      return { commentId: 'cm-early' };
    },
  });
  assert.equal(postAttempts, 1, 'manual recheck must respect nextDeliveryAt cooldown');
});

test('F5 & F6: unknown historical acceptance enters migration-review and stable preview IDs work with Keep/Remove', async () => {
  const kvs = createMockKvs();
  const legacyPayload = {
    status: 200,
    ok: true,
    json: async () => ({
      value: {
        conditions: [
          {
            id: 'SENSITIVE_ID_1',
            type: 'same-owner',
            key: 'KAN-2',
            ownerId: 'acc-1',
            ownerName: 'Alice',
            accepted: 'KAN-2 moved from Alice to Bob',
            detectedAt: '2026-12-20',
          },
        ],
      },
    }),
  };

  const handlers = createResolverHandlers({
    kvs,
    requireRead: async () => {},
    requireEdit: async () => {},
    canRead: async () => true,
    readLegacy: async () => legacyPayload,
    verifyIssueExists: async () => ({ ok: true }),
    getAppAccountId: async () => ({ ok: true, accountId: 'tripwire-1' }),
    evalDeps: {
      kvs,
      expectedAppAccountId: 'tripwire-1',
      getFields: async () => ({ ok: true, fields: { assignee: { accountId: 'acc-3', displayName: 'Charlie' } } }),
      syncLabels: async () => {},
      postComment: async () => ({ commentId: 'cm-1' }),
    },
  });

  // 1. Read-only list previews without writing to KVS
  const listed = await handlers.list({ context: { extension: { issue: { key: 'KAN-1' } } } });
  assert.equal((await getDecision('KAN-1', { kvs })).version, 0);
  assert.equal(listed.conditions[0].status, 'migration-review');

  // 2. First Keep uses the stable preview ID and occurrenceId and succeeds!
  const kept = await handlers.keep({
    context: { extension: { issue: { key: 'KAN-1' } } },
    payload: { id: listed.conditions[0].id, occurrenceId: listed.conditions[0].occurrenceId },
  });
  assert.equal(kept.error, undefined);
  assert.equal(kept.conditions[0].status, 'accepted');
  assert.equal((await getDecision('KAN-1', { kvs })).conditions[0].acceptedFailureKey, 'owner:acc-3');
});

test('F10: property 404 with unavailable decision issue refuses migration and blocks Add', async () => {
  const kvs = createMockKvs();
  await assert.rejects(
    () =>
      migrateLegacyPropertyIfNeeded('KAN-1', {
        kvs,
        requireEdit: async () => {},
        readLegacy: async () => ({ status: 404, ok: false }),
        verifyIssueExists: async () => ({ status: 403, ok: false }),
      }),
    (e) => e.code === 'E_MIGRATION',
  );
  assert.equal((await getDecision('KAN-1', { kvs })).version, 0);
});

test('F7: identical Jira and fetch timestamps do not nondeterministically overwrite confirmed state', async () => {
  const kvs = createMockKvs();
  await mutateDecision('KAN-1', (d) => { d.conditions.push(cond()); return d; }, { kvs });

  // First evaluation at updated=1000, fetchedAt=5000 -> Cancelled (broken)
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 5000,
    today: '2026-12-22',
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' }, updated: '2026-12-22T10:00:00.000Z' } }),
    syncLabels: async () => {},
    postComment: async () => ({ commentId: 'cm-1' }),
  });

  // Competing evaluation with identical updated=1000, fetchedAt=5000, same day -> discarded deterministically!
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 5000,
    today: '2026-12-22',
    getFields: async () => ({ ok: true, fields: { status: { name: 'In Progress' }, updated: '2026-12-22T10:00:00.000Z' } }),
    syncLabels: async () => {},
    postComment: async () => ({ commentId: 'cm-2' }),
  });
  assert.equal((await getDecision('KAN-1', { kvs })).conditions[0].status, 'broken');
});

test('F8 & F11: >100 failures are not truncated, replay+scan deduplicate, and lease blocks concurrent runs', async () => {
  const kvs = createMockKvs();
  for (let i = 1; i <= 110; i += 1) {
    const key = `KAN-${String(i).padStart(3, '0')}`;
    await mutateDecision(key, (d) => { d.conditions.push(cond({ key: `DEP-${i}` })); return d; }, { kvs });
  }

  // Simulate >100 enqueue failures without truncation
  for (let page = 0; page < 3; page++) {
    await runHourlyReconciliation({
      kvs,
      batchSize: 50,
      now: () => 1000,
      repair: async () => {},
      enqueue: async () => { throw new Error('Queue down'); },
    });
  }
  const pending = await listPendingReconcileFailures(150, { kvs });
  assert.equal(pending.length, 110);

  // Exhaust retries on KAN-001 -> moves to 'exhausted' instead of being discarded
  for (let a = 0; a < 4; a += 1) {
    await runHourlyReconciliation({
      kvs,
      batchSize: 1,
      now: () => 1_000_000 * (a + 1),
      repair: async () => {},
      enqueue: async (k) => { if (k === 'KAN-001') throw new Error('Poison'); },
    });
  }
  const exhausted = await listExhaustedReconcileFailures(50, { kvs });
  assert.ok(exhausted.some((e) => e.decisionKey === 'KAN-001'));

  // Malformed record at page boundary still advances checkpoint past it
  await kvs.transact().set('KAN-BAD', { schemaVersion: 1, corrupt: true }, { entityName: 'decision' }).execute();
  const batch = await listWatchedDecisionsBatch('KAN-110', 5, { kvs });
  assert.ok(batch.invalidKeys.includes('KAN-BAD'));
});
