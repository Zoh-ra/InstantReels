/**
 * Read-only export of the text of one translation source AS STORED in Supabase (what users see),
 * for offline verification against the original document. Writes JSON to a git-ignored path.
 *   npx tsx scripts/db/export-source-text.ts <source_key> private/<out>.json
 */
import { writeFileSync } from 'node:fs';
import pg from 'pg';
import { loadDotEnv, requireEnv } from '@instantreels/core/node';

loadDotEnv();
const [key, out] = process.argv.slice(2);
if (!key || !out?.startsWith('private/')) throw new Error('usage: export-source-text <source_key> private/<file>.json');
const c = new pg.Client({ connectionString: requireEnv('SUPABASE_DB_URL'), ssl: { rejectUnauthorized: false } });
await c.connect();
try {
  await c.query('begin read only');
  const r = await c.query(`select v.surah_id surah, v.verse_number verse, v.text, v.text_sha256 from public.verse_translations v join public.content_sources s on s.id = v.source_id where s.source_key = $1 order by 1, 2`, [key]);
  writeFileSync(out, JSON.stringify(r.rows));
  console.log(`${r.rows.length} verses exported`);
  await c.query('rollback');
} finally {
  await c.end();
}
