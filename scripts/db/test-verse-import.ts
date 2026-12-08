/**
 * Integration test of the verse-dataset import on an in-memory Postgres (PGlite) with all migrations:
 * import, byte-exact read-back, idempotent re-run, country defaults untouched, restricted access.
 * Nothing touches the real Supabase project.
 *   npx tsx scripts/db/test-verse-import.ts <source-definition.json> <dataset.json>
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { HAFS_VERSE_COUNTS, importVerseDataset, verifyImportedSource, type DatasetVerse, type VerseSourceDefinition } from '@instantreels/importer';

const [defFile, dataFile] = process.argv.slice(2);
if (!defFile || !dataFile) throw new Error('usage: test-verse-import <definition.json> <dataset.json>');
const def = JSON.parse(readFileSync(defFile, 'utf8')) as VerseSourceDefinition;
const raw = readFileSync(dataFile);
const rows = JSON.parse(raw.toString('utf8')) as DatasetVerse[];
const sha = createHash('sha256').update(raw).digest('hex');

const ROOT = resolve(import.meta.dirname, '../..');
const db = new PGlite();
await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema auth; create schema storage;
  create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}'::jsonb);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets (id), name text, owner uuid);
  create function storage.foldername(name text) returns text[] language sql immutable as $$ select array[]::text[] $$;
  grant usage on schema public, auth, storage to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
`);
for (const f of readdirSync(resolve(ROOT, 'supabase/migrations')).filter((x) => x.endsWith('.sql')).sort()) await db.exec(readFileSync(resolve(ROOT, 'supabase/migrations', f), 'utf8'));

// structure: 114 surahs / 6,236 verses, plus a "Bernström-like" default source for SE
const surahValues = HAFS_VERSE_COUNTS.map((n, i) => `(${i + 1}, ${n})`).join(',');
const verseValues = HAFS_VERSE_COUNTS.flatMap((n, i) => Array.from({ length: n }, (_, v) => `(${i + 1}, ${v + 1}, 1)`)).join(',');
await db.exec(`
  insert into public.surahs (id, verse_count) values ${surahValues};
  insert into public.verses (surah_id, verse_number, word_count) values ${verseValues};
  insert into public.content_sources (kind, name, language_code, provider, provider_resource_id) values ('verse_translation', 'Knut Bernström', 'sv', 'tanzil', 'sv.bernstrom');
  update public.country_profiles set translation_source_id = (select id from public.content_sources where source_key = 'tanzil:sv.bernstrom') where code = 'SE';
  insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a1', 'tester@example.test'), ('00000000-0000-0000-0000-0000000000b2', 'other@example.test');
`);

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const q = ((sql: string, params?: unknown[]) => db.query(sql, params)) as Parameters<typeof importVerseDataset>[0];
const file = { name: 'dataset.json', sha256: sha, stats: { verses: rows.length } };

const before = (await db.query<{ translation_source_id: number }>(`select translation_source_id from public.country_profiles where code = 'SE'`)).rows[0]?.translation_source_id;
await db.exec('begin');
const r1 = await importVerseDataset(q, def, rows, file);
await db.exec('commit');
check('first import inserts all verses', r1.inserted === rows.length && !r1.skipped, r1.message);
const back = await verifyImportedSource(q, def.sourceKey, rows);
check('read-back byte-identical (6,236 verses)', back.length === 0, back.slice(0, 3).join('; '));
await db.exec('begin');
const r2 = await importVerseDataset(q, def, rows, file);
await db.exec('commit');
check('re-running the import creates no duplicate', r2.skipped && r2.inserted === 0, r2.message);
const count = (await db.query<{ n: number }>(`select count(*)::int as n from public.verse_translations v join public.content_sources s on s.id = v.source_id where s.source_key = $1`, [def.sourceKey])).rows[0]?.n;
check('row count still 6,236', count === rows.length, String(count));
const after = (await db.query<{ translation_source_id: number }>(`select translation_source_id from public.country_profiles where code = 'SE'`)).rows[0]?.translation_source_id;
check('Swedish country default (Bernström) unchanged', before === after);
const meta = (await db.query<Record<string, string>>(`select availability, license_status, validation_status, translator, title, publisher, dataset_version from public.content_sources where source_key = $1`, [def.sourceKey])).rows[0];
check('metadata stored (restricted, auto_validated)', meta?.availability === 'restricted' && meta?.validation_status === 'auto_validated' && meta?.translator === def.translator, JSON.stringify(meta).slice(0, 160));
const bad = rows.map((r, i) => (i === 10 ? { ...r, text: r.text + ' x' } : r));
const refused = await importVerseDataset(q, def, bad, { ...file, sha256: 'f'.repeat(64) }).catch((e: Error) => e);
check('a modified dataset (hash mismatch) is refused', refused instanceof Error, refused instanceof Error ? refused.message.slice(0, 90) : 'accepted');

async function asUser(sub: string) {
  await db.exec('set role authenticated');
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [sub]);
  try {
    return (await db.query<{ n: number }>(`select count(*)::int as n from public.verse_translations v join public.content_sources s on s.id = v.source_id where s.source_key = $1`, [def.sourceKey])).rows[0]?.n;
  } finally {
    await db.exec('reset role');
  }
}
check('text hidden from accounts not allow-listed', (await asUser('00000000-0000-0000-0000-0000000000b2')) === 0);
await db.exec(`insert into public.content_source_testers (source_id, user_id) select id, '00000000-0000-0000-0000-0000000000a1' from public.content_sources where source_key = '${def.sourceKey}'`);
check('text readable by the allow-listed tester', (await asUser('00000000-0000-0000-0000-0000000000a1')) === rows.length);
check('still hidden from other accounts', (await asUser('00000000-0000-0000-0000-0000000000b2')) === 0);

await db.close();
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall import checks passed');
process.exitCode = failures ? 1 : 0;
