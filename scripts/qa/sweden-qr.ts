/**
 * End-to-end test of the official Al-Huda International Sweden QR code on the real app, real Supabase
 * and the real render worker (approved test account). Covers: asset integrity + payload, wizard,
 * live preview (decoded from a screenshot), customization (size, position, visibility), translator
 * switching, save / reload / duplicate, word-by-word Swedish project, existing Swedish projects
 * (COPIES only; originals untouched), 1080p + 4K exports with the QR decoded from extracted frames
 * at full size and at phone scale, France/UK branding unchanged. Test data removed afterwards.
 * Usage: npx tsx scripts/qa/sweden-qr.ts [baseUrl] [--skip-4k]
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import jsQRModule from 'jsqr';
import { chromium, type Page } from 'playwright-core';
import { PNG } from 'pngjs';
import { loadDotEnv, requireEnv } from '@instantreels/core/node';
import { ffmpeg, ffprobe } from '../../apps/worker/src/media/ffmpeg.ts';

loadDotEnv();
const BASE = process.argv.find((a) => a.startsWith('http')) ?? 'http://localhost:3000';
const SKIP_4K = process.argv.includes('--skip-4k');
const ROOT = resolve(import.meta.dirname, '../..');
const OUT = resolve(ROOT, 'output/sv-qr');
mkdirSync(OUT, { recursive: true });
const EMAIL = 'instantreels-e2e@example.com';
const SE_QR = 'bundled://qr/se.jpg';
const SE_URL = 'https://whatsapp.com/channel/0029Vb9AsB7A89MdW56vG32Y';
const SE_SHA = '733c4ce63815a8d3f757bc0acd902555a3d2e37672da434916f55315a3180206';
const BERN = 'tanzil:sv.bernstrom';
const WENN = 'ssfu:sv.wennerstrom-2023';
const admin = createClient(requireEnv('NEXT_PUBLIC_SUPABASE_URL'), requireEnv('SUPABASE_SECRET_KEY'), { auth: { persistSession: false, autoRefreshToken: false } });
const jsQR = ((jsQRModule as unknown as { default?: unknown }).default ?? jsQRModule) as (d: Uint8ClampedArray, w: number, h: number) => { data: string } | null;

type Doc = Record<string, any>;
/** key-order independent JSON (jsonb does not keep key order) */
const canon = (v: unknown): string => JSON.stringify(v, (_k: string, x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));
let failures = 0;
const results: { name: string; ok: boolean; detail: string }[] = [];
const exportsLog: Record<string, unknown>[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const decodePng = (file: string) => {
  const img = PNG.sync.read(readFileSync(file));
  return jsQR(new Uint8ClampedArray(img.data), img.width, img.height)?.data ?? null;
};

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
async function storedDoc(id: string): Promise<Doc> {
  return (await admin.from('projects').select('document').eq('id', id).single()).data!.document as Doc;
}
async function waitSaved(page: Page) {
  await page.waitForFunction(() => [...document.querySelectorAll('header [role="status"]')].some((e) => e.textContent?.includes('Enregistré')), null, { timeout: 30000 });
}
async function waitStored(id: string, pred: (d: Doc) => boolean) {
  for (let i = 0; i < 60; i++) {
    if (pred(await storedDoc(id))) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
const tab = (page: Page, name: string) => page.getByRole('tab', { name }).first().click();
async function setSlider(page: Page, label: string, target: number) {
  const thumb = page.locator(`[role="slider"][aria-label="${label}"]`).first();
  await thumb.scrollIntoViewIfNeeded();
  await thumb.focus();
  for (let i = 0; i < 600; i++) {
    const now = Number(await thumb.getAttribute('aria-valuenow'));
    if (Math.abs(now - target) < 1e-6) return;
    await page.keyboard.press(now < target ? 'ArrowRight' : 'ArrowLeft');
  }
  throw new Error(`slider ${label} cannot reach ${target}`);
}
async function newFullVerse(page: Page, country: string, surah: string, from: number, to: number, translator?: RegExp, mode = /Versets complets/) {
  await page.goto(`${BASE}/projects/new`);
  await page.getByRole('button', { name: mode }).click();
  await page.getByRole('button', { name: country }).click();
  if (translator) await page.getByRole('radio', { name: translator }).first().check();
  await page.getByLabel('Rechercher une sourate par numéro ou par nom').fill(surah);
  await page.locator('ul[aria-label="Sourates"] button').first().click();
  await page.getByLabel('Du verset').fill(String(from));
  await page.getByLabel('au verset').fill(String(to));
  await page.getByLabel('Aperçu du texte').waitFor({ timeout: 20000 });
  await page.waitForTimeout(800);
}
async function create(page: Page) {
  await page.getByRole('button', { name: 'Créer et générer les scènes' }).click();
  await page.waitForURL(/\/editor\/[0-9a-f-]{36}$/, { timeout: 30000 });
  await waitSaved(page);
  return page.url().split('/').pop()!;
}
/** decode the QR shown in the live preview (screenshot of the QR element, upscaled) */
async function previewQr(page: Page, tag: string): Promise<string | null> {
  const qr = page.locator('main [aria-label="Aperçu de la vidéo"] [data-role="qr"]').first();
  if (!(await qr.count())) return null;
  const raw = resolve(OUT, `preview-${tag}-raw.png`);
  await qr.screenshot({ path: raw });
  const png = resolve(OUT, `preview-${tag}.png`);
  await ffmpeg(['-y', '-i', raw, '-vf', 'pad=iw+60:ih+60:30:30:white', png]);
  return decodePng(png);
}
/** sha256 of the QR image actually served to the browser preview */
async function previewQrSha(page: Page): Promise<string | null> {
  const src = await page.locator('main [aria-label="Aperçu de la vidéo"] [data-role="qr"] img').first().getAttribute('src').catch(() => null);
  if (!src) return null;
  const res = await page.request.get(new URL(src, BASE).toString());
  return createHash('sha256').update(await res.body()).digest('hex');
}

async function exportAndVerify(page: Page, projectId: string, label: '1080p' | '4K', tag: string) {
  await tab(page, 'Export');
  await page.locator('label', { hasText: label === '4K' ? '4K · 2160×3840' : 'Full HD · 1080×1920' }).first().click();
  const before = await page.locator('a[href^="/api/exports/"]').count();
  await page.getByRole('button', { name: 'Générer la vidéo' }).first().click();
  await page.getByText('En file d’attente').first().waitFor({ timeout: 20000 });
  const { data: job } = await admin.from('render_jobs').select('id, preset, document_snapshot').eq('project_id', projectId).order('created_at', { ascending: false }).limit(1).single();
  const snap = job!.document_snapshot as Doc;
  const t0 = Date.now();
  const code = await runWorkerOnce();
  const { data: jr } = await admin.from('render_jobs').select('status, error').eq('id', job!.id).single();
  const { data: ev } = await admin.from('exported_videos').select('validation').eq('render_job_id', job!.id).maybeSingle();
  await page.waitForFunction((n) => document.querySelectorAll('a[href^="/api/exports/"]').length > n, before, { timeout: 60000 }).catch(() => undefined);
  const href = (await page.locator('a[href^="/api/exports/"]').count()) > before ? await page.locator('a[href^="/api/exports/"]').first().getAttribute('href') : null;
  check(`${tag} ${label}: export succeeded (worker QR validation included)`, code === 0 && jr?.status === 'succeeded' && !!href, `job ${jr?.status}${jr?.error ? ` ${canon(jr.error).slice(0, 200)}` : ''}, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  if (!href) return;
  type Chk = { name: string; pass: boolean; detail: string };
  const val = ev?.validation as Chk[] | { checks?: Chk[] } | null;
  const qrChecks = (Array.isArray(val) ? val : (val?.checks ?? [])).filter((c) => /QR/.test(c.name));
  check(`${tag} ${label}: worker ran QR checks on the export`, qrChecks.length > 0, `${qrChecks.length} check(s)`);
  if (qrChecks.length) check(`${tag} ${label}: worker QR checks (${qrChecks.length}) all pass`, qrChecks.every((c) => c.pass), qrChecks.map((c) => `${c.name}: ${c.detail}`).join(' | ').slice(0, 300));
  const file = resolve(OUT, `${tag}-${label}.mp4`);
  writeFileSync(file, await (await page.request.get(BASE + href)).body());
  const pr = await ffprobe(file, true);
  const v = pr.streams.find((s) => s.codec_type === 'video');
  const W = label === '4K' ? 2160 : 1080;
  check(`${tag} ${label}: ${W}×${(W * 16) / 9} H.264 (no downgrade)`, v?.width === W && v?.height === (W * 16) / 9 && v?.codec_name === 'h264');
  // our own decoding on extracted frames: full frame, QR crop, phone scale
  const q = snap.branding.qr;
  const k = W / 1080;
  const mid = Math.floor(snap.totalFrames / 2) / snap.fps;
  const frame = resolve(OUT, `${tag}-${label}-frame.png`);
  await ffmpeg(['-y', '-ss', mid.toFixed(3), '-i', file, '-frames:v', '1', frame]);
  const x = Math.round((q.centerX - q.size / 2 - 20) * k), size = Math.round((q.size + 40) * k), y = Math.round(((1920 - q.bottom - q.size) - 20) * k);
  const crop = resolve(OUT, `${tag}-${label}-qr.png`);
  await ffmpeg(['-y', '-i', frame, '-vf', `crop=${size}:${size}:${x}:${y}`, crop]);
  const fullDec = decodePng(frame);
  const cropDec = decodePng(crop);
  const phone = resolve(OUT, `${tag}-${label}-phone720.png`);
  await ffmpeg(['-y', '-i', frame, '-vf', 'scale=720:1280:flags=area', phone]);
  const phoneDec = decodePng(phone);
  check(`${tag} ${label}: QR decoded from the exported frame = original URL (frame / crop / 720×1280)`, cropDec === SE_URL && (fullDec === SE_URL || fullDec === null) && phoneDec === SE_URL, `crop=${cropDec} full=${fullDec} phone=${phoneDec} · QR ${q.size}px@1080`);
  exportsLog.push({ tag, label, translator: snap.translationSourceKey ?? 'default', qrSize: q.size, qrCenterX: q.centerX, qrBottom: q.bottom, width: v?.width, height: v?.height, durationS: Number(pr.format.duration).toFixed(2), sizeMB: (Number(pr.format.size) / 2 ** 20).toFixed(1), decodedCrop: cropDec, decodedPhone720: phoneDec });
}

async function main() {
  // ── asset integrity ──
  const sha = createHash('sha256').update(readFileSync(resolve(ROOT, 'assets/branding/qr/se.jpg'))).digest('hex');
  check('asset assets/branding/qr/se.jpg byte-identical to the supplied image', sha === SE_SHA, sha.slice(0, 16));
  const webSha = createHash('sha256').update(readFileSync(resolve(ROOT, 'apps/web/public/branding/qr/se.jpg'))).digest('hex');
  check('web copy identical to the asset', webSha === SE_SHA);
  const src = resolve(OUT, 'asset.png');
  await ffmpeg(['-y', '-i', resolve(ROOT, 'assets/branding/qr/se.jpg'), '-vf', 'pad=iw+80:ih+80:40:40:white', src]);
  check('asset decodes to the WhatsApp channel URL', decodePng(src) === SE_URL);
  const { data: qa } = await admin.from('qr_assets').select('country_code, decoded_payload, status, storage_path, ec_level').eq('is_current', true).order('country_code');
  check('qr_assets: SE active with the same payload; FR unchanged; UK placeholder', canon(qa) === canon([
    { country_code: 'FR', decoded_payload: 'https://qr.codes/FGWXbJ', status: 'active', storage_path: 'bundled/qr/fr.jpg', ec_level: 'H' },
    { country_code: 'SE', decoded_payload: SE_URL, status: 'active', storage_path: 'bundled/qr/se.jpg', ec_level: 'M' },
    { country_code: 'UK', decoded_payload: null, status: 'placeholder', storage_path: null, ec_level: null },
  ]), canon(qa));

  const { data: users } = await admin.auth.admin.listUsers({ perPage: 1000 });
  const uid = users.users.find((u) => u.email === EMAIL)!.id;
  await cleanup(uid);
  const { data: legacyBefore } = await admin.from('projects').select('id, document, updated_at').eq('country_code', 'SE').neq('owner_id', uid).order('id');

  const browser = await chromium.launch({ channel: process.env.RENDER_BROWSER_CHANNEL?.trim() || 'chrome' });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 3 }); // high-density screen, like phones / Retina
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('dialog', (d) => void d.accept());
  try {
    const { data: link } = await admin.auth.admin.generateLink({ type: 'magiclink', email: EMAIL });
    await page.goto(`${BASE}/auth/confirm?token_hash=${encodeURIComponent(link.properties!.hashed_token)}&type=magiclink&next=/projects`);
    await page.waitForURL(/\/projects$/, { timeout: 30000 });

    // ── creation (Bernström, default QR) ──
    await newFullVerse(page, 'Suède', '112', 1, 4, /Bernström/);
    const step2 = (await page.locator('#step-2').locator('..').textContent()) ?? '';
    check('wizard: Sweden → "Al-Huda International Sweden", no "QR en attente"', step2.includes('Al-Huda International Sweden') && !step2.includes('en attente'));
    await page.screenshot({ path: resolve(OUT, 'wizard-sweden.png') });
    const pB = await create(page);
    let d = await storedDoc(pB);
    check('created project: label + Swedish QR at default size/position', d.branding.label === 'Al-Huda International Sweden' && canon(d.branding.qr) === canon({ visible: true, src: SE_QR, size: 150, centerX: 540, bottom: 132 }), canon(d.branding.qr));
    await page.getByRole('button', { name: /Scène 2 :/ }).first().click();
    const pv = await previewQr(page, 'default');
    check('live preview: QR image is the Swedish file and decodes to the URL', (await page.locator('main [aria-label="Aperçu de la vidéo"] [data-role="qr"] img').first().getAttribute('src'))?.includes('/branding/qr/se.jpg') === true && pv === SE_URL && (await previewQrSha(page)) === SE_SHA, `decoded=${pv}`);
    await page.locator('main').first().screenshot({ path: resolve(OUT, 'editor-default-qr.png') });

    // ── translator switch: QR unchanged ──
    await tab(page, 'Contenu');
    const brandingBefore = canon(d.branding);
    await page.getByRole('radio', { name: /Wennerström/ }).first().check();
    check('switch to Wennerström: QR and branding unchanged', await waitStored(pB, (x) => x.translationSourceKey === WENN) && canon((await storedDoc(pB)).branding) === brandingBefore);
    await waitSaved(page);
    await page.getByRole('radio', { name: /Bernström/ }).first().check();
    check('switch back to Bernström: QR and branding unchanged', await waitStored(pB, (x) => x.translationSourceKey === BERN) && canon((await storedDoc(pB)).branding) === brandingBefore);
    await waitSaved(page);

    // ── customization through the UI (size, position, visibility) ──
    await tab(page, 'Marque');
    await setSlider(page, 'Taille du QR', 200);
    await setSlider(page, 'Position horizontale du QR', 760);
    await setSlider(page, 'Distance du QR au bas', 220);
    const sw = page.locator('#qr-on').first();
    await sw.click(); // hide
    await waitSaved(page);
    const hidden = await waitStored(pB, (x) => x.branding.qr?.visible === false);
    check('QR can be hidden', hidden && (await page.locator('main [aria-label="Aperçu de la vidéo"] [data-role="qr"]').count()) === 0);
    await sw.click(); // show again
    const custom = await waitStored(pB, (x) => canon(x.branding.qr) === canon({ visible: true, src: SE_QR, size: 200, centerX: 760, bottom: 220 }));
    await waitSaved(page);
    check('QR size 200, X 760, bottom 220, visible — saved', custom, canon((await storedDoc(pB)).branding.qr));
    await page.getByRole('button', { name: /Scène 2 :/ }).first().click();
    const pvC = await previewQr(page, 'custom');
    check('live preview of the customized QR decodes to the URL', pvC === SE_URL, `decoded=${pvC}`);
    await page.locator('main').first().screenshot({ path: resolve(OUT, 'editor-custom-qr.png') });
    // translator switch keeps the customized QR
    await tab(page, 'Contenu');
    await page.getByRole('radio', { name: /Wennerström/ }).first().check();
    check('switch with a customized QR: settings kept', await waitStored(pB, (x) => x.translationSourceKey === WENN) && canon((await storedDoc(pB)).branding.qr) === canon({ visible: true, src: SE_QR, size: 200, centerX: 760, bottom: 220 }));
    await waitSaved(page);
    // reload
    await page.reload();
    await waitSaved(page);
    await tab(page, 'Marque');
    const sizeNow = Number(await page.locator('[role="slider"][aria-label="Taille du QR"]').first().getAttribute('aria-valuenow'));
    check('reload: customized QR restored in the UI and the document', sizeNow === 200 && (await storedDoc(pB)).branding.qr.centerX === 760);

    // ── duplicate ──
    await page.goto(`${BASE}/projects`);
    await page.getByRole('button', { name: /^Dupliquer/ }).first().click();
    await page.waitForTimeout(2500);
    const { data: copies } = await admin.from('projects').select('id, document').eq('owner_id', uid).like('title', '%(copie)%');
    check('duplicate keeps the customized Swedish QR and translator', !!copies?.length && canon((copies[0]!.document as Doc).branding) === canon((await storedDoc(pB)).branding) && (copies[0]!.document as Doc).translationSourceKey === WENN);

    // ── exports: customized (Wennerström, QR 200) and default (Bernström, QR 150) ──
    await page.goto(`${BASE}/editor/${pB}`);
    await waitSaved(page);
    await exportAndVerify(page, pB, '1080p', 'custom-wennerstrom');
    if (!SKIP_4K) await exportAndVerify(page, pB, '4K', 'custom-wennerstrom');
    await newFullVerse(page, 'Suède', '112', 1, 4, /Bernström/);
    const pD = await create(page);
    await exportAndVerify(page, pD, '1080p', 'default-bernstrom');
    if (!SKIP_4K) await exportAndVerify(page, pD, '4K', 'default-bernstrom');

    // ── Swedish word-by-word project ──
    await newFullVerse(page, 'Suède', '1', 1, 7, undefined, /Mot à mot/);
    const pW = await create(page);
    check('Swedish word-by-word project: Swedish QR', canon((await storedDoc(pW)).branding.qr) === canon({ visible: true, src: SE_QR, size: 150, centerX: 540, bottom: 132 }));

    // ── existing Swedish projects (copies; originals untouched) ──
    let upgraded = 0;
    for (const p of legacyBefore ?? []) {
      const doc = p.document as Doc;
      const copyDoc = { ...doc, audio: null, background: { kind: 'solid', color: '#3c5a8c' } };
      const { data: lc } = await admin.from('projects').insert({ owner_id: uid, title: 'Legacy SE copy (test)', mode: doc.mode, surah_id: doc.surah, country_code: 'SE', document: copyDoc }).select('id').single();
      const hadQr = doc.branding.qr !== null;
      await page.goto(`${BASE}/editor/${lc!.id}`);
      const ok = await waitStored(lc!.id as string, (x) => x.branding.qr?.src === SE_QR);
      const after = await storedDoc(lc!.id as string);
      const rest = (x: Doc) => canon({ ...x, branding: { ...x.branding, qr: null } });
      if (ok && !hadQr && rest(after) === rest(copyDoc) && after.branding.qr.size === 150) upgraded++;
      else console.log(`    legacy ${String(p.id).slice(0, 8)}: hadQr=${hadQr} ok=${ok}`);
    }
    check(`existing Swedish projects (${legacyBefore?.length} copies): QR added at default settings on opening, everything else unchanged, saved`, upgraded === (legacyBefore?.length ?? -1));
    await page.locator('main').first().screenshot({ path: resolve(OUT, 'legacy-copy-qr.png') });
    const { data: legacyAfter } = await admin.from('projects').select('id, document, updated_at').eq('country_code', 'SE').neq('owner_id', uid).order('id');
    check('original user projects untouched', canon(legacyAfter) === canon(legacyBefore));

    // ── France / UK branding unchanged ──
    await newFullVerse(page, 'France', '112', 1, 4);
    const pF = await create(page);
    check('France project: French QR unchanged', (await storedDoc(pF)).branding.qr?.src === 'bundled://qr/fr.jpg');
    await newFullVerse(page, 'Royaume-Uni', '112', 1, 4);
    const pU = await create(page);
    check('UK project: no QR (placeholder), label Al-Huda International UK', (await storedDoc(pU)).branding.qr === null && (await storedDoc(pU)).branding.label === 'Al-Huda International UK');
    check('no uncaught page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
  } finally {
    await page.screenshot({ path: resolve(OUT, 'last-page.png') }).catch(() => undefined);
    await browser.close();
    writeFileSync(resolve(OUT, 'results.json'), JSON.stringify({ results, exports: exportsLog }, null, 2));
    await cleanup(uid);
    console.log('test data removed (account kept)');
  }
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nSweden QR tests passed');
  process.exitCode = failures ? 1 : 0;
}

await main();
