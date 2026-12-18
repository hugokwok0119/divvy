import { describe, it, expect } from 'vitest';
import { findMatchingTransaction } from '../src/components/ReviewQueue';
import { matchCycleLabel } from '../src/components/ledger';
import type { Cycle, QueueItem, Transaction } from '../src/types';

const queueItem = (overrides: Partial<QueueItem> = {}): QueueItem => ({
  hasBeenApproved: false, lastEditedAt: null, parentExpenseId: null,
  expenseId: 'expense-test', revision: 1, editedByMemberId: null, editedByName: null, sourceFileId: null, sourceFileName: null, reviewNote: null, splitRuleJson: null, updatedAt: 0,
  id: 'q1', date: '2024-06-09', store: 'Uber', amountCents: 586, category: null,
  payerId: null, cardId: null, splitType: null, isDuplicate: 1, source: 'csv',
  ...overrides,
});

const tx = (overrides: Partial<Transaction> = {}): Transaction => ({
  hasBeenApproved: true, lastEditedAt: null, parentExpenseId: null,
  expenseId: 'expense-approved', revision: 1, editedByMemberId: null, editedByName: null, sourceFileId: null, sourceFileName: null, reviewNote: null, source: 'manual',
  id: 't1', cycleId: null, date: '2024-06-09', store: 'Uber', amountCents: 586,
  category: 'Transport', payerId: 'm1', cardId: null, cardNameSnapshot: null,
  splitType: 'equal', splitRuleJson: null, splitSharesJson: '{}', isStarred: 0,
  favoriteName: null, updatedAt: 0,
  ...overrides,
});

describe('findMatchingTransaction', () => {
  it('excludes the same logical expense after returning to Pending', () => {
    expect(findMatchingTransaction(queueItem(), [tx({ expenseId: 'expense-test' })])).toBeNull();
  });
  it('finds a transaction with the same amount, normalized merchant, and nearby date', () => {
    const match = findMatchingTransaction(queueItem(), [tx()]);
    expect(match?.id).toBe('t1');
  });

  it('matches merchant names that differ only by case and punctuation', () => {
    const match = findMatchingTransaction(queueItem({ store: 'UBER *TRIP' }), [tx({ store: 'Uber Trip' })]);
    expect(match?.id).toBe('t1');
  });

  it('returns null when the amount differs', () => {
    expect(findMatchingTransaction(queueItem({ amountCents: 100 }), [tx()])).toBeNull();
  });

  it('returns null when the merchant differs', () => {
    expect(findMatchingTransaction(queueItem({ store: 'Lyft' }), [tx()])).toBeNull();
  });

  it('returns null when the date is outside the matching window', () => {
    expect(findMatchingTransaction(queueItem({ date: '2024-01-01' }), [tx()])).toBeNull();
  });

  it('returns null when the item names a payer that disagrees with the transaction', () => {
    expect(findMatchingTransaction(queueItem({ payerId: 'm2' }), [tx({ payerId: 'm1' })])).toBeNull();
  });

  it('still matches when the item has no payer set', () => {
    expect(findMatchingTransaction(queueItem({ payerId: null }), [tx({ payerId: 'm1' })])?.id).toBe('t1');
  });

  it('returns null when the queue item has no amount or date', () => {
    expect(findMatchingTransaction(queueItem({ amountCents: null }), [tx()])).toBeNull();
    expect(findMatchingTransaction(queueItem({ date: null }), [tx()])).toBeNull();
  });
});

describe('findMatchingTransaction follows the server rule', () => {
  it('matches an expense with no card when the Pending row names one', () => {
    expect(findMatchingTransaction(queueItem({ cardId: 'c1' }), [tx({ cardId: null })])?.id).toBe('t1');
  });

  it('matches a Pending row with a payer against an expense with a different card left unset', () => {
    expect(findMatchingTransaction(queueItem({ payerId: 'm1', cardId: null }), [tx({ cardId: 'c2' })])?.id).toBe('t1');
  });
});

describe('matchCycleLabel', () => {
  const cycle = (overrides: Partial<Cycle> = {}): Cycle => ({
    id: 'cy1', status: 'closed', settlementJson: null, closedByMemberId: null, closedByName: null,
    closingSnapshotJson: null, closedAt: new Date(2026, 9, 31, 12).getTime(), settledAt: null, name: null, ...overrides,
  });

  it('says nothing for an expense in the open cycle', () => {
    expect(matchCycleLabel(tx(), [cycle()])).toBeNull();
  });

  it('names a renamed cycle with its status', () => {
    expect(matchCycleLabel(tx({ cycleId: 'cy1' }), [cycle({ name: 'October', status: 'settled' })])).toBe('October (settled)');
  });

  it('falls back to the closed date for an unnamed cycle', () => {
    expect(matchCycleLabel(tx({ cycleId: 'cy1' }), [cycle()])).toBe('the cycle closed 2026-10-31 (closed)');
  });

  it('still marks the match as closed when the cycle is unknown', () => {
    expect(matchCycleLabel(tx({ cycleId: 'gone' }), [])).toBe('a closed cycle');
  });
});
