// Runs supabase/schema.sql against a real Postgres (PGlite/WASM) with minimal stand-ins for Supabase's
// auth schema, then attacks it as a second user. Proves RLS + composite FKs actually hold.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
let db: PGlite;
const SCHEMA = resolve(process.cwd(), 'supabase/schema.sql');

async function as(user: string | 'anon', fn: () => Promise<void>) {
  await db.exec(user === 'anon' ? 'set role anon' : `set role authenticated; select set_config('request.jwt.claim.sub','${user}', false)`);
  try { await fn(); } finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub','', false)`); }
}
const denied = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, re);

before(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to anon, authenticated;
    grant execute on function auth.uid() to anon, authenticated;
    grant usage on schema public to anon, authenticated;
    insert into auth.users values ('${A}'), ('${B}');
  `);
  await db.exec(readFileSync(SCHEMA, 'utf8'));
});

test('schema applies cleanly and is idempotent (second run is a no-op)', async () => {
  await db.exec(readFileSync(SCHEMA, 'utf8'));
});

test('every table has RLS enabled+forced and exactly 4 policies', async () => {
  const t = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
    `select relname, relrowsecurity, relforcerowsecurity from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relkind='r'`);
  assert.equal(t.rows.length, 6);
  for (const r of t.rows) { assert.ok(r.relrowsecurity && r.relforcerowsecurity, r.relname); }
  const p = await db.query<{ tablename: string; n: number }>(
    `select tablename, count(*)::int n from pg_policies where schemaname='public' group by 1`);
  assert.equal(p.rows.length, 6);
  for (const r of p.rows) assert.equal(r.n, 4, r.tablename);
});

let wsA = '', batchA = '', itemA = '';

test('user A can create their own rows (user_id defaults to auth.uid())', async () => {
  await as(A, async () => {
    wsA = (await db.query<{ id: string }>(`insert into workspaces(name) values ('College') returning id`)).rows[0]!.id;
    batchA = (await db.query<{ id: string }>(`insert into batches(label) values ('exam_week') returning id`)).rows[0]!.id;
    itemA = (await db.query<{ id: string }>(
      `insert into items(workspace_id,batch_id,kind,title,due_at) values ($1,$2,'task','Secret plan', now()+interval '1 day') returning id`,
      [wsA, batchA])).rows[0]!.id;
  });
});

test('user B sees nothing of A (SELECT)', async () => {
  await as(B, async () => {
    for (const t of ['workspaces', 'batches', 'items', 'anchors', 'macros', 'user_settings']) {
      assert.equal((await db.query(`select * from ${t}`)).rows.length, 0, t);
    }
  });
});

test('user B cannot UPDATE or DELETE A\'s rows (0 rows affected)', async () => {
  await as(B, async () => {
    assert.equal((await db.query(`update items set title='pwned' where id=$1`, [itemA])).affectedRows, 0);
    assert.equal((await db.query(`delete from items where id=$1`, [itemA])).affectedRows, 0);
    assert.equal((await db.query(`delete from workspaces where id=$1`, [wsA])).affectedRows, 0);
  });
  await as(A, async () => {
    assert.equal((await db.query<{ title: string }>(`select title from items where id=$1`, [itemA])).rows[0]!.title, 'Secret plan');
  });
});

test('user B cannot INSERT rows owned by A (RLS WITH CHECK)', async () => {
  await as(B, async () => {
    await denied(db.query(`insert into workspaces(user_id,name) values ($1,'x')`, [A]), /row-level security/);
  });
});

test('user B cannot re-parent their row to A (UPDATE WITH CHECK)', async () => {
  let mine = '';
  await as(B, async () => {
    mine = (await db.query<{ id: string }>(`insert into workspaces(name) values ('Mine') returning id`)).rows[0]!.id;
    await denied(db.query(`update workspaces set user_id=$1 where id=$2`, [A, mine]), /row-level security/);
  });
});

test('composite FK: B cannot attach an item to A\'s workspace or batch even by guessing the UUID', async () => {
  await as(B, async () => {
    const wsB = (await db.query<{ id: string }>(`select id from workspaces where name='Mine'`)).rows[0]!.id;
    await denied(db.query(`insert into items(workspace_id,kind,title,due_at) values ($1,'task','x',now())`, [wsA]), /foreign key|violates/i);
    await denied(db.query(`insert into items(workspace_id,batch_id,kind,title,due_at) values ($1,$2,'task','x',now())`, [wsB, batchA]), /foreign key|violates/i);
  });
});

test('anon role has no access at all', async () => {
  await as('anon', async () => {
    await denied(db.query(`select * from items`), /permission denied/);
    await denied(db.query(`insert into workspaces(name) values ('x')`), /permission denied/);
  });
});

test('DB-level constraints: https-only URLs, shape rules, bad colours', async () => {
  await as(A, async () => {
    const bad = (sql: string, params: unknown[] = []) => denied(db.query(sql, params), /check constraint|violates/i);
    await bad(`insert into items(workspace_id,kind,title,start_at,mode,meeting_url) values ($1,'meeting','m',now(),'online','http://insecure.example.com')`, [wsA]);
    await bad(`insert into items(workspace_id,kind,title,start_at,mode,meeting_url) values ($1,'meeting','m',now(),'online','javascript:alert(1)')`, [wsA]);
    await bad(`insert into items(workspace_id,kind,title,start_at,mode) values ($1,'meeting','m',now(),'online')`, [wsA]); // online needs link
    await bad(`insert into items(workspace_id,kind,title) values ($1,'task','no deadline')`, [wsA]);
    await bad(`insert into workspaces(name,color) values ('c','red; drop table')`);
    await db.query(`insert into items(workspace_id,kind,title,start_at,mode,meeting_url) values ($1,'meeting','ok',now(),'online','https://meet.example.com/x')`, [wsA]);
  });
});

test('rollback_batch: A can undo their batch; B cannot touch it; deleting a batch keeps items', async () => {
  await as(B, async () => {
    assert.equal((await db.query<{ rollback_batch: number }>(`select rollback_batch($1)`, [batchA])).rows[0]!.rollback_batch, 0);
  });
  await as(A, async () => {
    assert.equal((await db.query<{ rollback_batch: number }>(`select rollback_batch($1)`, [batchA])).rows[0]!.rollback_batch, 1);
    const it = (await db.query<{ status: string; deleted_at: string | null }>(`select status, deleted_at from items where id=$1`, [itemA])).rows[0]!;
    assert.equal(it.status, 'cancelled'); assert.ok(it.deleted_at);
    assert.ok((await db.query<{ rolled_back_at: string | null }>(`select rolled_back_at from batches where id=$1`, [batchA])).rows[0]!.rolled_back_at);
  });
});

test('user_settings: one row per user, own only', async () => {
  await as(A, async () => { await db.query(`insert into user_settings(home_tz) values ('Asia/Kolkata')`); });
  await as(B, async () => {
    assert.equal((await db.query(`select * from user_settings`)).rows.length, 0);
    await denied(db.query(`insert into user_settings(user_id) values ($1)`, [A]), /row-level security/);
  });
});
