import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  DEFAULT_BACKGROUND,
  DEFAULT_BISMILLAH,
  DEFAULT_BOX_STYLE,
  DEFAULT_FULL_VERSE_STYLE,
  DEFAULT_TITLE,
  DEFAULT_VERSE_DECORATION,
  RenderDocumentSchema,
  defaultBranding,
  type RenderDocument,
} from './render-document.ts';
import { applyTiming, planFullVerseScenes } from './scene-plan.ts';
import { suggestEvenBoundaries } from './timeline.ts';
import { fullVerseNumbers, withTranslationSource } from './translation-source.ts';

/** Synthetic, clearly non-Quranic tokens. */
const fv = (verse: number, n: number, translation: string) => ({ verse, words: Array.from({ length: n }, (_, i) => ({ position: i + 1, arabic: `w${verse}-${i + 1}` })), translation });

function doc(extra: Partial<RenderDocument> = {}): RenderDocument {
  const drafts = planFullVerseScenes({ surah: 2, verses: [fv(1, 1, 'A one'), fv(2, 40, 'A two'), fv(3, 3, 'A three')] });
  return RenderDocumentSchema.parse({
    version: 3, mode: 'full_verse', country: 'SE', fps: 30, width: 1080, height: 1920, totalFrames: 900, surah: 2, maxBoxesPerScene: 5,
    audio: { src: 'storage://audio/u/a.mp3', durationMs: 30000 }, background: { ...DEFAULT_BACKGROUND, color: '#123456' },
    branding: defaultBranding('Al-Huda International Sweden', null), title: { ...DEFAULT_TITLE, size: 77 }, bismillah: DEFAULT_BISMILLAH('bundled://b.svg'),
    verseDecoration: DEFAULT_VERSE_DECORATION, boxStyle: DEFAULT_BOX_STYLE, fullVerseStyle: { ...DEFAULT_FULL_VERSE_STYLE, translationSize: 41 },
    showTechnicalLabels: false, sceneFadeInFrames: 8, scenes: applyTiming(drafts, suggestEvenBoundaries(900, drafts.length)), ...extra,
  });
}

describe('translation source switching', () => {
  it('documents without a key stay valid (backward compatibility)', () => {
    const d = doc();
    assert.equal(d.translationSourceKey, undefined);
    assert.equal(RenderDocumentSchema.safeParse({ ...d, translationSourceKey: 'Bad Key!' }).success, false);
    assert.equal(RenderDocumentSchema.safeParse({ ...d, translationSourceKey: 'ssfu:sv.wennerstrom-2023' }).success, true);
  });

  it('replaces only the translation text and the key; everything else is identical', () => {
    const d = doc();
    const b = withTranslationSource(d, 'ssfu:sv.wennerstrom-2023', new Map([[1, 'B one'], [2, 'B two — längre text med å ä ö'], [3, 'B three']]));
    assert.equal(b.translationSourceKey, 'ssfu:sv.wennerstrom-2023');
    const strip = (x: RenderDocument) => JSON.stringify({ ...x, translationSourceKey: null, scenes: x.scenes.map((s) => (s.kind === 'full_verse' ? { ...s, items: s.items.map((it) => ({ ...it, translation: '' })) } : s)) });
    assert.equal(strip(b), strip(d)); // scenes, timing, Arabic, audio, styles, branding untouched
    const items = b.scenes.flatMap((s) => (s.kind === 'full_verse' ? s.items : []));
    assert.ok(items.filter((it) => it.verse === 2).length > 1, 'verse 2 is split into several segments');
    assert.ok(items.every((it) => it.translation === `B ${['one', 'two — längre text med å ä ö', 'three'][it.verse - 1]}`));
    assert.ok(RenderDocumentSchema.safeParse(b).success);
    // switching back restores the original text exactly
    const back = withTranslationSource(b, 'tanzil:sv.bernstrom', new Map([[1, 'A one'], [2, 'A two'], [3, 'A three']]));
    assert.equal(strip(back), strip(d));
    assert.deepEqual(back.scenes.flatMap((s) => (s.kind === 'full_verse' ? s.items.map((it) => it.translation) : [])), d.scenes.flatMap((s) => (s.kind === 'full_verse' ? s.items.map((it) => it.translation) : [])));
  });

  it('never falls back silently when a verse is missing', () => {
    const d = doc();
    assert.deepEqual(fullVerseNumbers(d), [1, 2, 3]);
    assert.throws(() => withTranslationSource(d, 'ssfu:sv.wennerstrom-2023', new Map([[1, 'x'], [3, 'y']])), /missing for 2:2/);
    assert.throws(() => withTranslationSource(d, 'ssfu:sv.wennerstrom-2023', new Map([[1, 'x'], [2, ''], [3, 'y']])), /missing/);
  });
});

describe('country QR code', () => {
  it('is added to documents created without one, keeping every other branding setting', async () => {
    const { withCountryQr } = await import('./render-document.ts');
    const d = doc({ branding: { ...defaultBranding('Al-Huda International Sweden', null), labelColor: '#ffd493', labelSize: 30 } });
    assert.equal(d.branding.qr, null);
    const up = withCountryQr(d, 'bundled://qr/se.jpg');
    assert.deepEqual(up.branding.qr, { visible: true, src: 'bundled://qr/se.jpg', size: 150, centerX: 540, bottom: 132 });
    assert.equal(up.branding.labelColor, '#ffd493');
    assert.equal(up.branding.labelSize, 30);
    assert.equal(JSON.stringify({ ...up, branding: null }), JSON.stringify({ ...d, branding: null }));
    assert.ok(RenderDocumentSchema.safeParse(up).success);
  });

  it('never overrides an existing (hidden or customized) QR, and is independent of the translator', async () => {
    const { withCountryQr } = await import('./render-document.ts');
    const custom = doc({ branding: { ...defaultBranding('Al-Huda International Sweden', 'bundled://qr/se.jpg'), qr: { visible: false, src: 'bundled://qr/se.jpg', size: 200, centerX: 800, bottom: 300 } } });
    assert.equal(withCountryQr(custom, 'bundled://qr/se.jpg'), custom);
    const plain = doc();
    assert.equal(withCountryQr(plain, null), plain); // no QR for the country (UK): unchanged
    const switched = withTranslationSource(custom, 'ssfu:sv.wennerstrom-2023', new Map([[1, 'x'], [2, 'y'], [3, 'z']]));
    assert.deepEqual(switched.branding, custom.branding);
  });
});
