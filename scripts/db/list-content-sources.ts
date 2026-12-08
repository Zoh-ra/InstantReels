/** Read-only: lists content sources, country defaults and translation row counts (no secrets printed). */
import pg from 'pg';
import { loadDotEnv, requireEnv } from '@instantreels/core/node';

loadDotEnv();
const c = new pg.Client({ connectionString: requireEnv('SUPABASE_DB_URL'), ssl: { rejectUnauthorized: false } });
await c.connect();
try {
  await c.query('begin read only');
  const cols = await c.query(`select column_name from information_schema.columns where table_schema='public' and table_name='content_sources' order by ordinal_position`);
  console.log('content_sources columns:', cols.rows.map((r) => r.column_name).join(', '));
  const s = await c.query(`select s.*, (select count(*) from public.verse_translations v where v.source_id = s.id)::int as verse_rows from public.content_sources s order by id`);
  console.table(s.rows.map((r) => ({ id: r.id, kind: r.kind, name: r.name, lang: r.language_code, provider: r.provider, res: r.provider_resource_id, license: r.license_status, verse_rows: r.verse_rows })));
  const cp = await c.query(`select code, locale, translation_source_id from public.country_profiles order by code`);
  console.table(cp.rows);
  const pr = await c.query(`select country_code, mode, count(*)::int as n, count(*) filter (where document ? 'translationSourceKey')::int as with_key from public.projects group by 1, 2 order by 1, 2`);
  console.table(pr.rows);
  await c.query('rollback');
} finally {
  await c.end();
}
