import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { households, householdMembers, cards } from '../../worker/db/schema';
import { ScopedRepository } from '../../worker/lib/scope';

const db = () => drizzle(env.DB);
const repo = () => new ScopedRepository(db(), 'h1', { memberId: 'm1', displayName: 'Sam' });
const STALE = 'Some expenses changed. Review and approve again.';
const splitRule = { percentages: { m1: 60, m2: 40 } };

const queued = (id: string) => ({
  id, date: '2026-11-02', store: 'Bramblewick Grocer', amountCents: 4210,
  category: 'Groceries', payerId: 'm1', cardId: 'c1', splitType: 'custom', splitRule,
  source: 'csv' as const, sourceFileId: 'upload-1', sourceFileName: 'sample-statement.csv',
});
const input = (id: string) => ({
  id, date: '2026-11-02', store: 'Bramblewick Grocer', amountCents: 4210,
  category: 'Groceries', payerId: 'm1', cardId: 'c1', splitType: 'custom' as const, splitRule,
});
const item = (n: number, revision = 1) => ({ queueId: `q${n}`, transactionId: `t${n}`, input: input(`t${n}`), revision });
const approvedEvents = async () => (await env.DB.prepare(
  "SELECT source_row_id, target_row_id FROM expense_history WHERE event_type = 'approved' ORDER BY source_row_id",
).all()).results;

beforeEach(async () => {
  for (const table of ['expense_history', 'transactions', 'queue_items', 'cycles', 'category_preferences', 'cards', 'household_members', 'households']) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
  await db().insert(households).values({ id: 'h1', name: 'Ours', createdAt: 0 });
  await db().insert(householdMembers).values([
    { id: 'm1', householdId: 'h1', displayName: 'Sam', createdAt: 0, sortOrder: 0 },
    { id: 'm2', householdId: 'h1', displayName: 'Hugo', createdAt: 0, sortOrder: 1 },
  ]);
  await db().insert(cards).values({ id: 'c1', householdId: 'h1', memberId: 'm1', name: 'Everyday Card' });
  for (const id of ['q1', 'q2', 'q3']) await repo().insertQueueItem(queued(id));
});

describe('confirmQueueItems', () => {
  it('approves every row in one call', async () => {
    const saved = await repo().confirmQueueItems([item(1), item(2), item(3)]);
    expect(saved.map(row => row.id)).toEqual(['t1', 't2', 't3']);
    expect(await repo().queueItems()).toHaveLength(0);
    expect(await repo().activeTransactions()).toHaveLength(3);
    expect(await approvedEvents()).toEqual([
      { source_row_id: 'q1', target_row_id: 't1' },
      { source_row_id: 'q2', target_row_id: 't2' },
      { source_row_id: 'q3', target_row_id: 't3' },
    ]);
  });

  it('matches a single approve', async () => {
    const single = await repo().confirmQueueItem('q1', 't1', input('t1'), 1);
    const [bulk] = await repo().confirmQueueItems([item(2)]);
    for (const key of ['splitSharesJson', 'splitRuleJson', 'cardNameSnapshot', 'category', 'source', 'sourceFileName', 'hasBeenApproved'] as const) {
      expect(bulk[key]).toEqual(single[key]);
    }
  });

  it('stale row approves nothing', async () => {
    await repo().updateQueueItem('q2', { store: 'Edited' }, 1);
    await expect(repo().confirmQueueItems([item(1), item(2), item(3)])).rejects.toMatchObject({ status: 409, message: STALE });
    expect(await repo().queueItems()).toHaveLength(3);
    expect(await repo().activeTransactions()).toHaveLength(0);
    expect(await approvedEvents()).toEqual([]);
  });

  it('foreign row approves nothing', async () => {
    await db().insert(households).values({ id: 'h2', name: 'Theirs', createdAt: 0 });
    await new ScopedRepository(db(), 'h2').insertQueueItem({ ...queued('qx'), payerId: null, cardId: null });
    const foreign = { queueId: 'qx', transactionId: 'tx', input: input('tx'), revision: 1 };
    await expect(repo().confirmQueueItems([item(1), foreign])).rejects.toMatchObject({ status: 409, message: STALE });
    expect((await repo().queueItems()).map(row => row.id)).toContain('q1');
    expect(await repo().activeTransactions()).toHaveLength(0);
  });

  it('retry returns the same transactions', async () => {
    const items = [item(1), item(2), item(3)];
    const first = await repo().confirmQueueItems(items);
    const second = await repo().confirmQueueItems(items);
    expect(second.map(({ id, revision }) => ({ id, revision }))).toEqual(first.map(({ id, revision }) => ({ id, revision })));
    expect(await repo().activeTransactions()).toHaveLength(3);
    expect(await approvedEvents()).toHaveLength(3);
  });

  it('overlapping retry returns the same transactions', async () => {
    const items = [item(1), item(2), item(3)];
    // Both requests read before either batch runs, so the second loses the guard and must re-check.
    const [first, second] = await Promise.all([repo().confirmQueueItems(items), repo().confirmQueueItems(items)]);
    expect(second.map(({ id, revision }) => ({ id, revision }))).toEqual(first.map(({ id, revision }) => ({ id, revision })));
    expect(await approvedEvents()).toHaveLength(3);
  });

  it('partial retry is refused', async () => {
    await repo().confirmQueueItem('q1', 't1', input('t1'), 1);
    await expect(repo().confirmQueueItems([item(1), item(2)])).rejects.toMatchObject({ status: 409, message: STALE });
    expect((await repo().queueItems()).map(row => row.id)).toContain('q2');
    expect(await repo().activeTransactions()).toHaveLength(1);
  });

  it('re-approval keeps the baseline', async () => {
    const approved = await repo().confirmQueueItem('q1', 't1', { ...input('t1'), isStarred: true, favoriteName: 'Weekly' }, 1);
    const returned = await repo().returnToPending('t1', approved.revision);
    await repo().upsertCard({ id: 'c1', memberId: 'm1', name: 'Renamed' });
    const [again] = await repo().confirmQueueItems([{ queueId: returned.id, transactionId: 't9', input: input('t9'), revision: returned.revision }]);
    expect(again).toMatchObject({ cardNameSnapshot: 'Everyday Card', isStarred: 1, favoriteName: 'Weekly' });
  });
});
