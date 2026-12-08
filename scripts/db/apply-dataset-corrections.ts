/**
 * Applies corrections of a re-extracted, validated dataset to an already imported source — only the
 * verses whose text differs, each one recorded in content_revisions (old value, new value, reason,
 * approver). Never inserts or deletes verses, never touches other sources or country defaults.
 *   npx tsx scripts/db/apply-dataset-corrections.ts <definition.json> <dataset.json> --approved-by-id <uuid> --reason "<text>" [--commit]
 * Without --commit: runs in a transaction that is rolled back (dry run).
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { loadDotEnv, requireEnv } from '@instantreels/core/node';
import { validateVerseDataset, type DatasetVerse, type VerseSourceDefinition } from '@instantreels/importer';

loadDotEnv();
const args = process.argv.slice(2);
const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const [defFile, dataFile] = args.filter((a, i) => !a.startsWith('--') && !['--approved-by-id', '--reason'].includes(args[i - 1] ?? ''));
const approver = opt('--approved-by-id');
const reason = opt('--reason');
const commit = args.includes('--commit');
if (!defFile || !dataFile || !approver || !reason) throw new Error('usage: apply-dataset-corrections <def> <dataset> --approved-by-id <uuid> --reason "<text>" [--commit]');

const def = JSON.parse(readFileSync(defFile, 'utf8')) as VerseSourceDefinition;
const rows = (JSON.parse(readFileSync(dataFile, 'utf8')) as DatasetVerse[]).map((r) => ({ surah: r.surah, verse: r.verse, text: r.text, text_sha256: r.text_sha256, validation_status: r.validation_status }));
const problems = validateVerseDataset(rows);
if (problems.length) throw new Error(`dataset refused: ${problems.slice(0, 5).join('; ')}`);

const c = new pg.Client({ connectionString: requireEnv('SUPABASE_DB_URL'), ssl: { rejectUnauthorized: false }, statement_timeout: 120000 });
await c.connect();
try {
  await c.query('begin');
  const src = (await c.query<{ id: number }>('select id from public.content_sources where source_key = $1', [def.sourceKey])).rows[0];
  if (!src) throw new Error('source not imported');
  const db = new Map((await c.query<{ surah_id: number; verse_number: number; text: string }>('select surah_id, verse_number, text from public.verse_translations where source_id = $1', [src.id])).rows.map((r) => [`${r.surah_id}:${r.verse_number}`, r.text]));
  if (db.size !== rows.length) throw new Error(`stored ${db.size} verses, dataset ${rows.length}`);
  const changed = rows.filter((r) => db.get(`${r.surah}:${r.verse}`) !== r.text);
  console.log(`${changed.length} verse(s) differ`);
  for (const r of changed) {
    const ref = `${r.surah}:${r.verse}`;
    await c.query(
      `insert into public.content_revisions (table_name, row_key, old_value, new_value, reason, approved_by) values ('verse_translations', $1, $2, $3, $4, $5)`,
      [JSON.stringify({ source_key: def.sourceKey, surah_id: r.surah, verse_number: r.verse }), db.get(ref), r.text, reason, approver],
    );
    const u = await c.query('update public.verse_translations set text = $1, text_sha256 = $2 where source_id = $3 and surah_id = $4 and verse_number = $5', [r.text, r.text_sha256, src.id, r.surah, r.verse]);
    console.log(`  ${ref}: ${u.rowCount} row updated (revision recorded)`);
  }
  await c.query('update public.content_sources set dataset_version = $1 where id = $2', [def.datasetVersion, src.id]);
  // read-back: every stored verse equals the dataset
  const back = (await c.query<{ surah_id: number; verse_number: number; text: string }>('select surah_id, verse_number, text from public.verse_translations where source_id = $1', [src.id])).rows;
  const map = new Map(back.map((r) => [`${r.surah_id}:${r.verse_number}`, r.text]));
  const bad = rows.filter((r) => map.get(`${r.surah}:${r.verse}`) !== r.text).length;
  console.log(`read-back: ${bad === 0 ? `all ${rows.length} verses identical to the dataset` : `${bad} difference(s)`}`);
  if (bad) throw new Error('read-back failed');
  if (commit) {
    await c.query('commit');
    console.log('COMMITTED');
  } else {
    await c.query('rollback');
    console.log('dry run — rolled back');
  }
} catch (e) {
  await c.query('rollback').catch(() => undefined);
  throw e;
} finally {
  await c.end();
}
