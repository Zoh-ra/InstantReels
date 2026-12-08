/**
 * Read-only live check of restricted-source access (RLS), in a transaction that is rolled back.
 * Simulates the "authenticated" role with a given auth.uid(): an allow-listed tester, an unknown
 * account and the anon role. Prints counts only.
 *   npx tsx scripts/db/check-source-access-live.ts <source_key>
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { loadDotEnv, requireEnv } from '@instantreels/core/node';

loadDotEnv();
const key = process.argv[2] ?? 'ssfu:sv.wennerstrom-2023';
const c = new pg.Client({ connectionString: requireEnv('SUPABASE_DB_URL'), ssl: { rejectUnauthorized: false } });
await c.connect();
let bad = 0;
const check = (ok: boolean, label: string) => {
  if (!ok) bad++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
};
try {
  await c.query('begin');
  const src = (await c.query(`select id, availability from public.content_sources where source_key = $1`, [key])).rows[0];
  if (!src) throw new Error('source not found');
  check(src.availability === 'restricted', `source availability = ${src.availability}`);
  const testers = (await c.query<{ user_id: string }>(`select user_id from public.content_source_testers where source_id = $1`, [src.id])).rows;
  console.log(`allow-listed accounts: ${testers.length}`);
  const as = async (role: 'authenticated' | 'anon', uid: string | null) => {
    await c.query('savepoint s');
    await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(uid ? { sub: uid, role } : { role })]);
    await c.query(`set local role ${role}`);
    try {
      const n = (await c.query(`select count(*)::int n from public.verse_translations where source_id = $1`, [src.id])).rows[0].n as number;
      const bern = (await c.query(`select count(*)::int n from public.verse_translations v join public.content_sources s on s.id = v.source_id where s.source_key = 'tanzil:sv.bernstrom'`)).rows[0].n as number;
      const opt = (await c.query(`select usable from public.verse_translation_options where source_key = $1`, [key])).rows[0]?.usable ?? null;
      return { n, bern, opt, err: null as string | null };
    } catch (e) {
      return { n: -1, bern: -1, opt: null, err: (e as Error).message };
    } finally {
      await c.query('rollback to savepoint s');
    }
  };
  for (const t of testers) {
    const r = await as('authenticated', t.user_id);
    check(r.n === 6236 && r.opt === true, `allow-listed account ${t.user_id.slice(0, 8)}… reads ${r.n} verses, usable=${r.opt}`);
  }
  const other = await as('authenticated', randomUUID());
  check(other.n === 0 && other.opt === false, `other signed-in account reads ${other.n} verses, usable=${other.opt}`);
  check(other.bern === 6236, `other signed-in account still reads Bernström (${other.bern})`);
  const anon = await as('anon', null);
  check(anon.n <= 0, `anon reads no verse (${anon.err ? 'permission denied' : anon.n})`);
  // a non-tester cannot add itself to the allow-list
  await c.query('savepoint w');
  await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: randomUUID(), role: 'authenticated' })]);
  await c.query('set local role authenticated');
  const ins = await c.query(`insert into public.content_source_testers (source_id, user_id) values ($1, auth.uid())`, [src.id]).then(() => 'inserted', (e: Error) => e.message);
  await c.query('rollback to savepoint w');
  check(ins !== 'inserted', `signed-in user cannot self-allow-list (${ins === 'inserted' ? 'inserted!' : 'refused'})`);
} finally {
  await c.query('rollback').catch(() => undefined);
  await c.end();
}
console.log(bad ? `${bad} failure(s)` : 'restriction enforced by the database');
process.exit(bad ? 1 : 0);
