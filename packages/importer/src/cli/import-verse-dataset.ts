/**
 * Imports a validated, PRIVATE full-verse translation dataset as an independent content source.
 *   npm run import:verse-dataset -- <source-definition.json> <dataset.json>                 → validation only (no DB)
 *   npm run import:verse-dataset -- <def> <dataset> --dry-run-db                              → full import inside a transaction, then ROLLBACK
 *   npm run import:verse-dataset -- <def> <dataset> --commit [--tester <email>]... [--tester-id <uuid>]...            → commit (requires owner approval)
 * Never changes country defaults. --tester adds an account to the allow-list of a restricted source.
 * Never prints credentials.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import pg from 'pg';
import { loadDotEnv, requireEnv } from '@instantreels/core/node';
import { importVerseDataset, validateVerseDataset, verifyImportedSource, type DatasetVerse, type VerseSourceDefinition } from '../verse-dataset.ts';

loadDotEnv();
const args = process.argv.slice(2);
const [defFile, dataFile] = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--tester' && args[i - 1] !== '--tester-id');
const commit = args.includes('--commit');
const dryDb = args.includes('--dry-run-db');
const testers = args.flatMap((a, i) => (a === '--tester' && args[i + 1] ? [args[i + 1]!] : []));
// --tester-id <auth user uuid>: allow-list an account without handling its email
const testerIds = args.flatMap((a, i) => (a === '--tester-id' && args[i + 1] ? [args[i + 1]!] : []));
if (!defFile || !dataFile) throw new Error('usage: import:verse-dataset -- <definition.json> <dataset.json> [--dry-run-db | --commit] [--tester email]');

const def = JSON.parse(readFileSync(defFile, 'utf8')) as VerseSourceDefinition;
const raw = readFileSync(dataFile);
const rows = (JSON.parse(raw.toString('utf8')) as DatasetVerse[]).map((r) => ({ surah: r.surah, verse: r.verse, text: r.text, text_sha256: r.text_sha256, validation_status: r.validation_status }));
const sha = createHash('sha256').update(raw).digest('hex');
const problems = validateVerseDataset(rows);
const status: Record<string, number> = {};
for (const r of rows) status[r.validation_status] = (status[r.validation_status] ?? 0) + 1;
console.log(`${def.sourceKey}: ${rows.length} verses, ${new Set(rows.map((r) => r.surah)).size} surahs, status ${JSON.stringify(status)}, dataset sha256 ${sha.slice(0, 12)}…`);
console.log(`validation: ${problems.length ? `${problems.length} problem(s)` : 'OK'}`);
for (const p of problems.slice(0, 20)) console.log(`  - ${p}`);
if (problems.length) process.exit(1);
if (!commit && !dryDb) {
  console.log('validation only — nothing written (use --dry-run-db for a rolled-back database run)');
  process.exit(0);
}

const c = new pg.Client({ connectionString: requireEnv('SUPABASE_DB_URL'), ssl: { rejectUnauthorized: false }, statement_timeout: 120000 });
await c.connect();
try {
  await c.query('begin');
  const q = ((sql: string, params?: unknown[]) => c.query(sql, params)) as Parameters<typeof importVerseDataset>[0];
  const res = await importVerseDataset(q, def, rows, { name: basename(dataFile), sha256: sha, stats: { verses: rows.length, status } });
  console.log(res.message);
  const back = await verifyImportedSource(q, def.sourceKey, rows);
  console.log(`read-back: ${back.length ? `${back.length} problem(s): ${back.slice(0, 5).join('; ')}` : 'all verses byte-identical'}`);
  const defaults = await c.query(`select code, translation_source_id from public.country_profiles order by code`);
  console.log(`country defaults unchanged: ${defaults.rows.map((r) => `${r.code}=${r.translation_source_id}`).join(' ')}`);
  for (const email of testers) {
    const u = await c.query<{ id: string }>('select id from auth.users where lower(email) = lower($1)', [email]);
    if (!u.rows[0]) throw new Error(`tester account not found: ${email}`);
    await c.query(`insert into public.content_source_testers (source_id, user_id, note) values ($1, $2, 'local testing — rights not confirmed') on conflict do nothing`, [res.sourceId, u.rows[0].id]);
    console.log(`tester allow-listed: ${email}`);
  }
  for (const id of testerIds) {
    const u = await c.query<{ id: string }>('select id from auth.users where id = $1', [id]);
    if (!u.rows[0]) throw new Error(`tester account not found: ${id.slice(0, 8)}…`);
    await c.query(`insert into public.content_source_testers (source_id, user_id, note) values ($1, $2, 'owner testing — rights not confirmed') on conflict do nothing`, [res.sourceId, id]);
    console.log(`tester allow-listed: account ${id.slice(0, 8)}…`);
  }
  if (back.length) throw new Error('read-back failed');
  if (commit) {
    await c.query('commit');
    console.log('COMMITTED');
  } else {
    await c.query('rollback');
    console.log('dry run — transaction rolled back, nothing kept');
  }
} catch (e) {
  await c.query('rollback').catch(() => undefined);
  throw e;
} finally {
  await c.end();
}
