import type { CountryCode, RenderDocument } from './render-document.ts';

/** Language of the full-verse translation shown for each country. */
export const COUNTRY_TRANSLATION_LANGUAGE: Record<CountryCode, string> = { FR: 'fr', UK: 'en', SE: 'sv' };

/** Verses whose translation appears in a full-verse document. */
export function fullVerseNumbers(doc: RenderDocument): number[] {
  const set = new Set<number>();
  for (const s of doc.scenes) if (s.kind === 'full_verse') for (const it of s.items) set.add(it.verse);
  return [...set].sort((a, b) => a - b);
}

/**
 * Switches the full-verse translation source of a document. Only `translation` of each item and
 * `translationSourceKey` change: scenes, pagination, timing, Arabic text and every style setting are
 * kept as they are. A verse missing from `translations` throws — there is never a silent fallback.
 */
export function withTranslationSource(doc: RenderDocument, sourceKey: string, translations: ReadonlyMap<number, string>): RenderDocument {
  if (doc.mode !== 'full_verse') throw new Error('only full-verse documents carry a verse translation');
  const missing = fullVerseNumbers(doc).filter((v) => !translations.get(v));
  if (missing.length) throw new Error(`translation missing for ${doc.surah}:${missing.join(', ')}`);
  return {
    ...doc,
    translationSourceKey: sourceKey,
    scenes: doc.scenes.map((s) => (s.kind === 'full_verse' ? { ...s, items: s.items.map((it) => ({ ...it, translation: translations.get(it.verse)! })) } : s)),
  };
}
