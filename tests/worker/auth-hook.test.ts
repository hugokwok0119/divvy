import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { handleOAuthUserInfo } from 'better-auth/oauth2';
import { createAuth } from '../../worker/auth';
import type { Env } from '../../worker/index';
import { households, householdMembers } from '../../worker/db/schema';

// Drives `handleOAuthUserInfo`, the call Better Auth's Google callback makes to create the
// user, account and session. This proves the `databaseHooks.user.create.before` gate in
// worker/auth.ts actually stops the user row from being written, not just that
// resolveSignIn() returns the right boolean in isolation. It takes already-resolved
// user info, so no OAuth provider or token exchange is mocked.
const testEnv = { ...env, OWNER_EMAIL: 'owner@example.com' } as unknown as Env;

const signInWithGoogle = async (name: string, email: string) => {
  const context = await createAuth(testEnv).$context;
  const c = {
    context,
    request: new Request('http://localhost/api/auth/callback/google'),
  } as unknown as Parameters<typeof handleOAuthUserInfo>[0];
  return handleOAuthUserInfo(c, {
    userInfo: { id: `g-${email}`, name, email, emailVerified: true },
    account: { providerId: 'google', accountId: `g-${email}` },
  });
};

const userCount = async () => {
  const row = await env.DB.prepare('SELECT COUNT(*) as c FROM user').first<{ c: number }>();
  return row?.c ?? 0;
};

const sessionCount = async () => {
  const row = await env.DB.prepare('SELECT COUNT(*) as c FROM session').first<{ c: number }>();
  return row?.c ?? 0;
};

beforeEach(async () => {
  await env.DB.exec('DELETE FROM session');
  await env.DB.exec('DELETE FROM account');
  await env.DB.exec('DELETE FROM user');
  await env.DB.exec('DELETE FROM household_members');
  await env.DB.exec('DELETE FROM households');
});

describe('databaseHooks gate on real Better Auth signup', () => {
  it('refuses a non-owner address before any household exists, and creates no user row', async () => {
    const result = await signInWithGoogle('Stranger', 'stranger@example.com');

    expect(result.error).toBeTruthy();
    expect(await userCount()).toBe(0);
    expect(await sessionCount()).toBe(0);
  });

  it('allows the owner address to bootstrap and creates the user row', async () => {
    const result = await signInWithGoogle('Owner', 'owner@example.com');

    expect(result.error).toBeNull();
    expect(await userCount()).toBe(1);
    expect(await sessionCount()).toBe(1);
  });

  it('links the owner address to the pre-seeded owner member', async () => {
    const db = drizzle(env.DB);
    await db.insert(households).values({
      id: 'h1',
      name: 'Divvy',
      createdAt: 0,
      allowedEmailsJson: '[]',
    });
    await db.insert(householdMembers).values({
      id: 'owner-member',
      householdId: 'h1',
      displayName: 'Owner',
      role: 'owner',
      createdAt: 0,
      userId: null,
    });

    const result = await signInWithGoogle('Owner', 'owner@example.com');

    const row = await env.DB.prepare('SELECT user_id FROM household_members WHERE id = ?')
      .bind('owner-member')
      .first<{ user_id: string | null }>();
    expect(row?.user_id).toBeTruthy();
    expect(row?.user_id).toBe(result.data?.user.id);
  });

  it('links a fresh signup to its pre-seeded member slot through the real after hook', async () => {
    const db = drizzle(env.DB);
    await db.insert(households).values({
      id: 'h1',
      name: 'Divvy',
      createdAt: 0,
      allowedEmailsJson: JSON.stringify([{ email: 'sam@example.com', memberId: 'm1' }]),
    });
    await db.insert(householdMembers).values({
      id: 'm1',
      householdId: 'h1',
      displayName: 'Sam',
      createdAt: 0,
      userId: null,
    });

    const result = await signInWithGoogle('Sam', 'sam@example.com');

    const row = await env.DB.prepare('SELECT user_id FROM household_members WHERE id = ?')
      .bind('m1')
      .first<{ user_id: string | null }>();
    expect(row?.user_id).toBeTruthy();
    expect(row?.user_id).toBe(result.data?.user.id);
  });

  // Traces the state left behind when the `after` hook's linkUserToMember throws
  // (member already linked — e.g. a relink race). See the comment on the `after`
  // hook in worker/auth.ts for what this means for the caller.
  it('a relink attempt in the after hook fails sign-in but leaves the user row committed', async () => {
    const db = drizzle(env.DB);
    await db.insert(households).values({
      id: 'h1',
      name: 'Divvy',
      createdAt: 0,
      allowedEmailsJson: JSON.stringify([{ email: 'sam@example.com', memberId: 'm1' }]),
    });
    await db.insert(householdMembers).values({
      id: 'm1',
      householdId: 'h1',
      displayName: 'Sam',
      createdAt: 0,
      userId: 'already-linked-user',
    });

    // The before hook allows this: sam@example.com is on the allowlist. The
    // after hook's linkUserToMember is what fails, because m1 is already linked.
    const result = await signInWithGoogle('Sam', 'sam@example.com');

    // Sign-in visibly failed: handleOAuthUserInfo returns an error, not a
    // session, and no row lands in `session`.
    expect(result.data).toBeNull();
    expect(result.error).toBeTruthy();
    expect(await sessionCount()).toBe(0);

    // But the user/account rows were already committed by the time the after
    // hook ran (it's a post-transaction-commit hook — see worker/auth.ts), so
    // they are not rolled back: one orphaned, unlinked user row is left behind.
    expect(await userCount()).toBe(1);
  });
});

describe('Better Auth schema check', () => {
  it('finds every table and column Better Auth needs in the migrations', async () => {
    const { explicitSchemaCheck } = await createAuth(testEnv).$context;

    expect(explicitSchemaCheck).toBeTypeOf('function');
    await explicitSchemaCheck?.();
  });

  it('does not read the schema again on every request', async () => {
    const statements: string[] = [];
    const DB = new Proxy(env.DB, {
      get(db, key) {
        if (key === 'prepare') return (sql: string) => (statements.push(sql), db.prepare(sql));
        const value = Reflect.get(db, key);
        return typeof value === 'function' ? value.bind(db) : value;
      },
    });

    await createAuth({ ...testEnv, DB }).api.getSession({
      headers: new Headers({ cookie: 'better-auth.session_token=none' }),
    });

    expect(statements.filter((sql) => /pragma|sqlite_master/i.test(sql))).toEqual([]);
  });
});
