import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { COUNTRY_TRANSLATION_LANGUAGE, type CountryCode, type FullVerseSource, type WordByWordVerse } from '@instantreels/core';

export interface SurahSummary {
  id: number;
  verseCount: number;
  nameArabic: string | null;
  nameTransliterated: string | null;
  nameEnglish: string | null;
}

export async function listSurahs(sb: SupabaseClient): Promise<SurahSummary[]> {
  const { data, error } = await sb.from('surahs').select('id, verse_count, name_arabic, name_transliterated, name_english').order('id');
  if (error) throw new Error(`cannot load surahs: ${error.message}`);
  return (data ?? []).map((r) => ({ id: r.id, verseCount: r.verse_count, nameArabic: r.name_arabic, nameTransliterated: r.name_transliterated, nameEnglish: r.name_english }));
}

/** PostgREST caps rows per request: page through large selections. */
async function fetchAll<T>(query: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  const page = 1000;
  for (let from = 0; ; from += page) {
    const { data, error } = await query(from, from + page - 1);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < page) return out;
  }
}

/** Words of the selected verses with the workbook French glosses, verbatim, ordered. */
export async function loadWordVerses(sb: SupabaseClient, surah: number, verses: readonly number[]): Promise<WordByWordVerse[]> {
  const rows = await fetchAll<{ verse_number: number; position: number; text_arabic: string; source_row: number; word_translations: { text: string }[] }>((from, to) =>
    sb.from('quran_words')
      .select('verse_number, position, text_arabic, source_row, word_translations(text)')
      .eq('surah_id', surah)
      .in('verse_number', verses as number[])
      .order('verse_number')
      .order('position')
      .range(from, to),
  );
  const byVerse = new Map<number, WordByWordVerse>();
  for (const r of rows) {
    const french = r.word_translations[0]?.text;
    if (french === undefined) throw new Error(`missing gloss for ${surah}:${r.verse_number}:${r.position}`);
    const v = byVerse.get(r.verse_number) ?? { verse: r.verse_number, words: [] };
    v.words.push({ position: r.position, arabic: r.text_arabic, french, sourceRow: r.source_row });
    byVerse.set(r.verse_number, v);
  }
  return verses.map((n) => {
    const v = byVerse.get(n);
    if (!v) throw new Error(`verse ${surah}:${n} not found`);
    return v;
  });
}

export interface TranslationSource {
  id: number;
  key: string;
  name: string;
  translator: string | null;
  title: string | null;
  attribution: string | null;
  licenseNotes: string | null;
}

/** A selectable full-verse translation (one per row of the verse_translation_options view). */
export interface TranslationOption {
  key: string;
  language: string;
  name: string;
  translator: string | null;
  title: string | null;
  edition: string | null;
  publisher: string | null;
  availability: 'public' | 'restricted';
  validationStatus: string;
  /** false when the current account may not read the text (restricted source, not allow-listed) */
  usable: boolean;
  isDefault: boolean;
}

type OptionRow = {
  id: number; source_key: string; language_code: string; name: string; translator: string | null; title: string | null; edition: string | null;
  publisher: string | null; attribution_text: string | null; availability: 'public' | 'restricted'; validation_status: string; usable: boolean;
};

async function countryDefaultId(sb: SupabaseClient, country: CountryCode): Promise<number | null> {
  const { data, error } = await sb.from('country_profiles').select('translation_source_id').eq('code', country).single();
  if (error) throw new Error(error.message);
  return (data?.translation_source_id as number | null) ?? null;
}

/** Translations offered for a country's language; the country default is listed first. */
export async function listTranslationOptions(sb: SupabaseClient, country: CountryCode): Promise<TranslationOption[]> {
  const language = COUNTRY_TRANSLATION_LANGUAGE[country];
  const [defaultId, { data, error }] = await Promise.all([
    countryDefaultId(sb, country),
    sb.from('verse_translation_options').select('*').eq('language_code', language).order('id'),
  ]);
  if (error) throw new Error(error.message);
  return ((data ?? []) as OptionRow[])
    .map((r) => ({
      key: r.source_key, language: r.language_code, name: r.name, translator: r.translator, title: r.title, edition: r.edition, publisher: r.publisher,
      availability: r.availability, validationStatus: r.validation_status, usable: r.usable, isDefault: r.id === defaultId,
    }))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

export async function listAllTranslationOptions(sb: SupabaseClient): Promise<Record<CountryCode, TranslationOption[]>> {
  const [FR, UK, SE] = await Promise.all((['FR', 'UK', 'SE'] as const).map((c) => listTranslationOptions(sb, c)));
  return { FR: FR!, UK: UK!, SE: SE! };
}

/**
 * The translation source of a full-verse document: the explicit key when present, otherwise the
 * country default (documents created before several translations per language existed).
 * The key must belong to the country's language and be readable by the current account.
 */
export async function resolveTranslationSource(sb: SupabaseClient, country: CountryCode, sourceKey?: string | null): Promise<TranslationSource> {
  let q = sb.from('verse_translation_options').select('*');
  if (sourceKey) q = q.eq('source_key', sourceKey);
  else {
    const id = await countryDefaultId(sb, country);
    if (id === null) throw new Error(`Aucune traduction configurée pour ${country}`);
    q = q.eq('id', id);
  }
  const { data, error } = await q.maybeSingle();
  if (error) throw new Error(error.message);
  const r = data as (OptionRow & { license_status: string }) | null;
  if (!r) throw new Error(sourceKey ? `Traduction inconnue ou désactivée : ${sourceKey}` : `Aucune traduction configurée pour ${country}`);
  if (r.language_code !== COUNTRY_TRANSLATION_LANGUAGE[country]) throw new Error(`La traduction ${r.source_key} n’est pas en ${COUNTRY_TRANSLATION_LANGUAGE[country]}`);
  if (!r.usable) throw new Error(`La traduction « ${r.name} » n’est pas disponible pour ce compte (droits de diffusion non confirmés).`);
  return { id: r.id, key: r.source_key, name: r.name, translator: r.translator, title: r.title, attribution: r.attribution_text, licenseNotes: null };
}

/** Back-compat helper: the country's default translation (null when none is configured). */
export async function countryTranslation(sb: SupabaseClient, country: CountryCode): Promise<TranslationSource | null> {
  return resolveTranslationSource(sb, country).catch(() => null);
}

/** Verse translations of one source, verbatim. Every requested verse must exist — no fallback. */
export async function loadVerseTranslations(sb: SupabaseClient, source: TranslationSource, surah: number, verses: readonly number[]): Promise<Map<number, string>> {
  const tr = await fetchAll<{ verse_number: number; text: string }>((from, to) =>
    sb.from('verse_translations').select('verse_number, text').eq('surah_id', surah).eq('source_id', source.id).in('verse_number', verses as number[]).range(from, to),
  );
  const map = new Map(tr.map((t) => [t.verse_number, t.text]));
  const missing = verses.filter((v) => !map.get(v));
  if (missing.length) throw new Error(`Traduction « ${source.name} » manquante pour ${surah}:${missing.slice(0, 5).join(', ')}`);
  return map;
}

/** Arabic words + complete verse translation for Mode B. */
export async function loadFullVerses(
  sb: SupabaseClient,
  surah: number,
  verses: readonly number[],
  country: CountryCode,
  sourceKey?: string | null,
): Promise<{ verses: FullVerseSource[]; source: TranslationSource }> {
  const source = await resolveTranslationSource(sb, country, sourceKey);
  const [words, map] = await Promise.all([loadWordVerses(sb, surah, verses), loadVerseTranslations(sb, source, surah, verses)]);
  return {
    source,
    verses: words.map((v) => ({ verse: v.verse, words: v.words.map((w) => ({ position: w.position, arabic: w.arabic })), translation: map.get(v.verse)! })),
  };
}
