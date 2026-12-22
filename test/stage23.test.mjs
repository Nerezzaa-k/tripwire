import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import yaml from 'yaml';
import { createMockKvs } from './mock-kvs.mjs';
import { check, isCancelled, normalizeDate } from '../src/rules.js';
import {
  createEmptyDecision,
  getDecision,
  getWatchingDecisions,
  mutateDecision,
  repairWatchLinks,
} from '../src/store.js';
import { evaluateDecision, viewForUser } from '../src/evaluate.js';
import {
  AppError,
  keepCondition,
  listRecentComments,
  migrateLegacyPropertyIfNeeded,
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

test('N1: manifest.yml and manifest.template.yml declare all persisted entity attributes', () => {
  const manifest = yaml.parse(fs.readFileSync('manifest.yml', 'utf8'));
  const template = yaml.parse(fs.readFileSync('manifest.template.yml', 'utf8'));

  for (const doc of [manifest, template]) {
    const entities = doc.app.storage.entities;
    const decisionEntity = entities.find((e) => e.name === 'decision');
    const watchlinkEntity = entities.find((e) => e.name === 'watchlink');

    assert.ok(decisionEntity, 'decision entity must be declared');
    assert.ok(watchlinkEntity, 'watchlink entity must be declared');

    const emptyDecision = createEmptyDecision('KAN-1');
    for (const field of Object.keys(emptyDecision)) {
      assert.ok(
        decisionEntity.attributes[field],
        `decision.${field} must be declared in manifest storage schema`,
      );
    }

    for (const field of ['linkedKey', 'decisionKey', 'updatedAt']) {
      assert.ok(
        watchlinkEntity.attributes[field],
        `watchlink.${field} must be declared in manifest storage schema`,
      );
    }
  }
});

test('N2: pending, ambiguous, and sending notifications survive temporary unavailability', async () => {
  for (const initialStatus of ['pending', 'ambiguous', 'sending']) {
    const kvs = createMockKvs();
    const isSending = initialStatus === 'sending';
    await mutateDecision(
      'KAN-1',
      (d) => {
        d.conditions.push(
          cond({
            id: 'c1',
            status: 'broken',
            failureKey: 'cancelled',
            occurrenceId: 'occ-n2',
            detectedAt: '2026-12-22',
          }),
        );
        d.pendingNotifications.push({
          occurrenceId: 'occ-n2',
          conditionId: 'c1',
          linkedKey: 'KAN-2',
          type: 'not-cancelled',
          failureKey: 'cancelled',
          detectedAt: '2026-12-22',
          status: initialStatus,
          claimId: initialStatus === 'pending' ? null : 'claim-old',
          claimAt: initialStatus === 'pending' ? null : new Date(1000).toISOString(),
          batchRef: initialStatus === 'pending' ? null : 'tripwire-oldref',
          commentId: null,
        });
        return d;
      },
      { kvs },
    );

    // 1. Linked issue becomes temporarily unavailable (403).
    let mode = 'forbidden';
    const posted = [];
    await evaluateDecision('KAN-1', {
      kvs,
      now: () => (isSending ? 500000 : 2000),
      staleClaimMs: 60000,
      getFields: async () =>
        mode === 'forbidden'
          ? { ok: false, reason: 'forbidden' }
          : { ok: true, fields: { status: { name: 'Cancelled' } }, observedAt: 600000 },
      syncLabels: async () => {},
      postComment: async (_k, text) => {
        posted.push(text);
        return { commentId: 'cm-n2' };
      },
      listRecentComments: async () => ({ ok: true, complete: true, comments: [] }),
    });

    const duringOutage = await getDecision('KAN-1', { kvs });
    assert.equal(duringOutage.conditions[0].status, 'unavailable');
    assert.equal(duringOutage.conditions[0].occurrenceId, 'occ-n2');
    assert.equal(
      duringOutage.pendingNotifications.length,
      1,
      `notification in ${initialStatus} must survive outage`,
    );

    // 2. Linked issue returns with the same broken state -> delivers/reconciles once!
    mode = 'cancelled';
    await evaluateDecision('KAN-1', {
      kvs,
      now: () => 600000,
      staleClaimMs: 60000,
      expectedAppAccountId: 'app-tripwire',
      minNegativeSearchesBeforeResend: 1,
      getFields: async () => ({
        ok: true,
        fields: { status: { name: 'Cancelled' } },
        observedAt: 600000,
      }),
      syncLabels: async () => {},
      postComment: async (_k, text) => {
        posted.push(text);
        return { commentId: 'cm-n2' };
      },
      listRecentComments: async () => ({ ok: true, complete: true, comments: [] }),
    });

    const recovered = await getDecision('KAN-1', { kvs });
    assert.equal(recovered.conditions[0].status, 'broken');
    assert.equal(recovered.conditions[0].occurrenceId, 'occ-n2');
    assert.equal(recovered.pendingNotifications[0].status, 'sent');
    assert.equal(posted.length, 1);
  }
});

test('N4: listRecentComments finds marker on page 2 (>10 comments) and respects author', async () => {
  const page1 = Array.from({ length: 12 }, (_, i) => ({
    id: `c-${i}`,
    created: '2026-12-22T12:00:00Z',
    author: { accountType: 'atlassian' },
    body: { content: [{ content: [{ text: `Human comment ${i}` }] }] },
  }));
  const page2 = [
    {
      id: 'c-spoof',
      created: '2026-12-22T11:59:00Z',
      author: { accountId: 'human-1', accountType: 'atlassian' },
      body: { content: [{ content: [{ text: 'Spoof [tripwire-abc123]' }] }] },
    },
    {
      id: 'c-real',
      created: '2026-12-22T11:58:00Z',
      author: { accountId: 'app-tripwire', accountType: 'app' },
      body: { content: [{ content: [{ text: 'Real alert [tripwire-abc123]' }] }] },
    },
  ];

  const res = await listRecentComments(
    'KAN-1',
    { pageSize: 12, maxPages: 4 },
    async (path) => {
      const p = path?.value ?? String(path);
      const isPage2 = p.includes('startAt=12');
      return {
        ok: true,
        json: async () => ({
          startAt: isPage2 ? 12 : 0,
          total: 14,
          comments: isPage2 ? page2 : page1,
        }),
      };
    },
  );

  assert.equal(res.ok, true);
  assert.equal(res.complete, true);
  assert.equal(res.comments.length, 14);
  const appMatch = res.comments.find(
    (c) => c.text.includes('[tripwire-abc123]') && c.authorAccountType === 'app',
  );
  assert.equal(appMatch.id, 'c-real');
});

test('N4: incomplete search and delayed visibility keep ambiguous status without resending', async () => {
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
        claimId: 'cl-1',
        claimAt: new Date(10000).toISOString(),
        batchRef: 'tripwire-111',
      });
      return d;
    },
    { kvs },
  );

  const posted = [];
  // 1. Incomplete search (`complete: false`) -> must NOT reset to pending or post!
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 100000,
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' } } }),
    syncLabels: async () => {},
    postComment: async (_k, t) => { posted.push(t); return { commentId: 'cm' }; },
    listRecentComments: async () => ({ ok: true, complete: false, comments: [] }),
  });
  assert.equal(posted.length, 0);
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'ambiguous');

  // 2. Delayed visibility (`minReconcileDelayMs` not yet elapsed) -> must NOT reset to pending!
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 15000,
    minReconcileDelayMs: 30000,
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' } } }),
    syncLabels: async () => {},
    postComment: async (_k, t) => { posted.push(t); return { commentId: 'cm' }; },
    listRecentComments: async () => ({ ok: true, complete: true, comments: [] }),
  });
  assert.equal(posted.length, 0);
  assert.equal((await getDecision('KAN-1', { kvs })).pendingNotifications[0].status, 'ambiguous');
});

test('N3: watchlink repair with concurrent condition removal keeps deleted links deleted', async () => {
  const kvs = createMockKvs();
  await mutateDecision('KAN-1', (d) => { d.conditions.push(cond({ id: 'c1', key: 'KAN-2' })); return d; }, { kvs });
  assert.deepEqual(await getWatchingDecisions('KAN-2', { kvs }), ['KAN-1']);

  // Interleave: intercept first transact() inside repairWatchLinks to remove KAN-2 concurrently!
  let removedDuringRepair = false;
  const interleavedKvs = {
    ...kvs,
    entity: (n) => kvs.entity(n),
    transact: () => {
      const tx = kvs.transact();
      const origExec = tx.execute.bind(tx);
      tx.execute = async () => {
        if (!removedDuringRepair) {
          removedDuringRepair = true;
          await mutateDecision('KAN-1', (d) => { d.conditions = []; return d; }, { kvs });
        }
        return origExec();
      };
      return tx;
    },
  };

  await repairWatchLinks('KAN-1', { kvs: interleavedKvs, knownLinkedKeys: ['KAN-2'] });
  assert.deepEqual(await getWatchingDecisions('KAN-2', { kvs }), []);
});

test('N5/N6: legacy migration handles 503, 403, >24 items, duplicates, sensitive IDs, and states', async () => {
  const kvs = createMockKvs();

  // 503 -> throws E_MIGRATION (blocks overwrite)
  await assert.rejects(
    () => migrateLegacyPropertyIfNeeded('KAN-1', { kvs, requireEdit: async () => {}, readLegacy: async () => ({ status: 503, ok: false }) }),
    (e) => e instanceof AppError && e.code === 'E_MIGRATION',
  );

  // 403 -> throws E_MIGRATION
  await assert.rejects(
    () => migrateLegacyPropertyIfNeeded('KAN-1', { kvs, requireEdit: async () => {}, readLegacy: async () => ({ status: 403, ok: false }) }),
    (e) => e instanceof AppError && e.code === 'E_MIGRATION',
  );

  // 25 items -> throws E_MIGRATION
  const tooMany = Array.from({ length: 25 }, (_, i) => ({ id: `id-${i}`, type: 'not-cancelled', key: `KAN-${i + 2}` }));
  await assert.rejects(
    () =>
      migrateLegacyPropertyIfNeeded('KAN-1', {
        kvs,
        requireEdit: async () => {},
        canRead: async () => true,
        readLegacy: async () => ({ status: 200, ok: true, json: async () => ({ value: { conditions: tooMany } }) }),
      }),
    /24-condition limit/,
  );

  // Duplicate legacy IDs -> throws E_MIGRATION
  await assert.rejects(
    () =>
      migrateLegacyPropertyIfNeeded('KAN-1', {
        kvs,
        requireEdit: async () => {},
        canRead: async () => true,
        readLegacy: async () => ({
          status: 200,
          ok: true,
          json: async () => ({
            value: {
              conditions: [
                { id: 'dup', type: 'not-cancelled', key: 'KAN-2' },
                { id: 'dup', type: 'not-cancelled', key: 'KAN-3' },
              ],
            },
          }),
        }),
      }),
    /duplicate condition IDs/,
  );

  // Sensitive legacy IDs are replaced with fresh opaque UUIDs and broken/accepted states preserved
  const migrated = await migrateLegacyPropertyIfNeeded('KAN-1', {
    kvs,
    requireEdit: async () => {},
    canRead: async () => true,
    readLegacy: async () => ({
      status: 200,
      ok: true,
      json: async () => ({
        value: {
          conditions: [
            { id: 'SECRET_SSN_12345', type: 'not-cancelled', key: 'KAN-2', broken: 'KAN-2 was cancelled', detectedAt: '2026-12-20' },
            { id: 'SECRET_SALARY_999', type: 'not-cancelled', key: 'KAN-3', accepted: 'KAN-3 was cancelled', detectedAt: '2026-12-19' },
          ],
        },
      }),
    }),
  });

  assert.equal(migrated.conditions.length, 2);
  assert.equal(migrated.conditions[0].status, 'broken');
  assert.equal(migrated.conditions[1].status, 'accepted');
  const serialized = JSON.stringify(await viewForUser({}, migrated.conditions, async () => true));
  assert.doesNotMatch(serialized, /SECRET_SSN_12345|SECRET_SALARY_999/);
});

test('N7: observation ordering allows equal timestamps, rejects older, and ignores failed reads', async () => {
  const kvs = createMockKvs();
  await mutateDecision('KAN-1', (d) => { d.conditions.push(cond()); return d; }, { kvs });

  // 1. Newer failed read at t=9000 must NOT advance observations[KAN-2]
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 9000,
    getFields: async () => ({ ok: false, reason: 'error' }),
    syncLabels: async () => {},
  });
  assert.equal((await getDecision('KAN-1', { kvs })).observations['KAN-2'], undefined);

  // 2. Older successful response at t=5000 still evaluates!
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 5000,
    getFields: async () => ({ ok: true, fields: { status: { name: 'Cancelled' }, updated: '2026-12-22T10:00:00.000Z' } }),
    syncLabels: async () => {},
    postComment: async () => ({ commentId: 'cm-1' }),
  });
  assert.equal((await getDecision('KAN-1', { kvs })).conditions[0].status, 'broken');

  // 3. Same Jira updated timestamp at a later fetch (t=6000) is ALLOWED and updates to healthy!
  await evaluateDecision('KAN-1', {
    kvs,
    now: () => 6000,
    getFields: async () => ({ ok: true, fields: { status: { name: 'In Progress' }, updated: '2026-12-22T10:00:00.000Z' } }),
    syncLabels: async () => {},
    postComment: async () => ({ commentId: 'cm-2' }),
  });
  assert.equal((await getDecision('KAN-1', { kvs })).conditions[0].status, 'healthy');
});

test('P1: stale Keep occurrenceId is rejected and condition edge cases behave safely', async () => {
  const kvs = createMockKvs();
  await mutateDecision(
    'KAN-1',
    (d) => {
      d.conditions.push(cond({ id: 'c1', status: 'broken', failureKey: 'cancelled', occurrenceId: 'occ-current' }));
      return d;
    },
    { kvs },
  );

  await assert.rejects(
    () => keepCondition('KAN-1', { id: 'c1', occurrenceId: 'occ-stale' }, { kvs, canRead: async () => true }),
    (e) => e instanceof AppError && e.code === 'E_CONFLICT',
  );

  assert.equal(isCancelled({ status: { name: 'Not Rejected' } }), false);
  assert.equal(normalizeDate('2026-12-22T25:99:00Z'), null);
  assert.equal(check({ type: 'same-owner', key: 'KAN-5', ownerId: 'acc-1', ownerName: 'Ada' }, { assignee: undefined }, '2026-12-22'), null);
});
