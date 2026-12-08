/**
 * Editor layout check on phone / tablet / desktop viewports (real app, approved test account):
 * for EVERY panel and EVERY focusable control, focusing it must leave it fully visible and never
 * covered by the preview. Also: no horizontal overflow, preview visible, collapse toggle works.
 * Uses a Swedish full-verse project (translation section included). Test data removed afterwards.
 * Usage: npx tsx scripts/qa/mobile-panels-check.ts [baseUrl]
 */
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { chromium, type Page } from 'playwright-core';
import { loadDotEnv, requireEnv } from '@instantreels/core/node';

loadDotEnv();
const BASE = process.argv.find((a) => a.startsWith('http')) ?? 'http://localhost:3000';
const OUT = resolve(import.meta.dirname, '../../output/sv-translations/responsive');
mkdirSync(OUT, { recursive: true });
const EMAIL = 'instantreels-e2e@example.com';
const admin = createClient(requireEnv('NEXT_PUBLIC_SUPABASE_URL'), requireEnv('SUPABASE_SECRET_KEY'), { auth: { persistSession: false, autoRefreshToken: false } });
let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const VIEWPORTS = [
  { name: 'phone-360x740', width: 360, height: 740, mobile: true },
  { name: 'phone-390x844', width: 390, height: 844, mobile: true },
  { name: 'tablet-768x1024', width: 768, height: 1024, mobile: true },
  { name: 'tablet-834x1194', width: 834, height: 1194, mobile: true },
  { name: 'desktop-1440x900', width: 1440, height: 900, mobile: false },
];
const PANELS = ['Contenu', 'Médias', 'Style', 'Marque', 'Export'];

async function signIn(page: Page) {
  const { data: link } = await admin.auth.admin.generateLink({ type: 'magiclink', email: EMAIL });
  await page.goto(`${BASE}/auth/confirm?token_hash=${encodeURIComponent(link.properties!.hashed_token)}&type=magiclink&next=/projects`);
  await page.waitForURL(/\/projects$/, { timeout: 30000 });
}

/** focus every control of the visible panel; each must be inside the panel scroller and outside the preview zone */
async function auditPanel(page: Page) {
  return page.evaluate(async () => {
    const scroller = document.getElementById('mobile-panels')!;
    const previewZone = document.getElementById('mobile-preview')!.parentElement!.parentElement!;
    const sel = 'button, input, select, textarea, a[href], [role="slider"], [role="switch"], [role="radio"]';
    const els = [...scroller.querySelectorAll<HTMLElement>(sel)].filter((e) => e.offsetParent !== null && !(e as HTMLInputElement).disabled && e.tabIndex >= 0);
    const bad: string[] = [];
    for (const el of els) {
      el.focus();
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      const r = el.getBoundingClientRect();
      const s = scroller.getBoundingClientRect();
      const p = previewZone.getBoundingClientRect();
      const visible = r.top >= s.top - 1 && r.bottom <= s.bottom + 1 && r.right > 8 && r.left < window.innerWidth - 8;
      const covered = r.top < p.bottom - 1 && r.bottom > p.top + 1;
      // what is actually painted at the control's centre must be the control (or inside it)
      // sample a point of the control that lies inside the window (wide strips scroll horizontally)
      const vl = Math.max(r.left, 0), vr = Math.min(r.right, window.innerWidth);
      const x = (vl + vr) / 2; // centre of the part of the control that is inside the window
      const hit = document.elementFromPoint(x, r.top + Math.min(r.height / 2, 8));
      const onTop = !!hit && (el === hit || el.contains(hit) || hit.contains(el) || el.closest('label')?.contains(hit) === true);
      if (!visible || covered || !onTop) bad.push(`${el.tagName.toLowerCase()}[${el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 24) ?? ''}${(el as HTMLInputElement).type ? ` type=${(el as HTMLInputElement).type}` : ''}] visible=${visible} covered=${covered} hit=${hit?.tagName}.${String(hit?.className).slice(0, 50)} r=${Math.round(r.top)}-${Math.round(r.bottom)} s=${Math.round(s.top)}-${Math.round(s.bottom)} cls=${el.className.toString().slice(0, 60)}`);
    }
    return { count: els.length, bad };
  });
}

async function main() {
  const { data: users } = await admin.auth.admin.listUsers({ perPage: 1000 });
  const uid = users.users.find((u) => u.email === EMAIL)!.id;
  const browser = await chromium.launch({ channel: process.env.RENDER_BROWSER_CHANNEL?.trim() || 'chrome' });
  let projectId: string | null = null;
  try {
    // a Swedish full-verse project (long verses → long panels)
    const setup = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const sp = await setup.newPage();
    await signIn(sp);
    await sp.goto(`${BASE}/projects/new`);
    await sp.getByRole('button', { name: /Versets complets/ }).click();
    await sp.getByRole('button', { name: 'Suède' }).click();
    await sp.getByLabel('Rechercher une sourate par numéro ou par nom').fill('2');
    await sp.locator('ul[aria-label="Sourates"] button').first().click();
    await sp.getByLabel('Du verset').fill('255');
    await sp.getByLabel('au verset').fill('257');
    await sp.getByLabel('Aperçu du texte').waitFor({ timeout: 20000 });
    await sp.getByRole('button', { name: 'Créer et générer les scènes' }).click();
    await sp.waitForURL(/\/editor\/[0-9a-f-]{36}$/, { timeout: 30000 });
    projectId = sp.url().split('/').pop()!;
    await setup.close();

    for (const vp of VIEWPORTS) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, isMobile: vp.mobile, hasTouch: vp.mobile });
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await signIn(page);
      await page.goto(`${BASE}/editor/${projectId}`);
      await page.getByText('Enregistré').first().waitFor({ timeout: 30000 });
      const overflowX = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      check(`${vp.name}: no horizontal overflow`, !overflowX);
      if (!vp.mobile || vp.width >= 1024) {
        // desktop: three columns, preview in the centre, panels in their own scroll areas
        const pv = await page.locator('main [aria-label="Aperçu de la vidéo"]').first().boundingBox();
        check(`${vp.name}: desktop preview visible (9:16)`, !!pv && pv.height > 300 && Math.abs(pv.width / pv.height - 9 / 16) < 0.02);
        check(`${vp.name}: translator selector in Contenu`, await page.getByRole('group', { name: 'Traducteur' }).first().isVisible());
        await page.screenshot({ path: resolve(OUT, `${vp.name}.png`) });
        check(`${vp.name}: no page errors`, errors.length === 0, errors.slice(0, 2).join(' | '));
        await ctx.close();
        continue;
      }
      const pz = await page.locator('#mobile-preview').boundingBox();
      check(`${vp.name}: preview visible (9:16, ≥ 25% of height)`, !!pz && pz.height >= vp.height * 0.25 - 2 && Math.abs(pz.width / pz.height - 9 / 16) < 0.02, pz ? `${Math.round(pz.width)}×${Math.round(pz.height)}` : 'none');
      for (const panel of PANELS) {
        await page.getByRole('navigation', { name: 'Panneaux' }).getByRole('button', { name: panel }).click();
        await page.waitForTimeout(300);
        const r = await auditPanel(page);
        check(`${vp.name} · ${panel}: ${r.count} controls, each fully visible and never under the preview`, r.count > 0 && r.bad.length === 0, r.bad.slice(0, 4).join(', '));
        if (panel === 'Contenu') {
          await page.getByRole('group', { name: 'Traducteur' }).scrollIntoViewIfNeeded();
          await page.screenshot({ path: resolve(OUT, `${vp.name}-contenu-traducteur.png`) });
        }
      }
      // collapse / expand
      const toggle = page.getByRole('button', { name: 'Réduire l’aperçu' });
      await toggle.click();
      await page.waitForTimeout(350);
      const small = await page.locator('#mobile-preview').boundingBox();
      const expanded = await page.getByRole('button', { name: 'Agrandir l’aperçu' }).getAttribute('aria-expanded');
      check(`${vp.name}: preview can be reduced (aria-expanded=false), panels get more room`, !!small && !!pz && small.height < pz.height * 0.7 && expanded === 'false');
      await page.screenshot({ path: resolve(OUT, `${vp.name}-reduced.png`) });
      await page.getByRole('button', { name: 'Agrandir l’aperçu' }).click();
      check(`${vp.name}: no page errors`, errors.length === 0, errors.slice(0, 2).join(' | '));
      await ctx.close();
    }
  } finally {
    await browser.close();
    if (projectId) await admin.from('projects').delete().eq('id', projectId);
    await admin.from('projects').delete().eq('owner_id', uid);
  }
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nlayout check passed');
  process.exitCode = failures ? 1 : 0;
}

await main();
