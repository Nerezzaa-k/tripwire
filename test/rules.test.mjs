import test from 'node:test';
import assert from 'node:assert/strict';
import { check, describe, isCancelled, isValidDate, normalizeDate, validateCondition } from '../src/rules.js';

test('isValidDate and normalizeDate reject invalid dates, sub-1000 years, and trailing garbage', () => {
  assert.equal(isValidDate('2026-12-22'), true);
  assert.equal(isValidDate('2024-02-29'), true);
  assert.equal(isValidDate('2026-02-29'), false);
  assert.equal(isValidDate('2026-02-30'), false);
  assert.equal(isValidDate('0099-01-01'), false);
  assert.equal(normalizeDate('2026-12-22T14:30:00.000Z'), '2026-12-22');
  assert.equal(normalizeDate('2026-12-22foo'), null);
  assert.equal(normalizeDate(''), null);
});

test('describe formats all four condition types', () => {
  assert.equal(describe({ type: 'done-by', key: 'KAN-2', date: '2026-12-31' }), 'KAN-2 is done by 2026-12-31');
  assert.equal(describe({ type: 'not-cancelled', key: 'KAN-3' }), 'KAN-3 is not cancelled');
  assert.equal(describe({ type: 'due-not-after', key: 'KAN-4', date: '2026-12-25' }), 'KAN-4 is due no later than 2026-12-25');
  assert.equal(describe({ type: 'same-owner', key: 'KAN-5', ownerName: 'Ada' }), 'KAN-5 stays with Ada');
});

test('done-by catches overdue, late completion via resolutiondate, cancelled, and missing issues', () => {
  const cond = { type: 'done-by', key: 'KAN-2', date: '2026-12-20' };
  const open = { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } };
  const doneOnTime = { status: { name: 'Done', statusCategory: { key: 'done' } }, resolutiondate: '2026-12-19T12:00:00Z' };
  const doneLate = { status: { name: 'Done', statusCategory: { key: 'done' } }, resolutiondate: '2026-12-22T09:00:00Z' };
  const cancelled = { status: { name: 'Cancelled', statusCategory: { key: 'done' } } };

  assert.equal(check(cond, open, '2026-12-20'), null);
  assert.deepEqual(check(cond, open, '2026-12-21'), {
    failureKey: 'overdue:2026-12-20',
    message: 'KAN-2 was not done by 2026-12-20',
  });
  assert.equal(check(cond, doneOnTime, '2026-12-25'), null);
  assert.deepEqual(check(cond, doneLate, '2026-12-25'), {
    failureKey: 'late-completion:2026-12-22',
    message: 'KAN-2 was completed on 2026-12-22, after 2026-12-20',
  });
  assert.equal(check(cond, cancelled, '2026-12-10').failureKey, 'cancelled');
  assert.equal(check(cond, null, '2026-12-10').failureKey, 'missing');
});

test('not-cancelled handles curly apostrophes and avoids false positives like Not Cancelled', () => {
  const cond = { type: 'not-cancelled', key: 'KAN-3' };

  assert.equal(isCancelled({ status: { name: 'Not Cancelled' } }), false);
  assert.equal(isCancelled({ status: { name: 'Won\u2019t Do' } }), true);
  assert.equal(isCancelled({ status: { name: 'Done' }, resolution: { name: 'Declined' } }), true);
  assert.equal(check(cond, { status: { name: 'Won\u2019t Do' } }, '2026-12-22').failureKey, 'cancelled');
  assert.equal(check(cond, null, '2026-12-22').failureKey, 'missing');
});

test('due-not-after handles due dates, removed due dates, done issues, and missing issues', () => {
  const cond = { type: 'due-not-after', key: 'KAN-4', date: '2026-12-20' };
  const open = (duedate) => ({ status: { name: 'To Do', statusCategory: { key: 'new' } }, duedate });
  const doneLate = { status: { name: 'Done', statusCategory: { key: 'done' } }, duedate: '2026-12-30' };

  assert.equal(check(cond, open(null), '2026-12-22'), null);
  assert.equal(check(cond, open('2026-12-15'), '2026-12-22'), null);
  assert.equal(check(cond, open('2026-12-20'), '2026-12-22'), null);
  assert.deepEqual(check(cond, open('2026-12-25'), '2026-12-22'), {
    failureKey: 'due-after:2026-12-25',
    message: 'KAN-4 is now due 2026-12-25, later than 2026-12-20',
  });
  assert.equal(check(cond, doneLate, '2026-12-22'), null);
  assert.equal(check(cond, null, '2026-12-22').failureKey, 'missing');
});

test('same-owner uses accountId for failureKey and tolerates displayName changes', () => {
  const cond = { type: 'same-owner', key: 'KAN-5', ownerId: 'acc-1', ownerName: 'Ada Lovelace' };

  assert.equal(check(cond, { assignee: { accountId: 'acc-1', displayName: 'Ada L.' } }, '2026-12-22'), null);
  assert.deepEqual(
    check(cond, { assignee: { accountId: 'acc-2', displayName: 'Grace Hopper' } }, '2026-12-22'),
    { failureKey: 'owner:acc-2', message: 'KAN-5 moved from Ada Lovelace to Grace Hopper' },
  );
  assert.deepEqual(
    check(cond, { assignee: null }, '2026-12-22'),
    { failureKey: 'owner:unassigned', message: 'KAN-5 moved from Ada Lovelace to unassigned' },
  );
});

test('validateCondition rejects malformed condition objects', () => {
  assert.throws(() => validateCondition(null));
  assert.throws(() => validateCondition({ id: '1', type: 'unknown', key: 'KAN-2' }));
  assert.throws(() => validateCondition({ id: '1', type: 'done-by', key: 'bad', date: '2026-12-20' }));
  assert.throws(() => validateCondition({ id: '1', type: 'done-by', key: 'KAN-2', date: '2026-02-30' }));
  assert.throws(() => validateCondition({ id: '1', type: 'same-owner', key: 'KAN-2' }));
});
