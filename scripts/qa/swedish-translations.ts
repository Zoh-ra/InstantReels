/**
 * End-to-end test of the Swedish translator choice (Bernström / Wennerström) on the real app and the
 * real Supabase project, with the approved test account (instantreels-e2e@example.com, allow-listed
 * for the restricted Wennerström source). Covers: wizard selector, creation with each translator,
 * switching in the editor (only the translation changes), persistence across reload/duplicate,
 * overflow detection without shortening, render snapshot, 1080p + 4K exports with each translator,
 * failure + retry, legacy (key-less) Swedish document, FR/UK regression, restricted-access refusal,
 * responsive screenshots. Existing user projects are only READ. Test data of the test account removed.
 * Usage: npx tsx scripts/qa/swedish-translations.ts [baseUrl] [--skip-4k]
 */
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { chromium, type Page } from 'playwright-core';
import { loadDotEnv, requireEnv } from '@instantreels/core/node';
import { ffmpeg, ffprobe } from '../../apps/worker/src/media/ffmpeg.ts';

loadDotEnv();
const BASE = process.argv.find((a) => a.startsWith('http')) ?? 'http://localhost:3000';
const SKIP_4K = process.argv.includes('--skip-4k');
const ROOT = resolve(import.meta.dirname, '../..');
const OUT = resolve(ROOT, 'output/sv-translations');
mkdirSync(OUT, { recursive: true });
const EMAIL = 'instantreels-e2e@example.com';
const BERN = 'tanzil:sv.bernstrom';
const WENN = 'ssfu:sv.wennerstrom-2023';
const admin = createClient(requireEnv('NEXT_PUBLIC_SUPABASE_URL'), requireEnv('SUPABASE_SECRET_KEY'), { auth: { persistSession: false, autoRefreshToken: false } });

let failures = 0;
const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const exportsLog: Record<string, unknown>[] = [];

async function cleanup(uid: string) {
  await admin.from('render_jobs').delete().eq('owner_id', uid);
  await admin.from('projects').delete().eq('owner_id', uid);
  await admin.from('audio_assets').delete().eq('owner_id', uid);
  await admin.from('background_media').delete().eq('owner_id', uid);
  rmSync(resolve(ROOT, process.env.EXPORTS_DIR?.trim() || 'output/exports', uid), { recursive: true, force: true });
  for (const bucket of ['audio', 'backgrounds', 'exports']) {
    const { data } = await admin.storage.from(bucket).list(uid, { limit: 1000 });
    if (data?.length) await admin.storage.from(bucket).remove(data.map((f) => `${uid}/${f.name}`));
  }
}

function runWorkerOnce(): Promise<number> {
  return new Promise((res) => {
    const child = spawn(process.execPath, ['--import', 'tsx', resolve(ROOT, 'apps/worker/src/service/worker.ts'), '--once'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    child.stdout.on('data', (d: Buffer) => process.stdout.write(`    [worker] ${d.toString()}`));
    child.stderr.on('data', (d: Buffer) => process.stdout.write(`    [worker:err] ${d.toString().slice(0, 300)}`));
    child.on('close', (code) => res(code ?? 1));
  });
}

// ── data helpers ──
const sourceIds = new Map<string, number>();
async function sourceText(key: string, surah: number, verses: number[]): Promise<Map<number, string>> {
  if (!sourceIds.has(key)) sourceIds.set(key, (await admin.from('content_sources').select('id').eq('source_key', key).single()).data!.id as number);
  const { data } = await admin.from('verse_translations').select('verse_number, text').eq('surah_id', surah).eq('source_id', sourceIds.get(key)!).in('verse_number', verses);
  return new Map((data ?? []).map((r) => [r.verse_number as number, r.text as string]));
}
type Doc = Record<string, any>;
async function storedDoc(id: string): Promise<Doc> {
  return (await admin.from('projects').select('document').eq('id', id).single()).data!.document as Doc;
}
const items = (d: Doc) => (d.scenes as Doc[]).flatMap((s) => (s.kind === 'full_verse' ? (s.items as Doc[]) : []));
/** every item carries exactly the full text of its verse in the given source */
async function textsMatch(d: Doc, key: string): Promise<boolean> {
  const its = items(d);
  const src = await sourceText(key, d.surah, [...new Set(its.map((i) => i.verse as number))]);
  return its.length > 0 && its.every((i) => i.translation === src.get(i.verse));
}
/** the document without translation texts and key — must be identical across a switch */
function diffPaths(a: unknown, b: unknown, path = '', out: string[] = []): string[] {
  if (out.length > 8) return out;
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a as object), ...Object.keys(b as object)])) diffPaths((a as Doc)[k], (b as Doc)[k], `${path}.${k}`, out);
  } else out.push(`${path}: ${JSON.stringify(a)?.slice(0, 60)} ≠ ${JSON.stringify(b)?.slice(0, 60)}`);
  return out;
}
const strip = (d: Doc) => JSON.parse(shape(d));
const shape = (d: Doc) => JSON.stringify({ ...d, translationSourceKey: null, scenes: (d.scenes as Doc[]).map((s) => (s.kind === 'full_verse' ? { ...s, items: (s.items as Doc[]).map((i) => ({ ...i, translation: '' })) } : s)) });

// ── UI helpers ──
async function waitSaved(page: Page) {
  await page.waitForFunction(() => [...document.querySelectorAll('header [role="status"]')].some((e) => e.textContent?.includes('Enregistré')), null, { timeout: 30000 });
}
async function tab(page: Page, name: string) {
  await page.getByRole('tab', { name }).first().click();
}
const radio = (page: Page, who: RegExp) => page.getByRole('radio', { name: who }).first();
async function editorTranslationShown(page: Page): Promise<string> {
  await page.getByRole('button', { name: /Scène 2 :/ }).first().click(); // scene 1 is the Bismillah intro
  await page.waitForTimeout(300);
  return (await page.locator('main [aria-label="Aperçu de la vidéo"] [data-role="translation"]').first().textContent({ timeout: 15000 })) ?? '';
}
async function newFullVerse(page: Page, country: 'Suède' | 'France' | 'Royaume-Uni', surah: string, from: number, to: number, translator?: RegExp) {
  await page.goto(`${BASE}/projects/new`);
  await page.getByRole('button', { name: /Versets complets/ }).click();
  await page.getByRole('button', { name: country }).click();
  if (translator) await radio(page, translator).check();
  await page.getByLabel('Rechercher une sourate par numéro ou par nom').fill(surah);
  await page.locator('ul[aria-label="Sourates"] button').first().click();
  await page.getByLabel('Du verset').fill(String(from));
  await page.getByLabel('au verset').fill(String(to));
  await page.getByLabel('Aperçu du texte').waitFor({ timeout: 20000 });
  await page.waitForTimeout(800); // debounced preview for the final range
}
/** choose a translator in the editor and wait until the switched document is saved */
async function switchTo(page: Page, projectId: string, who: RegExp, key: string) {
  await radio(page, who).check();
  for (let i = 0; i < 60; i++) {
    if ((await storedDoc(projectId)).translationSourceKey === key) break;
    await page.waitForTimeout(500);
  }
  await waitSaved(page);
}
async function create(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Créer et générer les scènes' }).click();
  await page.waitForURL(/\/editor\/[0-9a-f-]{36}$/, { timeout: 30000 });
  await waitSaved(page);
  return page.url().split('/').pop()!;
}

async function exportAndVerify(page: Page, projectId: string, label: '1080p' | '4K', tag: string, expectKey: string | undefined, opts: { switchAfterQueue?: () => Promise<void> } = {}) {
  await tab(page, 'Export');
  await page.locator('label', { hasText: label === '4K' ? '4K · 2160×3840' : 'Full HD · 1080×1920' }).first().click();
  const before = await page.locator('a[href^="/api/exports/"]').count();
  await page.getByRole('button', { name: 'Générer la vidéo' }).first().click();
  await page.getByText('En file d’attente').first().waitFor({ timeout: 20000 });
  const { data: job } = await admin.from('render_jobs').select('id, preset, document_snapshot').eq('project_id', projectId).order('created_at', { ascending: false }).limit(1).single();
  const snap = job!.document_snapshot as Doc;
  check(`${tag} ${label}: job snapshot uses ${expectKey ?? 'the country default (no key)'}`, snap.translationSourceKey === expectKey && (await textsMatch(snap, expectKey ?? BERN)));
  check(`${tag} ${label}: preset ${label === '4K' ? '2160p30 (no downgrade)' : '1080p30'}`, job!.preset === (label === '4K' ? '2160p30' : '1080p30'));
  if (opts.switchAfterQueue) await opts.switchAfterQueue();
  const t0 = Date.now();
  const code = await runWorkerOnce();
  const secs = (Date.now() - t0) / 1000;
  await tab(page, 'Export');
  await page.waitForFunction((n) => document.querySelectorAll('a[href^="/api/exports/"]').length > n, before, { timeout: 60000 }).catch(() => undefined);
  const href = (await page.locator('a[href^="/api/exports/"]').count()) > before ? await page.locator('a[href^="/api/exports/"]').first().getAttribute('href') : null;
  const { data: jr } = await admin.from('render_jobs').select('status, error').eq('id', job!.id).single();
  check(`${tag} ${label}: export succeeded`, code === 0 && !!href && jr?.status === 'succeeded', `worker exit ${code}, ${secs.toFixed(0)} s, job ${jr?.status}${jr?.error ? ` ${JSON.stringify(jr.error).slice(0, 200)}` : ''}${href ? '' : ', no download link'}`);
  if (!href) return null;
  const res = await page.request.get(BASE + href);
  const file = resolve(OUT, `${tag}-${label}.mp4`);
  writeFileSync(file, await res.body());
  const pr = await ffprobe(file, true);
  const v = pr.streams.find((s) => s.codec_type === 'video');
  const a = pr.streams.find((s) => s.codec_type === 'audio');
  const W = label === '4K' ? 2160 : 1080;
  const expectedS = snap.totalFrames / snap.fps;
  const ok = v?.codec_name === 'h264' && v.width === W && v.height === (W * 16) / 9 && v.r_frame_rate === '30/1' && Math.abs(Number(pr.format.duration) - expectedS) < 0.05;
  const sizeMB = Number(pr.format.size) / 2 ** 20;
  check(`${tag} ${label}: H.264 ${W}×${(W * 16) / 9} 30 fps, ${expectedS.toFixed(2)} s${a ? ', AAC' : ''}`, ok, `${sizeMB.toFixed(1)} MB`);
  exportsLog.push({ tag, label, translator: expectKey ?? `${BERN} (default)`, width: v?.width, height: v?.height, fps: v?.r_frame_rate, durationS: Number(pr.format.duration).toFixed(2), audio: a?.codec_name ?? 'none', sizeMB: sizeMB.toFixed(1), renderSeconds: secs.toFixed(0) });
  // a frame in the middle of the 2nd verse scene, for the report
  const sc = (snap.scenes as Doc[]).find((s) => s.kind === 'full_verse' && (s.items as Doc[]).length) ?? snap.scenes[0];
  await ffmpeg(['-y', '-ss', (((sc.startFrame + sc.endFrame) / 2) / snap.fps).toFixed(3), '-i', file, '-frames:v', '1', '-vf', 'scale=540:-2', resolve(OUT, `${tag}-${label}-frame.png`)]);
  return file;
}

async function main() {
  const { data: users } = await admin.auth.admin.listUsers({ perPage: 1000 });
  const uid = users.users.find((u) => u.email === EMAIL)?.id;
  if (!uid) throw new Error('test account missing');
  await cleanup(uid);
  const wennId = (await admin.from('content_sources').select('id').eq('source_key', WENN).single()).data!.id as number;

  const audioFile = resolve(OUT, 'test-tone-24s.mp3'); // synthetic tone, not a recitation
  await ffmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=262:duration=24', '-af', 'volume=0.3', '-c:a', 'libmp3lame', '-b:a', '128k', audioFile]);
  const bgFile = resolve(ROOT, 'output/poc/test-background-1080x1920-25fps.mp4');

  const browser = await chromium.launch({ channel: process.env.RENDER_BROWSER_CHANNEL?.trim() || 'chrome' });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('dialog', (d) => void d.accept());
  const signIn = async (p: Page) => {
    const { data: link } = await admin.auth.admin.generateLink({ type: 'magiclink', email: EMAIL });
    await p.goto(`${BASE}/auth/confirm?token_hash=${encodeURIComponent(link.properties!.hashed_token)}&type=magiclink&next=/projects`);
    await p.waitForURL(/\/projects$/, { timeout: 30000 });
  };
  try {
    await signIn(page);

    // ── 1. wizard: selector only for Swedish full-verse, Bernström by default ──
    await page.goto(`${BASE}/projects/new`);
    await page.getByRole('button', { name: /Versets complets/ }).click();
    await page.getByRole('button', { name: 'France' }).click();
    check('FR full-verse: no translator selector (single translation)', (await page.getByRole('radio').count()) === 0);
    await page.getByRole('button', { name: /Mot à mot/ }).click();
    await page.getByRole('button', { name: 'Suède' }).click();
    check('SE word-by-word: no translator selector', (await page.getByRole('radio').count()) === 0);
    await newFullVerse(page, 'Suède', '112', 1, 4);
    check('SE full-verse: group "Traducteur" with 2 options', (await page.getByRole('group', { name: 'Traducteur' }).count()) === 1 && (await page.getByRole('radio').count()) === 2);
    check('Bernström selected by default', await radio(page, /Bernström/).isChecked());
    check('Wennerström selectable for the allow-listed tester', await radio(page, /Wennerström/).isEnabled());
    const b112 = await sourceText(BERN, 112, [1, 2, 3, 4]);
    const w112 = await sourceText(WENN, 112, [1, 2, 3, 4]);
    const previewText = async () => (await page.getByLabel('Aperçu du texte').locator('p.text-sm').first().textContent()) ?? '';
    check('wizard preview shows Bernström text', (await previewText()).includes(b112.get(1)!.slice(0, 40)));
    await page.screenshot({ path: resolve(OUT, 'wizard-bernstrom.png'), fullPage: true });
    await radio(page, /Wennerström/).focus();
    await page.keyboard.press('Space'); // keyboard selection
    await page.waitForFunction((t) => document.querySelector('[aria-label="Aperçu du texte"] p.text-sm')?.textContent?.includes(t), w112.get(1)!.slice(0, 40), { timeout: 15000 }).catch(() => undefined);
    check('keyboard selects Wennerström; preview switches to Wennerström text', (await radio(page, /Wennerström/).isChecked()) && (await previewText()).includes(w112.get(1)!.slice(0, 40)));
    await page.getByRole('group', { name: 'Traducteur' }).screenshot({ path: resolve(OUT, 'wizard-selector.png') });

    // ── 2. create with Wennerström (short surah 112) ──
    const pW = await create(page);
    let d = await storedDoc(pW);
    check('project created with Wennerström: key stored', d.translationSourceKey === WENN);
    check('stored texts = Wennerström verbatim', await textsMatch(d, WENN));
    await tab(page, 'Contenu');
    check('editor: Wennerström checked in "Traducteur"', await radio(page, /Wennerström/).isChecked());
    const shownW = await editorTranslationShown(page);
    check('editor preview shows Wennerström text', [...w112.values()].includes(shownW), shownW.slice(0, 40));

    // ── 3. create with Bernström (long verses 2:255–257) ──
    await newFullVerse(page, 'Suède', '2', 255, 257, /Bernström/);
    const pB = await create(page);
    d = await storedDoc(pB);
    check('project created with Bernström: key stored explicitly', d.translationSourceKey === BERN && (await textsMatch(d, BERN)));

    // customize it: media (UI) + styles/branding/timing (stored document)
    await tab(page, 'Médias');
    await page.locator('input[type="file"][accept*="audio"]').setInputFiles(audioFile);
    await page.getByText(/test-tone-24s\.mp3 · 24\.0 s/).waitFor({ timeout: 60000 });
    await page.locator('input[type="file"][accept*="video"]').setInputFiles(bgFile);
    await page.getByText('Voile sombre (lisibilité)').waitFor({ timeout: 60000 });
    await waitSaved(page);
    d = await storedDoc(pB);
    const custom: Doc = {
      ...d,
      fullVerseStyle: { ...d.fullVerseStyle, translationColor: '#a6f0d2', arabicColor: '#fff6e0', translationSize: 28, panelRadius: 12, panelBackground: '#10223acc' },
      title: { ...d.title, color: '#ffd493', size: 96 },
      branding: { ...d.branding, labelColor: '#ffd493', labelSize: 30, labelBottom: 120 },
      sceneFadeInFrames: 12,
    };
    // uneven custom timing: move the first boundary
    if (custom.scenes.length > 2) {
      const s0 = custom.scenes[0], s1 = custom.scenes[1];
      const mid = s0.startFrame + Math.round((s0.endFrame - s0.startFrame) * 0.8);
      custom.scenes = [{ ...s0, endFrame: mid }, { ...s1, startFrame: mid }, ...custom.scenes.slice(2)];
    }
    const { data: ver } = await admin.from('projects').update({ document: custom }).eq('id', pB).select('document_version').single();
    check('customization stored (styles, branding, fade, custom timing, audio, background video)', !!ver && custom.background.kind === 'video' && !!custom.audio);
    await page.reload();
    await tab(page, 'Contenu');
    const before = await storedDoc(pB);
    const bShown = await editorTranslationShown(page);

    // ── 4. switch in the editor → only the translation changes ──
    await switchTo(page, pB, /Wennerström/, WENN);
    const afterW = await storedDoc(pB);
    check('switch → key = Wennerström, texts = Wennerström verbatim', afterW.translationSourceKey === WENN && (await textsMatch(afterW, WENN)));
    check('switch keeps Arabic, scenes, timing, audio, background, styles, branding, QR identical', shape(afterW) === shape(before), diffPaths(strip(before), strip(afterW)).join(' | '));
    const wShown = await editorTranslationShown(page);
    check('live preview updated to the new translation', wShown !== bShown && wShown.length > 0, `${bShown.slice(0, 30)}… → ${wShown.slice(0, 30)}…`);
    const msg = (await page.getByText(/Traduction changée/).first().textContent()) ?? '';
    check('layout audit result shown after the switch', /tiennent/.test(msg), msg);
    await page.locator('main').first().screenshot({ path: resolve(OUT, 'editor-switched-wennerstrom.png') });

    // reload: persisted
    await page.reload();
    await tab(page, 'Contenu');
    check('reload: Wennerström still selected and stored', (await radio(page, /Wennerström/).isChecked()) && (await storedDoc(pB)).translationSourceKey === WENN);

    // switch back: byte-identical to the original Bernström document
    await switchTo(page, pB, /Bernström/, BERN);
    const backB = await storedDoc(pB);
    check('switch back → Bernström texts restored exactly, nothing else changed', backB.translationSourceKey === BERN && (await textsMatch(backB, BERN)) && shape(backB) === shape(before), diffPaths(strip(before), strip(backB)).join(' | '));

    // ── 5. overflow: very large translation text → audit flags it, nothing shortened or reset ──
    await admin.from('projects').update({ document: { ...backB, fullVerseStyle: { ...backB.fullVerseStyle, translationSize: 80, arabicSize: 120 } } }).eq('id', pB);
    await page.reload();
    await tab(page, 'Contenu');
    await switchTo(page, pB, /Wennerström/, WENN);
    await page.getByText(/ne tiennent plus/).first().waitFor({ timeout: 15000 }).catch(() => undefined); // layout audit pass
    const ovMsg = (await page.getByText(/Traduction changée/).first().textContent()) ?? '';
    const ov = await storedDoc(pB);
    check('overflow detected and reported after the switch', /ne tiennent plus/.test(ovMsg), ovMsg);
    check('overflow: full text kept (not shortened), sizes not reset', (await textsMatch(ov, WENN)) && ov.fullVerseStyle.translationSize === 80 && ov.fullVerseStyle.arabicSize === 120);
    await tab(page, 'Export');
    check('export blocked while text overflows', await page.getByRole('button', { name: 'Générer la vidéo' }).first().isDisabled());
    await page.locator('main').first().screenshot({ path: resolve(OUT, 'editor-overflow.png') });
    // user fixes the size → back to the customized values, keep Wennerström
    await admin.from('projects').update({ document: { ...ov, fullVerseStyle: before.fullVerseStyle } }).eq('id', pB);
    await page.reload();
    await waitSaved(page);
    const fixed = await storedDoc(pB);
    check('after fixing the size: Wennerström kept, layout identical to the customized one', fixed.translationSourceKey === WENN && shape(fixed) === shape(before));

    // ── 6. duplicate ──
    await page.goto(`${BASE}/projects`);
    await page.locator('li', { hasText: 'Al-Baqara' }).first().getByRole('button', { name: /^Dupliquer/ }).click().catch(async () => {
      await page.getByRole('button', { name: /^Dupliquer/ }).first().click();
    });
    await page.waitForTimeout(2500);
    const { data: copies } = await admin.from('projects').select('id, document').eq('owner_id', uid).like('title', '%(copie)%');
    const copy = copies?.find((c) => (c.document as Doc).surah === 2);
    check('duplicate keeps translator and text', !!copy && (copy.document as Doc).translationSourceKey === WENN && shape(copy.document as Doc) === shape(fixed) && (await textsMatch(copy.document as Doc, WENN)));

    // ── 7. exports with each translator (customized project, audio + background video) ──
    await page.goto(`${BASE}/editor/${pB}`);
    await waitSaved(page).catch(() => undefined);
    await exportAndVerify(page, pB, '1080p', 'custom-wennerstrom', WENN);
    if (!SKIP_4K) await exportAndVerify(page, pB, '4K', 'custom-wennerstrom', WENN);
    // render uses the snapshot: switching right after queuing does not change the queued export
    await tab(page, 'Contenu');
    await switchTo(page, pB, /Bernström/, BERN);
    await exportAndVerify(page, pB, '1080p', 'custom-bernstrom', BERN, {
      switchAfterQueue: async () => {
        await tab(page, 'Contenu');
        await switchTo(page, pB, /Wennerström/, WENN);
                await waitSaved(page);
      },
    });
    const { data: lastJob } = await admin.from('render_jobs').select('document_snapshot, status').eq('project_id', pB).order('created_at', { ascending: false }).limit(1).single();
    check('snapshot isolation: job rendered with Bernström although the project switched to Wennerström while queued', (lastJob!.document_snapshot as Doc).translationSourceKey === BERN && (await storedDoc(pB)).translationSourceKey === WENN && lastJob!.status === 'succeeded');
    // back to Bernström for the 4K
    await tab(page, 'Contenu');
    await switchTo(page, pB, /Bernström/, BERN);
    if (!SKIP_4K) await exportAndVerify(page, pB, '4K', 'custom-bernstrom', BERN);

    // ── 8. failure + retry (background object removed → error → solid colour → Relancer) ──
    const d1 = await storedDoc(pB);
    await admin.storage.from('backgrounds').remove([String(d1.background.src).replace('storage://backgrounds/', '')]);
    await tab(page, 'Export');
    await page.locator('label', { hasText: 'Full HD · 1080×1920' }).first().click();
    await page.getByRole('button', { name: 'Générer la vidéo' }).first().click();
    await page.getByText('En file d’attente').first().waitFor({ timeout: 20000 });
    await runWorkerOnce();
    const errText = await page.locator('li p.text-destructive').first().textContent({ timeout: 30000 }).catch(() => null);
    check('failed export shows a French error', !!errText && errText.includes('introuvable'), errText ?? 'none');
    check('project (translator, settings) preserved after the failure', JSON.stringify(await storedDoc(pB)) === JSON.stringify(d1));
    await tab(page, 'Médias');
    await page.getByRole('button', { name: 'Couleur unie' }).first().click();
    await waitSaved(page);
    await tab(page, 'Export');
    const okBefore = await page.locator('a[href^="/api/exports/"]').count();
    await page.getByRole('button', { name: /^Relancer/ }).first().click();
    await page.getByText('En file d’attente').first().waitFor({ timeout: 20000 });
    await runWorkerOnce();
    await page.waitForFunction((n) => document.querySelectorAll('a[href^="/api/exports/"]').length > n, okBefore, { timeout: 60000 }).catch(() => undefined);
    const { data: retried } = await admin.from('render_jobs').select('document_snapshot, status').eq('project_id', pB).order('created_at', { ascending: false }).limit(1).single();
    check('retry succeeds and keeps Bernström', (await page.locator('a[href^="/api/exports/"]').count()) > okBefore && retried!.status === 'succeeded' && (retried!.document_snapshot as Doc).translationSourceKey === BERN);

    // ── 9. short project with Wennerström: 1080p + 4K ──
    await page.goto(`${BASE}/editor/${pW}`);
    await waitSaved(page).catch(() => undefined);
    await exportAndVerify(page, pW, '1080p', 'short-wennerstrom', WENN);
    if (!SKIP_4K) await exportAndVerify(page, pW, '4K', 'short-wennerstrom', WENN);

    // ── 10. legacy Swedish document (no key) — a COPY of an existing project's document, originals untouched ──
    const { data: legacy } = await admin.from('projects').select('id, title, surah_id, country_code, mode, document, updated_at').eq('country_code', 'SE').eq('mode', 'full_verse').neq('owner_id', uid);
    check('3 existing Swedish full-verse projects found, none has a key', (legacy?.length ?? 0) === 3 && legacy!.every((p) => !(p.document as Doc).translationSourceKey));
    for (const p of legacy ?? []) check(`existing project ${String(p.id).slice(0, 8)}: texts = Bernström (country default)`, await textsMatch(p.document as Doc, BERN));
    const src = legacy![0]!;
    const { data: lc } = await admin.from('projects').insert({ owner_id: uid, title: 'Legacy copy (test)', mode: src.mode, surah_id: src.surah_id, country_code: src.country_code, document: { ...(src.document as Doc), audio: null, background: { kind: 'solid', color: '#3c5a8c' } } }).select('id').single(); // media of the original owner are not readable by the test account
    await page.goto(`${BASE}/editor/${lc!.id}`);
    await tab(page, 'Contenu');
    check('legacy document opens with Bernström selected (default)', await radio(page, /Bernström/).isChecked());
    await exportAndVerify(page, lc!.id as string, '1080p', 'legacy-bernstrom', undefined);
    const { data: lj } = await admin.from('render_jobs').select('document_snapshot, status').eq('project_id', lc!.id).order('created_at', { ascending: false }).limit(1).single();
    check('legacy document exports with Bernström (no key, country default)', lj?.status === 'succeeded' && !(lj.document_snapshot as Doc).translationSourceKey && (await textsMatch(lj.document_snapshot as Doc, BERN)));
    const { data: legacyAfter } = await admin.from('projects').select('id, document, updated_at').in('id', legacy!.map((p) => p.id));
    check('existing user projects unchanged by the tests', legacy!.every((p) => { const a = legacyAfter!.find((x) => x.id === p.id); return a && a.updated_at === p.updated_at && JSON.stringify(a.document) === JSON.stringify(p.document); }));

    // ── 11. FR / UK full-verse regression ──
    await newFullVerse(page, 'France', '112', 1, 4);
    const pF = await create(page);
    const dF = await storedDoc(pF);
    check('FR full-verse: Hamidullah key + verbatim text, no selector in editor', dF.translationSourceKey === 'tanzil:fr.hamidullah' && (await textsMatch(dF, 'tanzil:fr.hamidullah')) && (await page.getByRole('radio').count()) === 0);
    await newFullVerse(page, 'Royaume-Uni', '112', 1, 4);
    const pU = await create(page);
    const dU = await storedDoc(pU);
    check('UK full-verse: Hilali key + verbatim text', dU.translationSourceKey === 'tanzil:en.hilali' && (await textsMatch(dU, 'tanzil:en.hilali')));

    // ── 12. restricted access: remove the tester from the allow-list → refused everywhere ──
    await admin.from('content_source_testers').delete().eq('source_id', wennId).eq('user_id', uid);
    try {
      await page.goto(`${BASE}/projects/new`);
      await page.getByRole('button', { name: /Versets complets/ }).click();
      await page.getByRole('button', { name: 'Suède' }).click();
      check('not allow-listed: Wennerström shown disabled with explanation', (await radio(page, /Wennerström/).isDisabled()) && (await page.getByText(/droits de diffusion non confirmés/).count()) > 0);
      await page.getByRole('group', { name: 'Traducteur' }).screenshot({ path: resolve(OUT, 'wizard-restricted.png') });
      // direct database read with the user's own session (RLS)
      const userSb = createClient(requireEnv('NEXT_PUBLIC_SUPABASE_URL'), requireEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY'), { auth: { persistSession: false } });
      const { data: lk } = await admin.auth.admin.generateLink({ type: 'magiclink', email: EMAIL });
      await userSb.auth.verifyOtp({ token_hash: lk.properties!.hashed_token, type: 'magiclink' });
      const { data: rows } = await userSb.from('verse_translations').select('text').eq('source_id', wennId).limit(5);
      const { data: bRows } = await userSb.from('verse_translations').select('text').eq('source_id', sourceIds.get(BERN)!).limit(5);
      check('not allow-listed: database returns 0 Wennerström rows (RLS), Bernström still readable', (rows?.length ?? 0) === 0 && (bRows?.length ?? 0) === 5);
      await userSb.auth.signOut();
      // server-side: export of an existing Wennerström project refused
      await page.goto(`${BASE}/editor/${pW}`);
      await tab(page, 'Export');
      await page.locator('label', { hasText: 'Full HD · 1080×1920' }).first().click();
      const jobsBefore = (await admin.from('render_jobs').select('id', { count: 'exact', head: true }).eq('project_id', pW)).count ?? 0;
      await page.getByRole('button', { name: 'Générer la vidéo' }).first().click();
      await page.waitForTimeout(4000);
      const jobsAfter = (await admin.from('render_jobs').select('id', { count: 'exact', head: true }).eq('project_id', pW)).count ?? 0;
      const shown = (await page.locator('[role="alert"], .text-destructive').allTextContents()).join(' | ');
      check('not allow-listed: export refused server-side (no job created)', jobsAfter === jobsBefore, shown.slice(0, 160));
    } finally {
      await admin.from('content_source_testers').insert({ source_id: wennId, user_id: uid, note: 'local testing — rights not confirmed' });
    }
    const { count: back } = await admin.from('content_source_testers').select('*', { count: 'exact', head: true }).eq('source_id', wennId).eq('user_id', uid);
    check('tester access restored after the refusal test', back === 1);

    // ── 13. responsive: selector on mobile ──
    const mob = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const mp = await mob.newPage();
    await signIn(mp);
    await newFullVerse(mp, 'Suède', '112', 1, 4);
    const overflowX = await mp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    const box = await mp.getByRole('group', { name: 'Traducteur' }).boundingBox();
    check('mobile 390 px: selector visible, no horizontal overflow', !overflowX && !!box && box.width <= 390);
    await mp.getByRole('group', { name: 'Traducteur' }).scrollIntoViewIfNeeded();
    await mp.screenshot({ path: resolve(OUT, 'mobile-wizard.png') });
    await mp.goto(`${BASE}/editor/${pB}`);
    await mp.getByRole('group', { name: 'Traducteur' }).waitFor({ timeout: 20000 }); // mobile: 'Contenu' is the default panel
    await mp.getByRole('group', { name: 'Traducteur' }).scrollIntoViewIfNeeded();
    check('mobile editor: translator selector reachable', await mp.getByRole('group', { name: 'Traducteur' }).isVisible());
    await mp.screenshot({ path: resolve(OUT, 'mobile-editor.png') });
    await mob.close();

    check('no uncaught page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
  } finally {
    await page.screenshot({ path: resolve(OUT, 'last-page.png') }).catch(() => undefined);
    await browser.close();
    writeFileSync(resolve(OUT, 'results.json'), JSON.stringify({ results, exports: exportsLog }, null, 2));
    if (!process.argv.includes('--keep')) {
      await cleanup(uid);
      console.log('test data removed (account kept)');
    }
  }
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nSwedish translation tests passed');
  process.exitCode = failures ? 1 : 0;
}

await main();
