import { kvs as defaultKvs, Filter, FilterConditions, WhereConditions } from '@forge/kvs';
import { validateCondition } from './rules.js';

export const SCHEMA_VERSION = 1;
export const MAX_CONDITIONS_PER_DECISION = 24;
export const MAX_NOTIFICATION_HISTORY = 20;
const RECONCILE_CHECKPOINT_KEY = 'tripwire:reconcile-checkpoint';
const RECONCILE_LEASE_KEY = 'tripwire:reconcile-lease';
const TICKET_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-\d+$/;
const NOTIFICATION_STATUSES = ['pending', 'sending', 'ambiguous', 'sent', 'delivery-review'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Returns true if an error from `@forge/kvs` indicates an optimistic-locking
 * conflict (HTTP 409/412 or failed conditional transaction).
 */
export function isConflictError(err) {
  const status = err?.responseDetails?.status ?? err?.status;
  if (status === 409 || status === 412) return true;
  const code = String(err?.code || '').toUpperCase();
  if (code.includes('CONDITION') || code.includes('CONFLICT')) return true;
  return /condition|conflict|precondition/i.test(String(err?.message || ''));
}

/**
 * Returns an empty v1 decision record for an uninitialized Jira issue.
 */
export function createEmptyDecision(decisionKey) {
  return {
    schemaVersion: SCHEMA_VERSION,
    version: 0,
    decisionKey,
    conditions: [],
    pendingNotifications: [],
    observations: {},
    labelsSynced: { watched: false, broken: false },
    updatedAt: null,
  };
}

/**
 * Validates a persisted decision record against the v1 schema.
 * Throws if the record is malformed so callers never silently overwrite data.
 */
export function validateDecisionRecord(record, expectedKey) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error(`Malformed decision record for ${expectedKey}.`);
  }
  if (record.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`Unsupported schemaVersion ${record.schemaVersion} for ${expectedKey}.`);
  }
  if (!Number.isInteger(record.version) || record.version < 1) {
    throw new Error(`Invalid record version for ${expectedKey}.`);
  }
  if (record.decisionKey !== expectedKey || !Array.isArray(record.conditions) ||
      record.conditions.length > MAX_CONDITIONS_PER_DECISION ||
      new Set(record.conditions.map(c => c?.id)).size !== record.conditions.length) {
    throw new Error(`Malformed conditions array for ${expectedKey}.`);
  }
  for (const c of record.conditions) {
    validateCondition(c);
  }
  if (record.pendingNotifications !== undefined) {
    if (!Array.isArray(record.pendingNotifications)) {
      throw new Error(`Malformed pendingNotifications array for ${expectedKey}.`);
    }
    for (const n of record.pendingNotifications) {
      if (!n || typeof n !== 'object' || typeof n.occurrenceId !== 'string' || !n.occurrenceId) {
        throw new Error(`Malformed notification record for ${expectedKey}.`);
      }
      if (!NOTIFICATION_STATUSES.includes(n.status) ||
          (n.batchRef != null && !/^tripwire-[a-zA-Z0-9-]{1,80}$/.test(n.batchRef)) ||
          (n.reconcileAttempts != null && (!Number.isSafeInteger(n.reconcileAttempts) || n.reconcileAttempts < 0))) {
        throw new Error(`Invalid notification status ${n.status} for ${expectedKey}.`);
      }
    }
  }
  if (record.observations !== undefined) {
    if (typeof record.observations !== 'object' || record.observations === null || Array.isArray(record.observations)) {
      throw new Error(`Malformed observations map for ${expectedKey}.`);
    }
    for (const [obsKey, obsVal] of Object.entries(record.observations)) {
      if (!TICKET_KEY_PATTERN.test(obsKey)) {
        throw new Error(`Invalid observation key ${obsKey} for ${expectedKey}.`);
      }
      const isLegacyNum = typeof obsVal === 'number' && Number.isFinite(obsVal);
      const isStructured =
        obsVal &&
        typeof obsVal === 'object' &&
        !Array.isArray(obsVal) &&
        Number.isFinite(obsVal.updatedAt) &&
        Number.isFinite(obsVal.fetchedAt);
      if (!isLegacyNum && !isStructured) {
        throw new Error(`Malformed observation entry for ${obsKey} on ${expectedKey}.`);
      }
    }
  }
}

/**
 * Reads the authoritative decision record from `@forge/kvs` Custom Entity Store.
 */
export async function getDecision(decisionKey, deps = {}) {
  const client = deps.kvs || defaultKvs;
  const raw = await client.entity('decision').get(decisionKey);
  if (!raw) return createEmptyDecision(decisionKey);
  validateDecisionRecord(raw, decisionKey);
  return {
    ...raw,
    pendingNotifications: raw.pendingNotifications || [],
    observations: raw.observations || {},
    labelsSynced: raw.labelsSynced || { watched: false, broken: false },
  };
}

/**
 * Atomically mutates a decision record AND its `watchlink` reverse-index entries
 * inside a single `@forge/kvs` transaction using optimistic locking on `version`.
 *
 * IMPORTANT: `mutator(draft)` MUST be pure with respect to external state — it may
 * be replayed across optimistic-lock retries. Callers must derive results only
 * from the returned committed record.
 */
export async function mutateDecision(decisionKey, mutator, deps = {}) {
  const client = deps.kvs || defaultKvs;
  const maxAttempts = deps.maxAttempts ?? 6;
  const baseDelayMs = deps.baseDelayMs ?? 15;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const current = await getDecision(decisionKey, { kvs: client });
    const draft = structuredClone(current);
    const outcome = await mutator(draft);

    if (outcome?.noOp) {
      return current;
    }

    const nextConditions = outcome?.conditions ?? draft.conditions;
    if (nextConditions.length > MAX_CONDITIONS_PER_DECISION) {
      throw new Error(`A decision can watch at most ${MAX_CONDITIONS_PER_DECISION} conditions.`);
    }
    for (const c of nextConditions) {
      validateCondition(c);
    }

    const nextRecord = {
      schemaVersion: SCHEMA_VERSION,
      version: current.version + 1,
      decisionKey,
      conditions: nextConditions,
      pendingNotifications: outcome?.pendingNotifications ?? draft.pendingNotifications ?? [],
      observations: outcome?.observations ?? draft.observations ?? {},
      labelsSynced: outcome?.labelsSynced ?? draft.labelsSynced ?? { watched: false, broken: false },
      ...(draft.nextDeliveryAt ? { nextDeliveryAt: draft.nextDeliveryAt } : {}),
      updatedAt: new Date().toISOString(),
    };

    const versionFilter =
      current.version === 0
        ? new Filter().and('version', FilterConditions.notExists())
        : new Filter().and('version', FilterConditions.equalTo(current.version));

    const prevKeys = new Set(current.conditions.map((c) => c.key));
    const nextKeys = new Set(nextConditions.map((c) => c.key));
    for (const key of Object.keys(nextRecord.observations)) {
      if (!nextKeys.has(key)) delete nextRecord.observations[key];
    }
    validateDecisionRecord(nextRecord, decisionKey);
    const watchOps = [];
    for (const linkedKey of nextKeys) {
      if (!prevKeys.has(linkedKey)) {
        watchOps.push({ type: 'set', key: `${linkedKey}#${decisionKey}`, linkedKey });
      }
    }
    for (const linkedKey of prevKeys) {
      if (!nextKeys.has(linkedKey)) {
        watchOps.push({ type: 'delete', key: `${linkedKey}#${decisionKey}` });
      }
    }

    if (1 + watchOps.length > 25) {
      throw new Error('Transaction exceeds Forge 25-operation limit.');
    }

    const tx = client.transact().set(decisionKey, nextRecord, {
      entityName: 'decision',
      conditions: versionFilter,
    });

    for (const op of watchOps) {
      if (op.type === 'set') {
        tx.set(
          op.key,
          { linkedKey: op.linkedKey, decisionKey, updatedAt: nextRecord.updatedAt },
          { entityName: 'watchlink' },
        );
      } else {
        tx.delete(op.key, { entityName: 'watchlink' });
      }
    }

    try {
      await tx.execute();
      return nextRecord;
    } catch (err) {
      if (isConflictError(err) && attempt < maxAttempts - 1) {
        const jitter = Math.random() * baseDelayMs;
        await sleep(baseDelayMs * (2 ** attempt) + jitter);
        continue;
      }
      throw err;
    }
  }

  throw new Error(`Could not save ${decisionKey} due to concurrent updates. Please try again.`);
}

/**
 * Safely repairs `watchlink` entries for a decision against its authoritative record.
 * Uses a conditional version check on the `decision` entity in the same transaction
 * so a concurrent condition removal cannot be undone by a stale repair.
 */
export async function repairWatchLinks(decisionKey, deps = {}) {
  const client = deps.kvs || defaultKvs;
  const maxAttempts = deps.maxAttempts ?? 4;
  const baseDelayMs = deps.baseDelayMs ?? 15;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const record = await getDecision(decisionKey, { kvs: client });
    if (record.version === 0) return record;

    const expectedKeys = new Set(record.conditions.map((c) => c.key));
    const ops = [];
    for (const linkedKey of expectedKeys) {
      ops.push({ type: 'set', key: `${linkedKey}#${decisionKey}`, linkedKey });
    }

    // Also remove any orphan watchlinks passed in or discovered.
    for (const orphanLinkedKey of deps.knownLinkedKeys || []) {
      if (!expectedKeys.has(orphanLinkedKey)) {
        ops.push({ type: 'delete', key: `${orphanLinkedKey}#${decisionKey}` });
      }
    }

    if (1 + ops.length > 25) {
      throw new Error('Watchlink repair exceeds Forge 25-operation transaction limit.');
    }

    if (ops.length === 0) return record;

    const nextRecord = {
      ...record,
      version: record.version + 1,
      updatedAt: new Date().toISOString(),
    };
    const versionFilter = new Filter().and('version', FilterConditions.equalTo(record.version));
    const tx = client.transact().set(decisionKey, nextRecord, {
      entityName: 'decision',
      conditions: versionFilter,
    });

    for (const op of ops) {
      if (op.type === 'set') {
        tx.set(
          op.key,
          { linkedKey: op.linkedKey, decisionKey, updatedAt: nextRecord.updatedAt },
          { entityName: 'watchlink' },
        );
      } else {
        tx.delete(op.key, { entityName: 'watchlink' });
      }
    }

    try {
      await tx.execute();
      return nextRecord;
    } catch (err) {
      if (isConflictError(err) && attempt < maxAttempts - 1) {
        const jitter = Math.random() * baseDelayMs;
        await sleep(baseDelayMs * (2 ** attempt) + jitter);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Looks up all decision issue keys watching `linkedKey` using the `by-linked` index.
 */
export async function getWatchingDecisions(linkedKey, deps = {}) {
  const client = deps.kvs || defaultKvs;
  const decisions = new Set();
  let cursor;

  do {
    let builder = client
      .entity('watchlink')
      .query()
      .index('by-linked', { partition: [linkedKey] })
      .limit(50);
    if (cursor) builder = builder.cursor(cursor);
    const page = await builder.getMany();
    for (const item of page?.results || []) {
      if (item?.value?.decisionKey) decisions.add(item.value.decisionKey);
    }
    cursor = page?.nextCursor || null;
  } while (cursor);

  return [...decisions];
}

/**
 * Returns a bounded batch of watched (or label-dirty) decision keys using a
 * stable application-level `lastDecisionKey` checkpoint rather than Forge cursors.
 */
export async function listWatchedDecisionsBatch(lastDecisionKey = null, limit = 25, deps = {}) {
  const client = deps.kvs || defaultKvs;
  const validStart =
    typeof lastDecisionKey === 'string' && lastDecisionKey.length > 0
      ? lastDecisionKey
      : null;

  let builder = client
    .entity('decision')
    .query()
    .index('by-schema', { partition: [SCHEMA_VERSION] })
    .limit(limit);

  if (validStart) {
    builder = builder.where(WhereConditions.greaterThan(validStart));
  }

  const page = await builder.getMany();
  const results = page?.results || [];

  const keys = [];
  const invalidKeys = [];
  for (const item of results) {
    const val = item?.value;
    const itemKey = val?.decisionKey || item?.key;
    if (!val || typeof itemKey !== 'string' || !TICKET_KEY_PATTERN.test(itemKey)) {
      if (itemKey) invalidKeys.push(String(itemKey));
      continue;
    }
    try {
      validateDecisionRecord(val, itemKey);
      const hasConditions = val.conditions.length > 0;
      const hasDirtyLabels = Boolean(val.labelsSynced?.watched || val.labelsSynced?.broken);
      if (hasConditions || hasDirtyLabels) {
        keys.push(itemKey);
      }
    } catch {
      invalidKeys.push(itemKey);
    }
  }

  const lastItem = page.nextCursor || results.length === limit ? results[results.length - 1] : null;
  const rawLastKey = lastItem ? (lastItem.value?.decisionKey || lastItem.key) : null;
  const nextCheckpointKey = typeof rawLastKey === 'string' && rawLastKey ? rawLastKey : null;

  return {
    keys,
    invalidKeys,
    nextCheckpointKey,
  };
}

/**
 * Lists pending durable reconciliation failures from the `reconcileFailure` Custom Entity.
 */
export async function listPendingReconcileFailures(limit = 50, deps = {}) {
  const client = deps.kvs || defaultKvs;
  const items = [];
  let cursor;
  do {
    let builder = client
      .entity('reconcile-failure')
      .query()
      .index('by-status', { partition: ['pending'] })
      .limit(Math.min(limit, 50));
    if (cursor) builder = builder.cursor(cursor);
    const page = await builder.getMany();
    for (const entry of page?.results || []) {
      if (entry?.value?.decisionKey) items.push(entry.value);
    }
    cursor = items.length < limit ? (page?.nextCursor || null) : null;
  } while (cursor);
  return items.slice(0, limit);
}

/**
 * Lists exhausted reconciliation failures preserved for review/recovery.
 */
export async function listExhaustedReconcileFailures(limit = 50, deps = {}) {
  const client = deps.kvs || defaultKvs;
  const page = await client
    .entity('reconcile-failure')
    .query()
    .index('by-status', { partition: ['exhausted'] })
    .limit(limit)
    .getMany();
  return (page?.results || []).map((e) => e.value).filter(Boolean);
}

/**
 * Persists or updates a single decision's durable reconciliation failure record.
 * Transitions to `exhausted` instead of silently discarding when maxAttempts is reached.
 */
export async function recordReconcileFailure(
  decisionKey,
  errorCode,
  { nowMs = Date.now(), maxAttempts = 5, kvs: customKvs, lease } = {},
) {
  const client = customKvs || defaultKvs;
  const existing = await client.entity('reconcile-failure').get(decisionKey);
  const attempts = (existing?.attempts || 0) + 1;
  const exhausted = attempts >= maxAttempts;
  const record = {
    decisionKey,
    status: exhausted ? 'exhausted' : 'pending',
    attempts,
    nextRetryAt: exhausted
      ? existing?.nextRetryAt || new Date(nowMs).toISOString()
      : new Date(nowMs + 60_000 * attempts).toISOString(),
    errorCode: String(errorCode || 'E_ENQUEUE').slice(0, 40),
  };
  const tx = client.transact().set(decisionKey, record, { entityName: 'reconcile-failure' });
  if (lease) await writeLease(client, await ownedLease(lease), {}, tx);
  else await tx.execute();
  return record;
}

export async function clearReconcileFailure(decisionKey, deps = {}) {
  const client = deps.kvs || defaultKvs;
  const tx = client.transact().delete(decisionKey, { entityName: 'reconcile-failure' });
  if (deps.ownerId) await writeLease(client, await ownedLease(deps), {}, tx);
  else await tx.execute();
}

/**
 * Acquires a short-lived lease to prevent concurrent `hourly` reconciliation runs.
 */
const LEASE = 'reconcile-lease';

// Store the checkpoint on the lease itself. Every change compares the same
// version, so an expired invocation cannot release or rewind its successor.
async function writeLease(client, current, fields, tx = client.transact()) {
  const version = current?.version ?? 0;
  const condition = current ? FilterConditions.equalTo(version) : FilterConditions.notExists();
  await tx.set(RECONCILE_LEASE_KEY, {
    ...current, ...fields, version: version + 1,
  }, { entityName: LEASE, conditions: new Filter().and('version', condition) }).execute();
}

export async function acquireReconcileLease(ownerId, ttlMs = 50_000, deps = {}) {
  const client = deps.kvs || defaultKvs;
  const current = await client.entity(LEASE).get(RECONCILE_LEASE_KEY);
  const now = (deps.now || Date.now)();
  if (current && Date.parse(current.expiresAt) > now) return false;
  try {
    await writeLease(client, current, { ownerId, expiresAt: new Date(now + ttlMs).toISOString() });
    return true;
  } catch (error) {
    if (isConflictError(error)) return false;
    throw error;
  }
}

async function ownedLease({ kvs = defaultKvs, ownerId, now = Date.now }) {
  const lease = await kvs.entity(LEASE).get(RECONCILE_LEASE_KEY);
  if (lease?.ownerId !== ownerId || !(Date.parse(lease?.expiresAt) > now())) {
    throw new Error('Reconciliation lease expired.');
  }
  return lease;
}

export async function releaseReconcileLease(ownerId, deps = {}) {
  const client = deps.kvs || defaultKvs;
  const lease = await client.entity(LEASE).get(RECONCILE_LEASE_KEY);
  if (lease?.ownerId !== ownerId) return;
  try {
    await writeLease(client, lease, { expiresAt: new Date(0).toISOString() });
  } catch (error) {
    if (!isConflictError(error)) throw error;
  }
}

export async function getReconcileCheckpoint(deps = {}) {
  const client = deps.kvs || defaultKvs;
  const lease = await client.entity(LEASE).get(RECONCILE_LEASE_KEY);
  // Read the old plain KVS checkpoint only until our first fenced write.
  const key = lease?.checkpoint ?? (await client.get(RECONCILE_CHECKPOINT_KEY))?.lastDecisionKey;
  return typeof key === 'string' && /^[A-Za-z0-9_:-]+$/.test(key) ? key : null;
}

export async function setReconcileCheckpoint(key, deps = {}) {
  const lease = await ownedLease(deps);
  await writeLease(deps.kvs || defaultKvs, lease, { checkpoint: key || '.' });
}
