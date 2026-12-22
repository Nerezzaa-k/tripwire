import crypto from 'node:crypto';
import ResolverPkg from '@forge/resolver';
import api, { route } from '@forge/api';
import { InvocationError, InvocationErrorCode, Queue } from '@forge/events';
import { kvs } from '@forge/kvs';
import { check, describe, isValidDate, TYPES, validateCondition } from './rules.js';
import {
  acquireReconcileLease,
  clearReconcileFailure,
  getDecision,
  getReconcileCheckpoint,
  getWatchingDecisions,
  listPendingReconcileFailures,
  listWatchedDecisionsBatch,
  MAX_CONDITIONS_PER_DECISION,
  mutateDecision,
  recordReconcileFailure,
  releaseReconcileLease,
  repairWatchLinks,
  setReconcileCheckpoint,
} from './store.js';
import {
  BROKEN,
  DEFAULT_MIN_RECONCILE_DELAY_MS,
  evaluateDecision,
  reviewOccurrence,
  viewForUser as formatForUser,
  WATCHED,
} from './evaluate.js';

const Resolver = ResolverPkg.default || ResolverPkg;
const PROP = 'tripwire';
const TICKET_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-\d+$/;
const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const QUEUE_NAME = 'tripwire-eval';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class AppError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AppError';
    this.code = code;
  }
}

export class RateLimitDeferredError extends Error {
  constructor(retryAfterSec) {
    super(`Jira rate limit exceeded (retry after ${retryAfterSec}s).`);
    this.name = 'RateLimitDeferredError';
    this.retryAfter = retryAfterSec;
  }
}

export async function requestJiraWithRetry(
  who,
  path,
  options = {},
  { allowRetry = true, retries = 2, maxInlineWaitSec = 5 } = {},
) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await who.requestJira(path, options);
      if (allowRetry && (res.status === 429 || res.status === 503)) {
        const retryHeader = Number(res.headers?.get?.('retry-after'));
        if (Number.isFinite(retryHeader) && retryHeader > maxInlineWaitSec) {
          throw new RateLimitDeferredError(retryHeader);
        }
        if (attempt < retries) {
          const waitMs =
            Number.isFinite(retryHeader) && retryHeader > 0
              ? retryHeader * 1000
              : (2 ** attempt) * 1000 + Math.floor(Math.random() * 400);
          await sleep(waitMs);
          continue;
        }
      }
      return res;
    } catch (err) {
      if (err instanceof RateLimitDeferredError) throw err;
      if (allowRetry && attempt < retries) {
        await sleep((2 ** attempt) * 500 + Math.floor(Math.random() * 250));
        continue;
      }
      throw err;
    }
  }
}

/**
 * Establishes Tripwire's own Jira app accountId via `GET /rest/api/3/myself`.
 * Never returns a trusted outcome on 403/429/500 or missing accountId.
 */
export async function getAppAccountId(who = api.asApp()) {
  try {
    const res = await requestJiraWithRetry(who, route`/rest/api/3/myself`, {}, { allowRetry: true });
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        retryable: false,
        status: res.status,
        error: new Error(`App identity lookup forbidden (${res.status}).`),
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        retryable: res.status === 429 || res.status >= 500,
        status: res.status,
        error: new Error(`App identity lookup failed (${res.status}).`),
      };
    }
    const data = await res.json().catch(() => null);
    if (data?.accountType !== 'app' || typeof data.accountId !== 'string' || !data.accountId.trim()) {
      return {
        ok: false,
        retryable: true,
        status: 200,
        error: new Error('Missing or invalid app identity.'),
      };
    }
    return { ok: true, accountId: data.accountId };
  } catch (err) {
    if (err instanceof RateLimitDeferredError) throw err;
    return { ok: false, retryable: true, status: 0, error: err };
  }
}

export async function getFields(who, key) {
  try {
    const res = await requestJiraWithRetry(
      who,
      route`/rest/api/3/issue/${key}?fields=summary,status,resolution,resolutiondate,duedate,assignee,updated`,
      {},
      { allowRetry: true },
    );
    if (res.status === 404) return { ok: true, fields: null };
    if (res.status === 401 || res.status === 403) return { ok: false, reason: 'forbidden' };
    if (res.status === 429 || res.status >= 500) {
      return {
        ok: false,
        reason: 'retryable',
        error: new Error(`Jira read failed (${res.status}) for ${key}.`),
      };
    }
    if (!res.ok) return { ok: false, reason: 'error' };
    const data = await res.json();
    return { ok: true, fields: data?.fields || null };
  } catch (err) {
    if (err instanceof RateLimitDeferredError) throw err;
    return { ok: false, reason: 'retryable', error: err };
  }
}

async function canReadIssue(who, key) {
  try {
    const res = await requestJiraWithRetry(
      who,
      route`/rest/api/3/issue/${key}?fields=key`,
      {},
      { allowRetry: true },
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function getActualLabels(decisionKey, who = api.asApp()) {
  try {
    const res = await requestJiraWithRetry(
      who,
      route`/rest/api/3/issue/${decisionKey}?fields=labels`,
      {},
      { allowRetry: true },
    );
    if (!res.ok) {
      return {
        labels: null,
        error: new Error(`Could not read labels on ${decisionKey} (${res.status}).`),
      };
    }
    const labels = (await res.json())?.fields?.labels || [];
    return {
      labels: {
        watched: labels.includes(WATCHED),
        broken: labels.includes(BROKEN),
      },
      error: null,
    };
  } catch (err) {
    return { labels: null, error: err };
  }
}

async function syncLabels(decisionKey, { watched, broken }) {
  const res = await requestJiraWithRetry(
    api.asApp(),
    route`/rest/api/3/issue/${decisionKey}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        update: {
          labels: [
            { [watched ? 'add' : 'remove']: WATCHED },
            { [broken ? 'add' : 'remove']: BROKEN },
          ],
        },
      }),
    },
    { allowRetry: true },
  );
  if (!res.ok) {
    throw new Error(`Could not update labels (${res.status}).`);
  }
}

export async function postComment(decisionKey, text, who = api.asApp()) {
  let res;
  try {
    res = await who.requestJira(route`/rest/api/3/issue/${decisionKey}/comment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        },
      }),
    });
  } catch (err) {
    const ambiguousErr = new Error(err?.message || 'Comment request failed ambiguously.');
    ambiguousErr.ambiguous = true;
    throw ambiguousErr;
  }

  if (res.status === 429) {
    const retryHeader = Number(res.headers?.get?.('retry-after'));
    const retryAfterSec = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : 60;
    throw new RateLimitDeferredError(retryAfterSec);
  }

  if (res.status >= 500 || res.status === 408) {
    const ambiguousErr = new Error(`Comment delivery status ambiguous (${res.status}).`);
    ambiguousErr.ambiguous = true;
    throw ambiguousErr;
  }

  if (!res.ok) {
    throw new Error(`Could not post comment (${res.status}).`);
  }

  const data = await res.json().catch(() => ({}));
  return { commentId: data?.id || null };
}

/**
 * Conservatively paginates Jira comments and rejects contradictory totals,
 * missing/empty comment IDs, duplicate IDs, non-monotonic ordering, or
 * incomplete pages.
 */
export async function listRecentComments(
  decisionKey,
  { maxPages = 4, pageSize = 50 } = {},
  fetchFn = (path) => requestJiraWithRetry(api.asApp(), path, {}, { allowRetry: true }),
) {
  const collected = [];
  const seenIds = new Set();
  let expectedStartAt = 0;
  let expectedTotal = null;
  let complete = false;
  let prevCreatedMs = Infinity;

  try {
    for (let page = 0; page < maxPages; page += 1) {
      const res = await fetchFn(
        route`/rest/api/3/issue/${decisionKey}/comment?orderBy=-created&startAt=${expectedStartAt}&maxResults=${pageSize}`,
      );
      if (!res.ok) {
        return {
          ok: false,
          complete: false,
          retryable: res.status === 429 || res.status >= 500,
          error: new Error(`Comment search failed (${res.status}).`),
          comments: [],
        };
      }

      const data = await res.json().catch(() => null);
      if (
        !data ||
        !Array.isArray(data.comments) ||
        !Number.isSafeInteger(data.total) ||
        data.total < 0 ||
        !Number.isInteger(data.startAt) ||
        data.startAt !== expectedStartAt ||
        data.comments.length > pageSize ||
        (data.maxResults !== undefined && (!Number.isSafeInteger(data.maxResults) ||
          data.maxResults < 1 || data.comments.length > data.maxResults)) ||
        (data.isLast !== undefined && data.isLast !== (data.startAt + data.comments.length === data.total))
      ) {
        return { ok: true, complete: false, comments: collected };
      }

      if (expectedTotal === null) {
        expectedTotal = data.total;
      } else if (data.total !== expectedTotal) {
        // Total shifted or shrank between pages -> moving pagination results.
        return { ok: true, complete: false, comments: collected };
      }

      const fetchedSoFar = expectedStartAt + data.comments.length;
      if (fetchedSoFar > expectedTotal) {
        // More objects returned than declared total -> contradictory metadata.
        return { ok: true, complete: false, comments: collected };
      }

      if (data.comments.length === 0) {
        complete = expectedStartAt === expectedTotal;
        break;
      }

      for (const comment of data.comments) {
        if (!comment || typeof comment !== 'object') {
          return { ok: true, complete: false, comments: collected };
        }
        if (typeof comment.id !== 'string' || !comment.id.trim()) {
          return { ok: true, complete: false, comments: collected };
        }
        const commentId = comment.id.trim();
        if (seenIds.has(commentId)) {
          return { ok: true, complete: false, comments: collected };
        }
        seenIds.add(commentId);

        if (!Array.isArray(comment.body?.content)) return { ok: true, complete: false, comments: collected };
        const text = comment.body.content.map(block =>
          (block.content || []).map(node => node.text || '').join('')).join(' ');
        const created = comment?.created || null;
        const createdMs = created ? Date.parse(created) : NaN;
        if (!Number.isFinite(createdMs) || createdMs > prevCreatedMs) {
          return { ok: true, complete: false, comments: collected };
        } else {
          prevCreatedMs = createdMs;
        }

        collected.push({
          id: commentId,
          text,
          created,
          authorAccountId: comment?.author?.accountId || null,
          authorAccountType: comment?.author?.accountType || null,
        });

      }

      // A date cutoff cannot establish the ordering of an unread page.
      if (fetchedSoFar === expectedTotal) {
        complete = true;
        break;
      }

      expectedStartAt = fetchedSoFar;
    }

    return { ok: true, complete, comments: collected };
  } catch (err) {
    if (err instanceof RateLimitDeferredError) throw err;
    return { ok: false, complete: false, retryable: true, error: err, comments: [] };
  }
}

function mapLegacyFailureKey(item) {
  const text = String(item.broken || item.accepted || '');
  if (['not-cancelled', 'done-by'].includes(item.type) && /was cancelled$/i.test(text)) return 'cancelled';
  if (item.type === 'done-by') {
    const overdueMatch = /was not done by (\d{4}-\d{2}-\d{2})/i.exec(text);
    if (overdueMatch) return `overdue:${overdueMatch[1]}`;
    const lateMatch = /completed on (\d{4}-\d{2}-\d{2})/i.exec(text);
    if (lateMatch) return `late-completion:${lateMatch[1]}`;
  }
  if (item.type === 'due-not-after') {
    const dueMatch = /now due (\d{4}-\d{2}-\d{2})/i.exec(text);
    if (dueMatch) return `due-after:${dueMatch[1]}`;
  }
  if (item.type === 'same-owner' && /to (?:unassigned|nobody)/i.test(text)) {
    return 'owner:unassigned';
  }
  return 'migration-review';
}

function parseLegacyConditions(rawJson) {
  if (!rawJson || typeof rawJson !== 'object' || !rawJson.value || typeof rawJson.value !== 'object') {
    throw new AppError('E_MIGRATION', 'Legacy Tripwire data is malformed and could not be imported.');
  }
  if (!Array.isArray(rawJson.value.conditions)) {
    throw new AppError('E_MIGRATION', 'Legacy Tripwire data is malformed and could not be imported.');
  }
  return rawJson.value.conditions;
}

function stableLegacyHash(seed) {
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
}

/**
 * Parses and validates legacy Stage 2 property conditions without writing to KVS.
 * Verifies decision issue existence before treating a property 404 as absence.
 */
async function readAndValidateLegacyConditions(decisionKey, deps = {}) {
  const readLegacy =
    deps.readLegacy ||
    (() => api.asApp().requestJira(route`/rest/api/3/issue/${decisionKey}/properties/${PROP}`));
  const verifyIssueExists =
    deps.verifyIssueExists ||
    (() => api.asApp().requestJira(route`/rest/api/3/issue/${decisionKey}?fields=key`));
  const checkUserRead = deps.canRead || ((k) => canReadIssue(api.asUser(), k));

  let res;
  try {
    res = await readLegacy(decisionKey);
  } catch {
    throw new AppError('E_MIGRATION', 'Could not verify legacy Tripwire data. Please try again.');
  }

  if (res.status === 404) {
    // Confirm the decision issue itself is visible to the app before treating 404 as safe absence.
    let issueRes;
    try {
      issueRes = await verifyIssueExists(decisionKey);
    } catch {
      throw new AppError('E_MIGRATION', 'Could not verify decision issue before checking legacy data.');
    }
    if (!issueRes?.ok) {
      throw new AppError('E_MIGRATION', 'Could not verify decision issue before checking legacy data.');
    }
    return [];
  }

  if (!res.ok) {
    throw new AppError('E_MIGRATION', 'Could not read legacy Tripwire data. Please try again.');
  }

  const rawJson = await res.json().catch(() => null);
  const raw = parseLegacyConditions(rawJson);
  if (raw.length === 0) return [];

  if (raw.length > MAX_CONDITIONS_PER_DECISION) {
    throw new AppError(
      'E_MIGRATION',
      `Legacy data contains ${raw.length} conditions, exceeding the ${MAX_CONDITIONS_PER_DECISION}-condition limit.`,
    );
  }

  const seenLegacyIds = new Set();
  const signatures = new Set();
  const migrated = [];

  for (let idx = 0; idx < raw.length; idx += 1) {
    const item = raw[idx];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AppError('E_MIGRATION', 'Legacy Tripwire data is malformed and could not be imported.');
    }
    if (['id', 'key', 'ownerId', 'ownerName', 'broken', 'accepted', 'detectedAt', 'date']
        .some(field => item[field] != null && typeof item[field] !== 'string') ||
        (item.detectedAt && !isValidDate(item.detectedAt))) {
      throw new AppError('E_MIGRATION', 'Invalid legacy condition fields.');
    }
    const legacyId = (item.id || '').trim();
    if (legacyId) {
      if (seenLegacyIds.has(legacyId)) {
        throw new AppError('E_MIGRATION', 'Legacy Tripwire data contains duplicate condition IDs.');
      }
      seenLegacyIds.add(legacyId);
    }

    const linkedKey = String(item.key || '').trim().toUpperCase();
    const dated = ['done-by', 'due-not-after'].includes(item.type);
    const signature = JSON.stringify([item.type, linkedKey, dated ? item.date : null]);
    if (!TYPES.includes(item.type) || !TICKET_KEY_PATTERN.test(linkedKey) || linkedKey === decisionKey ||
        (dated && !isValidDate(item.date)) || (item.type === 'same-owner' && !item.ownerId?.trim()) ||
        signatures.has(signature)) {
      throw new AppError('E_MIGRATION', 'Invalid or duplicate legacy condition.');
    }
    signatures.add(signature);
    if (!(await checkUserRead(linkedKey))) {
      throw new AppError(
        'E_MIGRATION',
        'Legacy Tripwire data references a restricted ticket you cannot access.',
      );
    }

    const isBroken = Boolean(item.broken);
    const isAccepted = !isBroken && Boolean(item.accepted);
    const mappedFailureKey = isBroken || isAccepted ? mapLegacyFailureKey(item) : null;
    const isUncertain = (isBroken || isAccepted) && mappedFailureKey === 'migration-review';

    const stableHash = stableLegacyHash(
      JSON.stringify([decisionKey, idx, legacyId, signature, item.ownerId, item.broken, item.accepted, item.detectedAt]),
    );
    const stableId = `legacy-${stableHash}`;
    const occurrenceId = isBroken || isAccepted ? `occ-${stableHash}` : null;

    const candidate = {
      id: stableId,
      type: item.type,
      key: linkedKey,
      date: dated ? item.date : null,
      ownerId: item.type === 'same-owner' ? item.ownerId || null : null,
      ownerName: item.type === 'same-owner' ? item.ownerName || null : null,
      expected: describe({
        type: item.type,
        key: linkedKey,
        date: item.date || null,
        ownerName: item.type === 'same-owner' ? item.ownerName || null : null,
      }),
      status: isUncertain ? 'migration-review' : isBroken ? 'broken' : isAccepted ? 'accepted' : 'healthy',
      failureKey: isUncertain ? null : mappedFailureKey,
      failureMessage: isBroken ? String(item.broken) : isAccepted ? String(item.accepted) : null,
      detectedAt: item.detectedAt || null,
      occurrenceId,
      acceptedFailureKey: isAccepted && !isUncertain ? mappedFailureKey : null,
      acceptedAt: isAccepted && !isUncertain ? item.detectedAt || null : null,
    };

    try {
      validateCondition(candidate);
    } catch {
      throw new AppError('E_MIGRATION', 'Legacy Tripwire data failed validation.');
    }

    migrated.push(candidate);
  }

  return migrated;
}

export async function migrateLegacyPropertyIfNeeded(decisionKey, deps = {}) {
  const client = deps.kvs || kvs;
  const verifyEdit = deps.requireEdit || requireEdit;

  const existing = await getDecision(decisionKey, { kvs: client });
  if (existing.version > 0) return existing;

  await verifyEdit(decisionKey);

  const migrated = await readAndValidateLegacyConditions(decisionKey, deps);
  if (migrated.length === 0) return existing;

  return mutateDecision(
    decisionKey,
    (draft) => {
      if (draft.version > 0) return { noOp: true };
      draft.conditions = migrated;
      return draft;
    },
    { kvs: client },
  );
}

const jiraEvalDeps = {
  kvs,
  minReconcileDelayMs: DEFAULT_MIN_RECONCILE_DELAY_MS,
  getFields: (targetKey) => getFields(api.asApp(), targetKey),
  syncLabels,
  postComment,
  listRecentComments: (decisionKey, opts) => listRecentComments(decisionKey, opts),
};

async function enqueueDecision(decisionKey, extraBody = {}) {
  const queue = new Queue({ key: QUEUE_NAME });
  await queue.push({
    body: { decisionKey, ...extraBody },
    concurrency: {
      key: `eval-${decisionKey}`,
      limit: 1,
    },
  });
}

export const onIssueChange = async (event) => {
  const changedKey = event?.issue?.key;
  if (!changedKey || !TICKET_KEY_PATTERN.test(changedKey)) return;
  const decisionKeys = await getWatchingDecisions(changedKey, { kvs });
  const failures = [];
  for (const decisionKey of decisionKeys) {
    try {
      await enqueueDecision(decisionKey, { changedKey });
    } catch (err) {
      failures.push(decisionKey);
      console.error('Issue event enqueue failed.');
    }
  }
  if (failures.length > 0) {
    throw new Error(`Failed to enqueue ${failures.length} decision evaluation(s).`);
  }
};

/**
 * Bounded, lease-protected hourly reconciliation with per-decision durable failure records.
 */
export async function runHourlyReconciliation(deps = {}) {
  const client = deps.kvs || kvs;
  const enqueue = deps.enqueue || enqueueDecision;
  const repair = deps.repair || ((k) => repairWatchLinks(k, { kvs: client }));
  const nowMs = deps.now ? deps.now() : Date.now();
  const maxAttempts = deps.maxFailureAttempts ?? 5;
  const maxRunMs = Math.min(deps.maxRunMs ?? 40_000, 40_000);
  const startMs = nowMs;
  const leaseOwner = deps.leaseOwner || crypto.randomUUID();

  const acquired = await acquireReconcileLease(leaseOwner, 50_000, { kvs: client, now: () => nowMs });
  if (!acquired) {
    return { statusCode: 204, skipped: true };
  }

  try {
    const now = deps.now || Date.now;
    const lease = { kvs: client, ownerId: leaseOwner, now };
    const attempted = new Set();
    const expired = () => now() - startMs >= maxRunMs;
    const pending = await listPendingReconcileFailures(50, lease);
    const checkpoint = await getReconcileCheckpoint(lease);
    const batch = await listWatchedDecisionsBatch(checkpoint, Math.min(deps.batchSize ?? 50, 100), lease);
    if (batch.invalidKeys.length) console.error('Malformed decision records isolated.', batch.invalidKeys.length);

    async function submit(key) {
      if (attempted.has(key)) return true;
      if (expired()) return false;
      const failure = await client.entity('reconcile-failure').get(key);
      if (failure?.status === 'pending' && Date.parse(failure.nextRetryAt) > now()) return true;
      attempted.add(key);
      try {
        await repair(key);
        if (expired()) return false;
        await enqueue(key, { reconcile: true });
      } catch {
        if (expired()) throw new Error('Reconciliation interrupted before failure persistence.');
        await recordReconcileFailure(key, 'E_ENQUEUE', { nowMs: now(), maxAttempts, kvs: client, lease });
        return true;
      }
      if (failure && !expired()) await clearReconcileFailure(key, lease);
      return true;
    }

    // Interleave retries and normal work. Only advance past decisions whose
    // submission succeeded or whose failure is already durably recorded.
    let last = checkpoint;
    let finished = true;
    for (let i = 0; i < Math.max(batch.keys.length, pending.length); i++) {
      const key = batch.keys[i];
      if (key) {
        if (!(await submit(key))) {
          finished = false;
          break;
        }
        last = key;
      }
      const retry = pending[i];
      if (retry && !expired() && Date.parse(retry.nextRetryAt) <= now()) await submit(retry.decisionKey);
    }
    await setReconcileCheckpoint(finished ? batch.nextCheckpointKey : last, lease);
    return { statusCode: 204 };
  } finally {
    await releaseReconcileLease(leaseOwner, { kvs: client });
  }
}

export const hourly = () => runHourlyReconciliation();

export const evalWorker = async (event, deps = {}) => {
  const decisionKey = event?.body?.decisionKey;
  const changedKey = event?.body?.changedKey;
  if (!decisionKey || !TICKET_KEY_PATTERN.test(decisionKey)) return;

  const evalDeps = deps.evalDeps || jiraEvalDeps;
  const client = evalDeps.kvs || kvs;

  try {
    if (changedKey) {
      const record = await getDecision(decisionKey, { kvs: client });
      if (!record.conditions.some((c) => c.key === changedKey)) {
        return;
      }
    }

    let expectedAppAccountId = null;
    let identityError = null;
    if (deps.expectedAppAccountId !== undefined) {
      expectedAppAccountId = deps.expectedAppAccountId;
    } else {
      const idRes = await (deps.getAppAccountId || getAppAccountId)();
      if (idRes.ok) {
        expectedAppAccountId = idRes.accountId;
      } else {
        identityError = idRes.error;
      }
    }

    const labelState = event?.body?.reconcile
      ? await (deps.getActualLabels || getActualLabels)(decisionKey)
      : { labels: null, error: null };

    await evaluateDecision(decisionKey, {
      ...evalDeps,
      expectedAppAccountId,
      identityError,
      actualLabels: labelState.labels,
      actualLabelsError: labelState.error,
      propagateErrors: true,
    });
  } catch (err) {
    if (err instanceof RateLimitDeferredError) {
      return new InvocationError({
        retryAfter: Math.max(1, Math.min(err.retryAfter, 900)),
        retryReason: InvocationErrorCode.FUNCTION_UPSTREAM_RATE_LIMITED,
        retryData: { decisionKey },
      });
    }
    return new InvocationError({
      retryAfter: 30,
      retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
      retryData: { decisionKey },
    });
  }
};

const viewForUser = (who, conditions) => formatForUser(who, conditions, canReadIssue);

async function search(who, jql) {
  const keys = [];
  let token = '';
  const tokens = new Set();
  do {
    const path = token
      ? route`/rest/api/3/search/jql?jql=${jql}&fields=summary&maxResults=100&nextPageToken=${token}`
      : route`/rest/api/3/search/jql?jql=${jql}&fields=summary&maxResults=100`;
    const res = await requestJiraWithRetry(who, path, {}, { allowRetry: true });
    if (res.status === 401 || res.status === 403) {
      throw new AppError('E_PERMISSION', 'Missing permission to search Jira issues.');
    }
    if (!res.ok) throw new Error(`Search failed (${res.status}).`);
    const data = await res.json();
    if (!Array.isArray(data?.issues)) throw new Error('Invalid Jira search response.');
    keys.push(...data.issues.map(i => ({ key: i.key, summary: i.fields?.summary || '' })));
    token = data.nextPageToken || '';
    if (token && tokens.has(token)) throw new Error('Repeated Jira search cursor.');
    tokens.add(token);
    if (token && (keys.length >= 50 || tokens.size >= 10)) return { keys, more: true };
  } while (token);
  return { keys, more: false };
}

export async function listBroken(payload = {}) {
  const rawProject = String(payload?.projectKey || '').trim().toUpperCase();
  if (rawProject && !PROJECT_KEY_PATTERN.test(rawProject)) {
    throw new AppError(
      'E_VALIDATION',
      'Invalid project key. Use uppercase letters, digits, or underscores (e.g. KAN).',
    );
  }

  const jql = `labels = "${BROKEN}"` + (rawProject ? ` AND project = "${rawProject}"` : '');
  const { keys: found, more } = await search(api.asUser(), jql);
  let partial = false;
  const maxCandidates = 50;
  const candidates = found.slice(0, maxCandidates);
  const readCache = new Map();
  const cachedCheckRead = async (who, k) => {
    if (!readCache.has(k)) readCache.set(k, await canReadIssue(who, k));
    return readCache.get(k);
  };

  const decisions = [];
  let inspected = 0;

  for (const d of candidates) {
    if (decisions.length >= 20) break;
    inspected += 1;
    try {
      const record = await getDecision(d.key, { kvs });
      const brokenRaw = record.conditions.filter((c) => c.status === 'broken');
      if (brokenRaw.length === 0) continue;

      const visible = await formatForUser(api.asUser(), brokenRaw, cachedCheckRead);
      decisions.push({
        key: d.key,
        title: d.summary,
        summary: d.summary,
        changes: visible.map((c) =>
          c.restricted ? 'A monitored condition broke (restricted).' : c.failureMessage,
        ),
        brokenConditions: visible.map((c) =>
          c.restricted
            ? { restricted: true, status: 'restricted', expected: 'Restricted condition' }
            : {
                key: c.key,
                expected: c.expected,
                actual: c.failureMessage,
                detectedAt: c.detectedAt || null,
                restricted: false,
              },
        ),
      });
    } catch (err) {
      partial = true;
      console.error('Could not inspect a candidate decision.');
    }
  }

  return {
    totalCandidates: more ? null : found.length,
    candidatesFetched: found.length,
    inspected,
    returned: decisions.length,
    truncated: partial || more || found.length > inspected,
    decisions,
  };
}

function sanitizeError(err) {
  if (err instanceof AppError) return err.message;
  return 'Tripwire could not complete that action. Please try again.';
}

async function requireRead(key) {
  if (!(await canReadIssue(api.asUser(), key))) {
    throw new AppError('E_PERMISSION', 'You do not have permission to view this ticket.');
  }
}

async function requireEdit(key) {
  const res = await requestJiraWithRetry(
    api.asUser(),
    route`/rest/api/3/mypermissions?issueKey=${key}&permissions=EDIT_ISSUES`,
    {},
    { allowRetry: true },
  );
  if (res.status === 401 || res.status === 403) {
    throw new AppError('E_PERMISSION', 'You do not have permission to edit this ticket.');
  }
  if (!res.ok) {
    throw new Error('Could not verify edit permissions.');
  }
  const data = await res.json();
  if (!data?.permissions?.EDIT_ISSUES?.havePermission) {
    throw new AppError('E_PERMISSION', 'You need permission to edit this ticket.');
  }
}

export async function keepCondition(decisionKey, { id, occurrenceId }, deps = {}) {
  if (!id) throw new AppError('E_VALIDATION', 'Missing condition ID.');
  if (typeof occurrenceId !== 'string' || !occurrenceId.trim()) {
    throw new AppError(
      'E_CONFLICT',
      'This condition changed since you last loaded it. Refresh and try again.',
    );
  }

  const client = deps.kvs || kvs;
  const checkRead = deps.canRead || ((k) => canReadIssue(api.asUser(), k));

  const current = await getDecision(decisionKey, { kvs: client });
  const existing = current.conditions.find((c) => c.id === id);
  if (!existing) throw new AppError('E_NOT_FOUND', 'Condition was not found.');

  if (!(await checkRead(existing.key))) {
    throw new AppError('E_PERMISSION', 'You cannot accept a condition for a restricted linked issue.');
  }

  const today = deps.today || new Date().toISOString().slice(0, 10);

  await mutateDecision(
    decisionKey,
    (draft) => {
      const match = draft.conditions.find((c) => c.id === id);
      if (!match) throw new AppError('E_NOT_FOUND', 'Condition was not found.');
      const acceptable = match.status === 'broken' || match.status === 'migration-review';
      if (!acceptable || !match.failureKey) {
        throw new AppError('E_VALIDATION', 'Only a currently broken condition can be accepted.');
      }
      if (match.occurrenceId !== occurrenceId) {
        throw new AppError(
          'E_CONFLICT',
          'This condition changed since you last loaded it. Refresh and try again.',
        );
      }
      match.status = 'accepted';
      match.acceptedFailureKey = match.failureKey;
      match.acceptedAt = today;
      draft.pendingNotifications = draft.pendingNotifications.filter(
        (n) => n.occurrenceId !== match.occurrenceId || n.status === 'sent',
      );
      return draft;
    },
    { kvs: client },
  );

  const evaluated = await evaluateDecision(decisionKey, deps.evalDeps || jiraEvalDeps);
  return evaluated.conditions;
}

/**
 * Builds the registered resolver handlers (exported for direct resolver testing).
 */
export function createResolverHandlers(overrides = {}) {
  const client = overrides.kvs || kvs;
  const verifyRead = overrides.requireRead || requireRead;
  const verifyEdit = overrides.requireEdit || requireEdit;
  const readUserFields = overrides.getFields || ((k) => getFields(api.asUser(), k));
  const checkUserRead = overrides.canRead || ((who, k) => canReadIssue(who, k));
  const evalDeps = overrides.evalDeps || jiraEvalDeps;
  const readLegacy = overrides.readLegacy;
  const verifyIssueExists = overrides.verifyIssueExists;
  const fetchAppId = overrides.getAppAccountId || getAppAccountId;
  const fetchLabels = overrides.getActualLabels || getActualLabels;

  const wrap = (name, fn) => async (req) => {
    try {
      const key = req?.context?.extension?.issue?.key;
      if (!key) throw new AppError('E_VALIDATION', 'Issue context is missing.');
      await verifyRead(key);
      if (name !== 'list') await verifyEdit(key);
      const conditions = await fn(key, req.payload || {});
      const stored = await getDecision(key, { kvs: client });
      const reviews = new Set(stored.pendingNotifications.filter(n => n.status === 'delivery-review')
        .map(n => n.occurrenceId));
      const rows = (stored.version ? stored.conditions : conditions)
        .map(c => ({ ...c, deliveryReview: reviews.has(c.occurrenceId) }));
      return { conditions: await formatForUser(api.asUser(), rows, checkUserRead) };
    } catch (e) {
      console.error('Resolver failed', name);
      return { error: sanitizeError(e) };
    }
  };

  const migrationDeps = {
    kvs: client,
    requireEdit: verifyEdit,
    canRead: (k) => checkUserRead(api.asUser(), k),
    ...(readLegacy ? { readLegacy } : {}),
    ...(verifyIssueExists ? { verifyIssueExists } : {}),
  };

  return {
    list: wrap('list', async (key) => {
      const record = await getDecision(key, { kvs: client });
      if (record.version > 0) return record.conditions;
      const preview = await readAndValidateLegacyConditions(key, migrationDeps);
      // Show the actual failure to the reviewer. The token binds Keep to
      // that failure, even if a different invocation migrates first.
      for (const c of preview) {
        if (c.status !== 'migration-review') continue;
        const result = await (overrides.getFields || overrides.evalDeps?.getFields || readUserFields)(c.key);
        const failure = result?.ok && result.fields && check(c, result.fields, evalDeps.today);
        c.occurrenceId = failure ? reviewOccurrence(c.id, failure.failureKey) : null;
        c.failureMessage = failure ? failure.message : 'Recheck this condition before accepting it.';
      }
      return preview;
    }),

    add: wrap('add', async (key, { type, target, date }) => {
      const other = String(target || '').trim().toUpperCase();
      const normalizedDate = String(date || '').trim();

      if (!TYPES.includes(type)) throw new AppError('E_VALIDATION', 'Choose a condition.');
      if (!TICKET_KEY_PATTERN.test(other)) {
        throw new AppError('E_VALIDATION', 'Enter a ticket key such as KAN-2.');
      }
      if (other === key) {
        throw new AppError('E_VALIDATION', 'Choose a different ticket from this one.');
      }

      const needsDate = type === 'done-by' || type === 'due-not-after';
      if (needsDate && !isValidDate(normalizedDate)) {
        throw new AppError('E_VALIDATION', 'Pick a valid date in YYYY-MM-DD format.');
      }

      const fetchResult = await readUserFields(other);
      if (!fetchResult.ok) {
        throw new AppError(
          'E_PERMISSION',
          fetchResult.reason === 'forbidden'
            ? `You do not have permission to view ${other}.`
            : 'Could not read the linked ticket.',
        );
      }
      if (!fetchResult.fields) throw new AppError('E_NOT_FOUND', `${other} was not found.`);
      if (type === 'same-owner' && !fetchResult.fields.assignee) {
        throw new AppError('E_VALIDATION', `${other} has no assignee yet.`);
      }

      const newCondition = {
        id: crypto.randomUUID(),
        type,
        key: other,
        date: needsDate ? normalizedDate : null,
        ownerId: type === 'same-owner' ? fetchResult.fields.assignee.accountId : null,
        ownerName: type === 'same-owner' ? fetchResult.fields.assignee.displayName : null,
        expected: describe({
          type,
          key: other,
          date: needsDate ? normalizedDate : null,
          ownerName: type === 'same-owner' ? fetchResult.fields.assignee.displayName : null,
        }),
        status: 'healthy',
        failureKey: null,
        failureMessage: null,
        detectedAt: null,
        occurrenceId: null,
        acceptedFailureKey: null,
        acceptedAt: null,
      };

      await migrateLegacyPropertyIfNeeded(key, migrationDeps);

      await mutateDecision(
        key,
        (draft) => {
          const duplicate = draft.conditions.some(
            (c) =>
              c.type === type &&
              c.key === other &&
              (c.date || '') === (needsDate ? normalizedDate : ''),
          );
          if (duplicate) {
            throw new AppError('E_VALIDATION', 'That condition is already being watched on this ticket.');
          }
          draft.conditions.push(newCondition);
          return draft;
        },
        { kvs: client },
      );

      const idRes = await fetchAppId();
      const evaluated = await evaluateDecision(key, {
        ...evalDeps,
        kvs: client,
        expectedAppAccountId: idRes.ok ? idRes.accountId : null,
        identityError: idRes.ok ? null : idRes.error,
      });
      return evaluated.conditions;
    }),

    remove: wrap('remove', async (key, { id }) => {
      if (!id) throw new AppError('E_VALIDATION', 'Missing condition ID.');

      await migrateLegacyPropertyIfNeeded(key, migrationDeps);

      await mutateDecision(
        key,
        async (draft) => {
          const target = draft.conditions.find(c => c.id === id);
          if (!target || !(await migrationDeps.canRead(target.key))) {
            throw new AppError('E_PERMISSION', 'Condition is unavailable.');
          }
          const next = draft.conditions.filter((c) => c.id !== id);
          if (next.length === draft.conditions.length) {
            throw new AppError('E_NOT_FOUND', 'Condition was not found.');
          }
          draft.conditions = next;
          draft.pendingNotifications = draft.pendingNotifications.filter((n) => n.conditionId !== id);
          return draft;
        },
        { kvs: client },
      );

      const idRes = await fetchAppId();
      const evaluated = await evaluateDecision(key, {
        ...evalDeps,
        kvs: client,
        expectedAppAccountId: idRes.ok ? idRes.accountId : null,
        identityError: idRes.ok ? null : idRes.error,
      });
      return evaluated.conditions;
    }),

    keep: wrap('keep', async (key, payload) => {
      await migrateLegacyPropertyIfNeeded(key, migrationDeps);
      const idRes = await fetchAppId();
      const fullEvalDeps = {
        ...evalDeps,
        kvs: client,
        expectedAppAccountId: idRes.ok ? idRes.accountId : null,
        identityError: idRes.ok ? null : idRes.error,
      };
      const pre = await getDecision(key, { kvs: client });
      const target = pre.conditions.find((c) => c.id === payload?.id);
      if (target && !(await migrationDeps.canRead(target.key))) {
        throw new AppError('E_PERMISSION', 'Condition is unavailable.');
      }
      if (target && ['migration-review', 'broken'].includes(target.status)) {
        await evaluateDecision(key, fullEvalDeps);
      }
      return keepCondition(key, payload, {
        kvs: client,
        canRead: (k) => checkUserRead(api.asUser(), k),
        evalDeps: fullEvalDeps,
      });
    }),

    recheck: wrap('recheck', async (key) => {
      await migrateLegacyPropertyIfNeeded(key, migrationDeps);
      const idRes = await fetchAppId();
      const labelState = await fetchLabels(key);
      const evaluated = await evaluateDecision(key, {
        ...evalDeps,
        kvs: client,
        expectedAppAccountId: idRes.ok ? idRes.accountId : null,
        identityError: idRes.ok ? null : idRes.error,
        actualLabels: labelState.labels,
      });
      return evaluated.conditions;
    }),
  };
}

const resolver = new Resolver();
const handlers = createResolverHandlers();
for (const [name, fn] of Object.entries(handlers)) {
  resolver.define(name, fn);
}

export const handler = resolver.getDefinitions();
