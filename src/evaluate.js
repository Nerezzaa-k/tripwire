import crypto from 'node:crypto';
import { check, describe } from './rules.js';
import { getDecision, MAX_NOTIFICATION_HISTORY, mutateDecision } from './store.js';

export function reviewOccurrence(id, failureKey) {
  return 'review-' + crypto.createHash('sha256').update(JSON.stringify([id, failureKey])).digest('hex');
}

export const WATCHED = 'tripwire';
export const BROKEN = 'tripwire-broken';
export const DEFAULT_MIN_RECONCILE_DELAY_MS = 15000;

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function readStoredObservation(entry) {
  if (typeof entry === 'number' && Number.isFinite(entry)) {
    return { updatedAt: entry, fetchedAt: 0, observedDay: '' };
  }
  if (entry && typeof entry === 'object' && Number.isFinite(entry.updatedAt)) {
    return {
      updatedAt: entry.updatedAt,
      fetchedAt: Number.isFinite(entry.fetchedAt) ? entry.fetchedAt : 0,
      observedDay: typeof entry.observedDay === 'string' ? entry.observedDay : '',
    };
  }
  return null;
}

function trimNotificationHistory(notifications) {
  const sent = notifications.filter((n) => n.status === 'sent').slice(-MAX_NOTIFICATION_HISTORY);
  const active = notifications.filter((n) => n.status !== 'sent');
  return [...sent, ...active];
}

/**
 * Positively verifies that a comment was authored by the specific Tripwire Forge app.
 * Requires non-empty expectedAppAccountId, non-empty authorAccountId,
 * authorAccountType === 'app', and exact accountId equality.
 */
export function isTrustedAppComment(comment, expectedAppAccountId) {
  if (typeof expectedAppAccountId !== 'string' || !expectedAppAccountId.trim()) return false;
  if (!comment || typeof comment !== 'object') return false;
  if (typeof comment.authorAccountId !== 'string' || !comment.authorAccountId.trim()) return false;
  if (comment.authorAccountType !== 'app') return false;
  return comment.authorAccountId === expectedAppAccountId;
}

/**
 * Evaluates all conditions for a single decision issue, persists state changes
 * atomically via optimistic-locking KVS transactions, reconciles Jira labels,
 * and delivers durable, cooldown-aware notifications.
 */
export async function evaluateDecision(decisionKey, deps) {
  const {
    kvs,
    getFields,
    syncLabels,
    postComment,
    listRecentComments,
    expectedAppAccountId = null,
    identityError = null,
    reconcileLabels = false,
    actualLabels = null,
    actualLabelsError = null,
    propagateErrors = false,
    staleClaimMs = 2 * 60 * 1000,
    minReconcileDelayMs = DEFAULT_MIN_RECONCILE_DELAY_MS,
    minNegativeSearchesBeforeResend = 2,
    maxAmbiguousAttempts = 6,
    today = new Date().toISOString().slice(0, 10),
    now = () => Date.now(),
  } = deps;

  const deferredErrors = [];
  if (actualLabelsError) deferredErrors.push(actualLabelsError);

  const initial = await getDecision(decisionKey, { kvs });
  if (
    initial.conditions.length === 0 &&
    !initial.labelsSynced.watched &&
    !initial.labelsSynced.broken &&
    !reconcileLabels
  ) {
    if (propagateErrors && deferredErrors.length > 0) throw deferredErrors[0];
    return initial;
  }

  // Deduplicate Jira issue reads across multiple conditions referencing the same ticket.
  const uniqueKeys = [...new Set(initial.conditions.map((c) => c.key))];
  const observations = new Map();
  for (const linkedKey of uniqueKeys) {
    const fetchedAt = now();
    const result = await getFields(linkedKey);
    const jiraUpdatedAt =
      result?.ok && result?.fields
        ? parseTimestampMs(result.fields.updated ?? result.observedAt)
        : null;
    observations.set(linkedKey, { jiraUpdatedAt, fetchedAt, result });
  }

  // 1. Atomically compute and persist condition state transitions + pending notifications.
  let record = await mutateDecision(
    decisionKey,
    async (draft) => {
      let changed = false;

      for (const c of draft.conditions) {
        if (!observations.has(c.key)) {
          const fetchedAt = now();
          const result = await getFields(c.key);
          const jiraUpdatedAt =
            result?.ok && result?.fields
              ? parseTimestampMs(result.fields.updated ?? result.observedAt)
              : null;
          observations.set(c.key, { jiraUpdatedAt, fetchedAt, result });
        }
      }

      // Prune observations for linked keys no longer referenced by any condition.
      const activeLinkedKeys = new Set(draft.conditions.map((c) => c.key));
      for (const obsKey of Object.keys(draft.observations || {})) {
        if (!activeLinkedKeys.has(obsKey)) {
          delete draft.observations[obsKey];
          changed = true;
        }
      }

      // All conditions on a ticket must compare against the same committed
      // observation, even when another rule already used this response.
      const prior = { ...draft.observations };
      for (const c of draft.conditions) {
        const expected = describe(c);
        if (c.expected !== expected) {
          c.expected = expected;
          changed = true;
        }

        const obs = observations.get(c.key);
        const fetchResult = obs.result;

        const prev = readStoredObservation(prior[c.key]);
        if (prev && obs.jiraUpdatedAt === null && obs.fetchedAt <= prev.fetchedAt) continue;
        if (!fetchResult?.ok || !fetchResult.fields || (prev && obs.jiraUpdatedAt === null)) {
          if (fetchResult?.reason === 'retryable' && fetchResult?.error) {
            deferredErrors.push(fetchResult.error);
          }
          const nextMsg =
            fetchResult?.reason === 'forbidden'
              ? 'Linked issue is currently inaccessible.'
              : 'Could not read linked issue.';
          if (c.status !== 'unavailable' || c.failureMessage !== nextMsg) {
            if (c.status === 'migration-review') {
              c.occurrenceId = null;
              c.failureKey = null;
            } else {
              c.status = 'unavailable';
            }
            c.failureMessage = nextMsg;
            changed = true;
          }
          continue;
        }

        // Only advance authoritative observation ordering when fields (with updated timestamp) exist.
        if (obs.jiraUpdatedAt !== null) {
          if (prev) {
            if (obs.jiraUpdatedAt < prev.updatedAt) continue;
            if (obs.jiraUpdatedAt === prev.updatedAt &&
                (obs.fetchedAt < prev.fetchedAt || today < prev.observedDay)) continue;
            if (
              obs.jiraUpdatedAt === prev.updatedAt &&
              obs.fetchedAt === prev.fetchedAt &&
              today <= prev.observedDay &&
              (!Array.isArray(prior[c.key]?.conditionIds) || prior[c.key].conditionIds.includes(c.id))
            ) {
              continue;
            }
          }
          if (
            !prev ||
            prev.updatedAt !== obs.jiraUpdatedAt ||
            prev.fetchedAt !== obs.fetchedAt ||
            prev.observedDay !== today ||
            !prior[c.key]?.conditionIds?.includes(c.id)
          ) {
            draft.observations[c.key] = {
              updatedAt: obs.jiraUpdatedAt,
              fetchedAt: obs.fetchedAt,
              observedDay: today,
              conditionIds: draft.conditions.filter(other => other.key === c.key).map(other => other.id),
            };
            changed = true;
          }
        }

        const result = check(c, fetchResult.fields, today);
        if (!result) {
          if (
            c.status !== 'healthy' ||
            c.failureKey ||
            c.failureMessage ||
            c.detectedAt ||
            c.acceptedFailureKey ||
            c.acceptedAt ||
            c.occurrenceId
          ) {
            c.status = 'healthy';
            c.failureKey = null;
            c.failureMessage = null;
            c.detectedAt = null;
            c.occurrenceId = null;
            c.acceptedFailureKey = null;
            c.acceptedAt = null;
            changed = true;
          }
          continue;
        }

        // Never auto-accept a new failure for an unresolved legacy migration-review condition.
        if (c.status === 'migration-review') {
          const occId = c.failureKey === result.failureKey && c.occurrenceId
            ? c.occurrenceId : reviewOccurrence(c.id, result.failureKey);
          if (
            c.failureKey !== result.failureKey ||
            c.failureMessage !== result.message ||
            c.occurrenceId !== occId
          ) {
            c.failureKey = result.failureKey;
            c.failureMessage = result.message;
            c.occurrenceId = occId;
            c.detectedAt = c.detectedAt || today;
            changed = true;
          }
          continue;
        }

        if (c.acceptedFailureKey && c.acceptedFailureKey === result.failureKey) {
          if (
            c.status !== 'accepted' ||
            c.failureMessage !== result.message ||
            c.failureKey !== result.failureKey
          ) {
            c.status = 'accepted';
            c.failureKey = result.failureKey;
            c.failureMessage = result.message;
            changed = true;
          }
          continue;
        }

        const isSameOngoingFailure =
          c.failureKey === result.failureKey && Boolean(c.occurrenceId);

        if (c.status !== 'broken' || c.failureKey !== result.failureKey) {
          if (isSameOngoingFailure) {
            c.status = 'broken';
            c.failureMessage = result.message;
            changed = true;
          } else {
            const occurrenceId = crypto.randomUUID();
            c.status = 'broken';
            c.failureKey = result.failureKey;
            c.failureMessage = result.message;
            c.detectedAt = today;
            c.occurrenceId = occurrenceId;
            c.acceptedFailureKey = null;
            c.acceptedAt = null;

            draft.pendingNotifications.push({
              occurrenceId,
              conditionId: c.id,
              linkedKey: c.key,
              type: c.type,
              failureKey: result.failureKey,
              detectedAt: today,
              status: 'pending',
              claimId: null,
              claimAt: null,
              ambiguousAt: null,
              reconcileAttempts: 0,
              nextReconcileAt: null,
              nextDeliveryAt: null,
              batchRef: null,
              commentId: null,
            });
            changed = true;
          }
        } else if (c.failureMessage !== result.message) {
          c.failureMessage = result.message;
          changed = true;
        }
      }

      const preservableOccurrences = new Set(
        draft.conditions
          .filter(
            (c) =>
              (c.status === 'broken' || (c.status === 'unavailable' && !c.acceptedFailureKey)) &&
              c.occurrenceId,
          )
          .map((c) => c.occurrenceId),
      );
      const filteredNotifications = draft.pendingNotifications.filter(
        (n) => n.status === 'sent' || preservableOccurrences.has(n.occurrenceId),
      );
      if (filteredNotifications.length !== draft.pendingNotifications.length) {
        draft.pendingNotifications = filteredNotifications;
        changed = true;
      }

      if (!changed) return { noOp: true };
      return draft;
    },
    { kvs },
  );

  // 2. Reconcile Jira labels independently; a label failure MUST NOT block notification delivery.
  const desiredLabels = {
    watched: record.conditions.length > 0,
    broken: record.conditions.some((c) => c.status === 'broken'),
  };

  const labelsDifferFromSynced =
    desiredLabels.watched !== record.labelsSynced.watched ||
    desiredLabels.broken !== record.labelsSynced.broken;
  const labelsDifferFromActual =
    actualLabels !== null &&
    (desiredLabels.watched !== Boolean(actualLabels.watched) ||
      desiredLabels.broken !== Boolean(actualLabels.broken));

  if (labelsDifferFromSynced || labelsDifferFromActual || reconcileLabels) {
    try {
      await syncLabels(decisionKey, desiredLabels);
      record = await mutateDecision(
        decisionKey,
        (draft) => {
          if (
            draft.labelsSynced.watched === desiredLabels.watched &&
            draft.labelsSynced.broken === desiredLabels.broken
          ) {
            return { noOp: true };
          }
          draft.labelsSynced = desiredLabels;
          return draft;
        },
        { kvs },
      );
    } catch (err) {
      console.error('Label synchronization failed.');
      deferredErrors.push(err);
    }
  }

  // 3. Conservative reconciliation of ambiguous, delivery-review, or stale-sending notifications.
  const currentMs = now();
  const staleCutoffMs = currentMs - staleClaimMs;
  const toReconcile = record.pendingNotifications.filter((n) => {
    if (n.status === 'ambiguous' || n.status === 'delivery-review') return true;
    if (n.status !== 'sending') return false;
    const parsedClaimAt = n.claimAt ? Date.parse(n.claimAt) : NaN;
    return !Number.isFinite(parsedClaimAt) || parsedClaimAt < staleCutoffMs;
  });

  if (toReconcile.length > 0 && listRecentComments) {
    if (typeof expectedAppAccountId !== 'string' || !expectedAppAccountId.trim()) {
      // Identity discovery failed: preserve unresolved state and defer retry.
      if (identityError) deferredErrors.push(identityError);
    } else {
      const earliestClaimMs = toReconcile.reduce((min, n) => {
        const ts = n.claimAt ? Date.parse(n.claimAt) : NaN;
        return Number.isFinite(ts) ? Math.min(ts, min) : 0;
      }, currentMs);

      const searchResult = await listRecentComments(decisionKey, {
        sinceIso: new Date(Math.max(0, earliestClaimMs - 60000)).toISOString(),
      });

      if (searchResult?.ok) {
        const comments = Array.isArray(searchResult.comments) ? searchResult.comments : [];
        const searchComplete = searchResult.complete === true;

        record = await mutateDecision(
          decisionKey,
          (draft) => {
            let changed = false;
            for (const target of toReconcile) {
              const match = draft.pendingNotifications.find(
                (n) =>
                  n.occurrenceId === target.occurrenceId &&
                  n.claimId === target.claimId &&
                  n.batchRef === target.batchRef &&
                  n.status === target.status,
              );
              if (!match) continue;

              const foundComment = target.batchRef
                ? comments.find(
                    (c) =>
                      typeof c?.text === 'string' &&
                      c.text.includes(`[${target.batchRef}]`) &&
                      isTrustedAppComment(c, expectedAppAccountId),
                  )
                : null;

              if (foundComment) {
                match.status = 'sent';
                match.commentId = foundComment.id || match.commentId || null;
                match.sentAt = new Date(currentMs).toISOString();
                match.nextReconcileAt = null;
                changed = true;
              } else {
                // Concurrent searches of the same claim count as one observation.
                if (match.reconcileAttempts !== target.reconcileAttempts ||
                    match.nextReconcileAt !== target.nextReconcileAt ||
                    match.status === 'delivery-review' ||
                    !draft.conditions.some(c => c.status === 'broken' && c.occurrenceId === match.occurrenceId)) continue;
                const nextReconcileMs = target.nextReconcileAt ? Date.parse(target.nextReconcileAt) : NaN;
                const baseMs = target.ambiguousAt
                  ? Date.parse(target.ambiguousAt)
                  : target.claimAt
                    ? Date.parse(target.claimAt)
                    : NaN;
                const visibilityElapsed = Number.isFinite(nextReconcileMs)
                  ? currentMs >= nextReconcileMs
                  : !Number.isFinite(baseMs) || currentMs - baseMs >= minReconcileDelayMs;

                // A matching marker with missing author metadata is neither
                // proof of delivery nor a reliable negative result.
                const uncertainAuthor = comments.some(c =>
                  c.text?.includes(`[${target.batchRef}]`) &&
                  (!c.authorAccountId?.trim() || !c.authorAccountType?.trim()));
                if (searchComplete && visibilityElapsed && !uncertainAuthor && target.batchRef) {
                  const attempts = (match.reconcileAttempts || 0) + 1;
                  match.reconcileAttempts = attempts;

                  if (!match.replayed && attempts >= minNegativeSearchesBeforeResend &&
                      attempts < maxAmbiguousAttempts) {
                    match.replayed = true;
                    // Confirmed absent across multiple complete searches & backoff: allow resend.
                    match.status = 'pending';
                    match.claimId = null;
                    match.claimAt = null;
                    match.ambiguousAt = null;
                    match.nextReconcileAt = null;
                    changed = true;
                  } else if (attempts >= maxAmbiguousAttempts) {
                    match.status = 'delivery-review';
                    match.nextReconcileAt = new Date(currentMs + minReconcileDelayMs * 16).toISOString();
                    changed = true;
                  } else {
                    match.status = 'ambiguous';
                    match.ambiguousAt = match.ambiguousAt || new Date(currentMs).toISOString();
                    const backoffMs = minReconcileDelayMs * (2 ** Math.min(attempts, 4));
                    match.nextReconcileAt = new Date(currentMs + backoffMs).toISOString();
                    changed = true;
                  }
                } else if (visibilityElapsed && (!searchComplete || uncertainAuthor || !target.batchRef)) {
                  // Large comment histories may always exceed the page budget.
                  // Escalate for human review without ever counting a negative.
                  match.incompleteSearches = (match.incompleteSearches || 0) + 1;
                  match.status = match.incompleteSearches >= maxAmbiguousAttempts
                    ? 'delivery-review' : 'ambiguous';
                  match.nextReconcileAt = new Date(currentMs + minReconcileDelayMs * 2).toISOString();
                  changed = true;
                } else if (match.status === 'sending') {
                  match.status = 'ambiguous';
                  match.ambiguousAt = match.ambiguousAt || new Date(currentMs).toISOString();
                  if (!match.nextReconcileAt) {
                    match.nextReconcileAt = new Date(currentMs + minReconcileDelayMs).toISOString();
                  }
                  changed = true;
                }
              }
            }
            if (!changed) return { noOp: true };
            draft.pendingNotifications = trimNotificationHistory(draft.pendingNotifications);
            return draft;
          },
          { kvs },
        );
      } else if (searchResult?.retryable) {
        deferredErrors.push(searchResult.error || new Error('Comment reconciliation search failed.'));
      }
    }
  }

  // 4. Atomically claim eligible pending notifications (respecting shared nextDeliveryAt cooldown).
  const claimId = crypto.randomUUID();
  const batchRef = `tripwire-${claimId}`;

  record = await mutateDecision(
    decisionKey,
    (draft) => {
      const claimMs = now();
      if (Date.parse(draft.nextDeliveryAt) > claimMs) return { noOp: true };
      const activeBrokenOccurrences = new Set(
        draft.conditions
          .filter((c) => c.status === 'broken' && c.occurrenceId)
          .map((c) => c.occurrenceId),
      );
      const pending = draft.pendingNotifications.filter((n) => {
        if (n.status !== 'pending' || !activeBrokenOccurrences.has(n.occurrenceId)) return false;
        if (n.nextDeliveryAt) {
          const nextMs = Date.parse(n.nextDeliveryAt);
          if (Number.isFinite(nextMs) && claimMs < nextMs) return false;
        }
        return true;
      });
      if (pending.length === 0) return { noOp: true };

      const claimAt = new Date(claimMs).toISOString();
      const nextReconcileAt = new Date(claimMs + minReconcileDelayMs).toISOString();
      for (const n of pending) {
        n.status = 'sending';
        n.claimId = claimId;
        n.claimAt = claimAt;
        n.nextReconcileAt = nextReconcileAt;
        n.reconcileAttempts = 0;
        n.incompleteSearches = 0;
        n.batchRef = n.batchRef || batchRef;
      }
      return draft;
    },
    { kvs },
  );

  const claimed = record.pendingNotifications.filter(
    (n) => n.status === 'sending' && n.claimId === claimId,
  );

  if (claimed.length > 0) {
    const markers = [...new Set(claimed.map(n => '[' + n.batchRef + ']'))].join(' ');
    const commentText = 'Tripwire: A monitored condition broke. Open the Tripwire panel to review. ' + markers;
    const claimedIds = new Set(claimed.map((n) => n.occurrenceId));

    let deliveryResult = null;
    let deliveryError = null;
    try {
      deliveryResult = await postComment(decisionKey, commentText);
    } catch (err) {
      deliveryError = err;
    }

    if (!deliveryError) {
      try {
        record = await mutateDecision(
          decisionKey,
          (draft) => {
            const sentAt = new Date(now()).toISOString();
            for (const n of draft.pendingNotifications) {
              if (
                claimedIds.has(n.occurrenceId) &&
                n.claimId === claimId &&
                n.status === 'sending'
              ) {
                n.status = 'sent';
                n.commentId = deliveryResult?.commentId || null;
                n.sentAt = sentAt;
                n.nextReconcileAt = null;
                n.nextDeliveryAt = null;
              }
            }
            draft.pendingNotifications = trimNotificationHistory(draft.pendingNotifications);
            return draft;
          },
          { kvs },
        );
      } catch (ackErr) {
        console.error('Comment acknowledgement failed.');
        deferredErrors.push(ackErr);
      }
    } else {
      const failMs = now();
      try {
        record = await mutateDecision(
          decisionKey,
          (draft) => {
            if (deliveryError?.name === 'RateLimitDeferredError' && Number.isFinite(deliveryError.retryAfter)) {
              draft.nextDeliveryAt = new Date(Math.max(Date.parse(draft.nextDeliveryAt) || 0,
                failMs + deliveryError.retryAfter * 1000)).toISOString();
            }
            for (const n of draft.pendingNotifications) {
              if (
                claimedIds.has(n.occurrenceId) &&
                n.claimId === claimId &&
                n.status === 'sending'
              ) {
                if (deliveryError?.ambiguous) {
                  n.status = 'ambiguous';
                  n.ambiguousAt = new Date(failMs).toISOString();
                  n.nextReconcileAt = new Date(failMs + minReconcileDelayMs).toISOString();
                } else {
                  n.status = 'pending';
                  n.claimId = null;
                  n.claimAt = null;
                  n.nextReconcileAt = null;
                  if (deliveryError?.name === 'RateLimitDeferredError' && Number.isFinite(deliveryError.retryAfter)) {
                    const newNextMs = failMs + deliveryError.retryAfter * 1000;
                    const existingNextMs = n.nextDeliveryAt ? Date.parse(n.nextDeliveryAt) : 0;
                    n.nextDeliveryAt = new Date(
                      Math.max(Number.isFinite(existingNextMs) ? existingNextMs : 0, newNextMs),
                    ).toISOString();
                  }
                }
              }
            }
            return draft;
          },
          { kvs },
        );
      } catch (err) {
        console.error('Could not persist comment delivery failure.');
      }
      deferredErrors.push(deliveryError);
    }
  }

  if (propagateErrors && deferredErrors.length > 0) {
    const rateLimitErr = deferredErrors.filter(e => e?.name === 'RateLimitDeferredError')
      .sort((a, b) => b.retryAfter - a.retryAfter)[0];
    throw rateLimitErr || deferredErrors[0];
  }

  return record;
}

/**
 * Formats conditions for a specific user using explicit minimal DTOs.
 */
export async function viewForUser(who, conditions, checkRead) {
  const uniqueKeys = [...new Set(conditions.map((c) => c.key))];
  const access = new Map();
  for (const key of uniqueKeys) {
    access.set(key, await checkRead(who, key));
  }

  return conditions.map((c) => {
    const allowed = access.get(c.key);
    if (!allowed) {
      return {
        restricted: true,
        status: 'restricted',
        text: 'Restricted condition',
        expected: 'Restricted condition',
        failureMessage: null,
        detectedAt: null,
        acceptedAt: null,
        occurrenceId: null,
      };
    }

    const expected = c.expected || describe(c);
    return {
      id: c.id,
      type: c.type,
      key: c.key,
      date: c.date || null,
      restricted: false,
      status: c.status || 'healthy',
      expected,
      text: expected,
      failureMessage: c.failureMessage || null,
      detectedAt: c.detectedAt || null,
      acceptedAt: c.acceptedAt || null,
      deliveryReview: Boolean(c.deliveryReview),
      occurrenceId: c.occurrenceId || null,
    };
  });
}
