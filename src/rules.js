/**
 * Condition types supported by Tripwire.
 * Each condition watches a linked Jira issue and alerts the team if the
 * assumption behind a decision no longer holds.
 */
export const TYPES = ['done-by', 'not-cancelled', 'due-not-after', 'same-owner'];
export const CONDITION_STATUSES = ['healthy', 'broken', 'accepted', 'unavailable', 'migration-review'];

// Matches strict YYYY-MM-DD calendar dates (years 1000-9999).
const DATE_PATTERN = /^[1-9]\d{3}-\d{2}-\d{2}$/;
// Matches YYYY-MM-DD or strict ISO-8601 timestamp with bounded time components.
const ISO_DATE_PREFIX_PATTERN =
  /^([1-9]\d{3}-\d{2}-\d{2})(?:T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/;

// Explicit negative phrases that must NOT be treated as cancelled.
const NOT_CANCELLED_PHRASE =
  /\b(?:not|never|un)[ -]?(?:cancel(?:l?ed)?|won['’]t(?:\s+do|\s+fix)?|rejected|declined|abandoned|obsolete)\b/i;
// Common Jira cancellation statuses/resolutions (straight and curly apostrophes).
const CANCELLED_PHRASE =
  /\b(?:cancel(?:l?ed)?|won['’]t(?:\s+do|\s+fix)?|rejected|declined|abandoned|obsolete)\b/i;

/**
 * Validates that a string is a real calendar date in YYYY-MM-DD format.
 */
export function isValidDate(value) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

/**
 * Normalizes a YYYY-MM-DD or valid ISO-8601 timestamp string to YYYY-MM-DD.
 * Rejects invalid time components (e.g. T25:99:00) and trailing garbage.
 */
export function normalizeDate(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  const match = ISO_DATE_PREFIX_PATTERN.exec(trimmed);
  if (!match) return null;
  return isValidDate(match[1]) ? match[1] : null;
}

/**
 * Returns true if a status or resolution text indicates cancellation,
 * handling curly apostrophes and avoiding false positives like "Not Rejected".
 */
function matchesCancellation(text) {
  if (!text) return false;
  const normalized = String(text).replace(/\u2019/g, "'");
  if (NOT_CANCELLED_PHRASE.test(normalized)) return false;
  return CANCELLED_PHRASE.test(normalized);
}

/**
 * Returns true if the Jira issue's status or resolution indicates cancellation.
 */
export const isCancelled = (fields) =>
  matchesCancellation(fields?.status?.name) || matchesCancellation(fields?.resolution?.name);

/**
 * Returns a human-readable description of the expected condition.
 */
export const describe = (c) => ({
  'done-by': `${c.key} is done by ${c.date}`,
  'not-cancelled': `${c.key} is not cancelled`,
  'due-not-after': `${c.key} is due no later than ${c.date}`,
  'same-owner': `${c.key} stays with ${c.ownerName || 'assigned owner'}`,
}[c.type] || `${c.key} condition`);

/**
 * Evaluates a single condition against the linked Jira issue's current fields.
 * Returns null while the condition holds, or `{ failureKey, message }` when broken.
 *
 * Documented business semantics:
 * - `done-by`: checks `resolutiondate` when done (late completion after `c.date`
 *   is a violation). If `done` is true without `resolutiondate`, completion timeliness
 *   cannot be proven and is treated as healthy (documented product decision).
 * - `due-not-after`: removing a due date (`duedate: null`) is treated as healthy.
 * - `same-owner`: if `fields.assignee` is `undefined` (missing from payload),
 *   it is not treated as unassignment (`null`).
 */
export function check(c, fields, today) {
  if (!fields) {
    return {
      failureKey: 'missing',
      message: `${c.key} can no longer be found`,
    };
  }

  const currentDay = normalizeDate(today) || new Date().toISOString().slice(0, 10);
  const cancelled = isCancelled(fields);
  const done = fields.status?.statusCategory?.key === 'done' && !cancelled;

  switch (c.type) {
    case 'done-by': {
      if (cancelled) {
        return { failureKey: 'cancelled', message: `${c.key} was cancelled` };
      }
      if (done) {
        const resolvedDay = normalizeDate(fields.resolutiondate);
        if (resolvedDay && resolvedDay > c.date) {
          return {
            failureKey: `late-completion:${resolvedDay}`,
            message: `${c.key} was completed on ${resolvedDay}, after ${c.date}`,
          };
        }
        return null;
      }
      if (currentDay > c.date) {
        return {
          failureKey: `overdue:${c.date}`,
          message: `${c.key} was not done by ${c.date}`,
        };
      }
      return null;
    }
    case 'not-cancelled':
      return cancelled
        ? { failureKey: 'cancelled', message: `${c.key} was cancelled` }
        : null;
    case 'due-not-after': {
      if (done) return null;
      const dueDate = normalizeDate(fields.duedate);
      if (dueDate && dueDate > c.date) {
        return {
          failureKey: `due-after:${dueDate}`,
          message: `${c.key} is now due ${dueDate}, later than ${c.date}`,
        };
      }
      return null;
    }
    case 'same-owner': {
      if (fields.assignee === undefined) return null;
      const currentOwnerId = fields.assignee?.accountId || null;
      if (currentOwnerId === c.ownerId) return null;
      const nextOwner = fields.assignee?.displayName || 'unassigned';
      return {
        failureKey: `owner:${currentOwnerId || 'unassigned'}`,
        message: `${c.key} moved from ${c.ownerName} to ${nextOwner}`,
      };
    }
    default:
      return null;
  }
}

/**
 * Validates a stored condition object against the Tripwire v1 schema.
 */
export function validateCondition(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) {
    throw new Error('Stored condition must be an object.');
  }
  if (typeof c.id !== 'string' || !c.id) {
    throw new Error('Stored condition is missing id.');
  }
  if (!TYPES.includes(c.type)) {
    throw new Error(`Unsupported condition type: ${c.type}`);
  }
  if (typeof c.key !== 'string' || !/^[A-Z][A-Z0-9_]*-\d+$/.test(c.key)) {
    throw new Error(`Invalid linked issue key: ${c.key}`);
  }
  if ((c.type === 'done-by' || c.type === 'due-not-after') && !isValidDate(c.date)) {
    throw new Error(`Invalid condition date on ${c.key}.`);
  }
  if (c.type === 'same-owner' && (typeof c.ownerId !== 'string' || !c.ownerId)) {
    throw new Error(`Missing ownerId on same-owner condition for ${c.key}.`);
  }
  if (c.status && !CONDITION_STATUSES.includes(c.status)) {
    throw new Error(`Invalid condition status: ${c.status}`);
  }
  if (c.occurrenceId !== undefined && c.occurrenceId !== null && typeof c.occurrenceId !== 'string') {
    throw new Error('Invalid occurrenceId on stored condition.');
  }
}
