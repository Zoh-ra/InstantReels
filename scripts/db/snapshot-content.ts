/**
 * Read-only fingerprint of the content and project data (no secrets, no text printed):
 *   npx tsx scripts/db/snapshot-content.ts <out.json> [--compare <before.json>]
 * Used before/after a migration or import to prove existing data is unchanged.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { loadDotEnv, requireEnv } from '@instantreels/core/node';

loadDotEnv();
const [out] = process.argv.slice(2);
const cmpIdx = process.argv.indexOf('--compare');
const before = cmpIdx > 0 ? (JSON.parse(readFileSync(process.argv[cmpIdx + 1]!, 'utf8')) as Record<string, unknown>) : null;
if (!out) throw new Error('usage: snapshot-content <out.json> [--compare before.json]');
const c = new pg.Client({ connectionString: requireEnv('SUPABASE_DB_URL'), ssl: { rejectUnauthorized: false } });
await c.connect();
const snap: Record<string, unknown> = {};
try {
  await c.query('begin read only');
  const one = async (k: string, sql: string) => (snap[k] = (await c.query(sql)).rows);
  await one('verse_translations', `select source_id, count(*)::int n, md5(string_agg(surah_id||':'||verse_number||'|'||text||'|'||coalesce(text_sha256,''), E'\n' order by surah_id, verse_number)) h from public.verse_translations group by 1 order by 1`);
  await one('word_translations', `select count(*)::int n, md5(string_agg(t::text, E'\n' order by t::text)) h from public.word_translations t`);
  await one('quran_words', `select count(*)::int n, md5(string_agg(t::text, E'\n' order by t::text)) h from public.quran_words t`);
  await one('verses', `select count(*)::int n, md5(string_agg(t::text, E'\n' order by t::text)) h from public.verses t`);
  await one('country_profiles', `select code, translation_source_id from public.country_profiles order by code`);
  await one('projects', `select id, document_version, md5(document::text) h, updated_at from public.projects order by id`);
  await one('render_jobs', `select count(*)::int n from public.render_jobs`);
  await one('exported_videos', `select count(*)::int n from public.exported_videos`);
  await c.query('rollback');
} finally {
  await c.end();
}
writeFileSync(out, JSON.stringify(snap, null, 1));
console.log(`snapshot written (${(snap.projects as unknown[]).length} projects, ${(snap.verse_translations as unknown[]).length} translation sources)`);
if (before) {
  let bad = 0;
  for (const k of Object.keys(before)) {
    if (k === 'verse_translations') {
      const now = new Map((snap[k] as { source_id: number; h: string; n: number }[]).map((r) => [r.source_id, r]));
      for (const r of before[k] as { source_id: number; h: string; n: number }[]) {
        const ok = now.get(r.source_id)?.h === r.h;
        if (!ok) bad++;
        console.log(`${ok ? 'PASS' : 'FAIL'}  verse_translations source ${r.source_id} unchanged (${r.n} rows)`);
      }
      continue;
    }
    if (k === 'render_jobs' || k === 'exported_videos') continue;
    const ok = JSON.stringify(before[k]) === JSON.stringify(snap[k]);
    if (!ok) bad++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${k} unchanged`);
  }
  console.log(bad ? `${bad} difference(s)` : 'all existing data unchanged');
}
