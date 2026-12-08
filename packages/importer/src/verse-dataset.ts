/**
 * Import of a validated full-verse translation dataset (e.g. the private Wennerström extraction)
 * as an independent content source. The text is stored verbatim; nothing is generated or edited.
 * The source never becomes a country default: projects must select it explicitly by source_key.
 */
import { createHash } from 'node:crypto';
import { HAFS_TOTAL_VERSES, HAFS_VERSE_COUNTS } from './hafs.ts';

export interface DatasetVerse {
  surah: number;
  verse: number;
  text: string;
  text_sha256: string;
  validation_status: string;
}

export interface VerseSourceDefinition {
  sourceKey: string;
  provider: string;
  providerResourceId: string;
  languageCode: string;
  name: string;
  translator: string;
  title: string;
  edition: string | null;
  publisher: string | null;
  sourceUrl: string | null;
  datasetVersion: string;
  licenseStatus: 'verified' | 'pending' | 'restricted';
  licenseNotes: string;
  attributionText: string | null;
  validationStatus: 'unvalidated' | 'auto_validated' | 'validated';
  availability: 'public' | 'restricted' | 'disabled';
}

const ACCEPTED = new Set(['auto_validated', 'manually_verified', 'validated']);

/** Structural and integrity checks; returns the problems (empty = importable). */
export function validateVerseDataset(rows: DatasetVerse[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const key = `${r.surah}:${r.verse}`;
    if (seen.has(key)) problems.push(`duplicate ${key}`);
    seen.add(key);
    if (!Number.isInteger(r.surah) || r.surah < 1 || r.surah > 114 || !Number.isInteger(r.verse) || r.verse < 1 || r.verse > (HAFS_VERSE_COUNTS[r.surah - 1] ?? 0)) problems.push(`out of range ${key}`);
    if (typeof r.text !== 'string' || r.text.trim().length === 0) problems.push(`empty ${key}`);
    else {
      if (r.text.includes('�')) problems.push(`replacement character in ${key}`);
      if (r.text !== r.text.normalize('NFC')) problems.push(`not NFC: ${key}`);
      if (createHash('sha256').update(r.text, 'utf8').digest('hex') !== r.text_sha256) problems.push(`sha256 mismatch ${key}`);
    }
    if (!ACCEPTED.has(r.validation_status)) problems.push(`${key} not validated (${r.validation_status})`);
  }
  HAFS_VERSE_COUNTS.forEach((n, i) => {
    for (let v = 1; v <= n; v++) if (!seen.has(`${i + 1}:${v}`)) problems.push(`missing ${i + 1}:${v}`);
  });
  if (rows.length !== HAFS_TOTAL_VERSES) problems.push(`${rows.length} rows, expected ${HAFS_TOTAL_VERSES}`);
  return problems;
}

type Query = <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: R[]; rowCount?: number | null; affectedRows?: number }>;

export interface ImportResult {
  sourceId: number;
  batchId: string | null;
  inserted: number;
  skipped: boolean;
  message: string;
}

/**
 * Upserts the source by source_key, then inserts the verses in a committed batch.
 * Idempotent: a dataset whose sha256 was already committed is skipped; rows use ON CONFLICT DO NOTHING.
 * Must run inside a transaction opened by the caller.
 */
export async function importVerseDataset(q: Query, def: VerseSourceDefinition, rows: DatasetVerse[], file: { name: string; sha256: string; stats: Record<string, unknown> }): Promise<ImportResult> {
  const problems = validateVerseDataset(rows);
  if (problems.length) throw new Error(`dataset refused: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? ` (+${problems.length - 5})` : ''}`);
  const src = await q<{ id: number }>(
    `insert into public.content_sources (kind, name, author, language_code, provider, provider_resource_id, source_key, translator, title, edition, publisher,
        source_url, dataset_version, license_status, license_notes, attribution_text, validation_status, availability)
     values ('verse_translation', $1, $2, $3, $4, $5, $6, $2, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     on conflict (source_key) do update set name = excluded.name, translator = excluded.translator, title = excluded.title, edition = excluded.edition,
        publisher = excluded.publisher, source_url = excluded.source_url, dataset_version = excluded.dataset_version, license_status = excluded.license_status,
        license_notes = excluded.license_notes, attribution_text = excluded.attribution_text, validation_status = excluded.validation_status
     returning id`,
    [def.name, def.translator, def.languageCode, def.provider, def.providerResourceId, def.sourceKey, def.title, def.edition, def.publisher, def.sourceUrl,
      def.datasetVersion, def.licenseStatus, def.licenseNotes, def.attributionText, def.validationStatus, def.availability],
  );
  const sourceId = src.rows[0]!.id;
  const done = await q<{ id: string }>(`select id from public.import_batches where source_sha256 = $1 and status = 'committed'`, [file.sha256]);
  if (done.rows.length) return { sourceId, batchId: done.rows[0]!.id, inserted: 0, skipped: true, message: 'dataset already imported (same sha256) — nothing inserted' };

  const batch = await q<{ id: string }>(
    `insert into public.import_batches (source_id, source_file_name, source_sha256, status, stats) values ($1, $2, $3, 'previewed', $4) returning id`,
    [sourceId, file.name, file.sha256, JSON.stringify(file.stats)],
  );
  const batchId = batch.rows[0]!.id;
  let inserted = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const params: unknown[] = [];
    const tuples = chunk.map((v) => {
      params.push(v.surah, v.verse, sourceId, v.text, v.text_sha256, batchId);
      const n = params.length;
      return `($${n - 5},$${n - 4},$${n - 3},$${n - 2},$${n - 1},$${n})`;
    });
    const r = await q(`insert into public.verse_translations (surah_id, verse_number, source_id, text, text_sha256, import_batch_id) values ${tuples.join(',')} on conflict do nothing`, params);
    inserted += r.rowCount ?? r.affectedRows ?? 0;
  }
  await q(`update public.import_batches set status = 'committed', committed_at = now(), stats = stats || $2 where id = $1`, [batchId, JSON.stringify({ inserted })]);
  return { sourceId, batchId, inserted, skipped: false, message: `${inserted} verse translation(s) inserted` };
}

/** Byte-exact read-back: every stored row must equal the dataset text. */
export async function verifyImportedSource(q: Query, sourceKey: string, rows: DatasetVerse[]): Promise<string[]> {
  const db = await q<{ surah_id: number; verse_number: number; text: string }>(
    `select v.surah_id, v.verse_number, v.text from public.verse_translations v join public.content_sources s on s.id = v.source_id where s.source_key = $1`,
    [sourceKey],
  );
  const map = new Map(db.rows.map((r) => [`${r.surah_id}:${r.verse_number}`, r.text]));
  const problems: string[] = [];
  for (const r of rows) if (map.get(`${r.surah}:${r.verse}`) !== r.text) problems.push(`${r.surah}:${r.verse} differs or missing`);
  if (map.size !== rows.length) problems.push(`${map.size} rows stored, expected ${rows.length}`);
  return problems;
}
