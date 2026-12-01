// End-to-end check in a headless browser, plus screenshots for the Devpost gallery.
//   node tools/e2e.mjs <chrome-executable> [screenshot-dir]
import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const require = createRequire(import.meta.url);
const M = require('../meta.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [executablePath, shotDir] = process.argv.slice(2);
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}/`;
if (shotDir) await mkdir(shotDir, { recursive: true });

const server = spawn(process.execPath, [path.join(root, 'tools', 'serve.mjs'), String(PORT)], { windowsHide: true, stdio: 'pipe' });
await new Promise((ok) => server.stdout.once('data', ok));

const failures = [];
const check = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) failures.push(msg); };
const browser = await chromium.launch({ headless: true, executablePath });
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1.5, acceptDownloads: true, colorScheme: 'light', reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const requests = [];
  const consoleErrors = [];
  page.on('request', (r) => requests.push(r.url()));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));

  await page.goto(BASE);
  check(await page.locator('h1').isVisible(), 'page loads with a heading');
  check((await page.locator('.sample-btn').count()) === 4, 'four sample buttons');
  const cta = await page.locator('#chooseLabel').boundingBox();
  check(cta && cta.y + cta.height <= 800, 'the Choose photos button is visible in the first 1280x800 screen');
  if (shotDir) await page.screenshot({ path: path.join(shotDir, '01-start.png') });

  // 1. The risky motion photo
  await page.locator('.sample-btn', { hasText: 'Sneakers for sale' }).click();
  const card = page.locator('.card').first();
  await card.waitFor();
  check(/high-risk/.test(await card.locator('.card-status').textContent()), 'motion photo is tagged high-risk');
  const titles = await card.locator('.f-title').allTextContents();
  for (const t of ['The exact place it was taken', 'A hidden preview image', 'Extra data after the picture', "A person's name", 'When it was taken']) check(titles.includes(t), 'shows: ' + t);
  check(await card.locator('.preview img').evaluate((i) => i.complete && i.naturalWidth > 0), 'photo preview renders');
  check(await card.locator('.thumb-box img').evaluate((i) => i.complete && i.naturalWidth > 0), 'hidden preview image renders');
  const preview = await card.locator('.preview img').evaluate((i) => [i.naturalWidth, i.naturalHeight]);
  check(preview[0] > preview[1], 'rotated photo is shown upright (landscape) using its orientation flag');
  check(/0 hidden|hidden details found/.test(await page.locator('#announce').textContent()), 'screen reader announcement is set');
  if (shotDir) { await card.scrollIntoViewIfNeeded(); await page.evaluate(() => window.scrollTo(0, document.querySelector('.card').getBoundingClientRect().top + window.scrollY - 16)); await page.screenshot({ path: path.join(shotDir, '02-findings.png') }); }

  await card.getByRole('button', { name: 'Remove hidden details' }).click();
  const verify = card.locator('.verify');
  await verify.waitFor();
  const vt = await verify.textContent();
  check(/0 of \d+ hidden details left/.test(vt), 'verification says 0 hidden details left: ' + (vt.match(/0 of \d+/) || [''])[0]);
  check(/rotation flag/.test(vt), 'verification says the rotation flag was kept');
  const [dl] = await Promise.all([page.waitForEvent('download'), verify.getByRole('link', { name: 'Download clean copy' }).click()]);
  check(dl.suggestedFilename() === 'photo-1-unpinned.jpg', 'download has a neutral name: ' + dl.suggestedFilename());
  const saved = await readFile(await dl.path());
  const after = M.analyze(new Uint8Array(saved), dl.suggestedFilename());
  check(!after.error && M.hiddenFindings(after).length === 0, 'downloaded file re-checked in Node: no hidden details');
  const orig = await readFile(path.join(root, 'samples', 'PXL_20261117_074215123.MP.jpg'));
  check(M.pictureFingerprint(saved).hash === M.pictureFingerprint(orig).hash, 'downloaded file has the same picture data as the original');
  if (shotDir) { await page.evaluate(() => document.querySelector('.verify').scrollIntoView({ block: 'center' })); await page.screenshot({ path: path.join(shotDir, '03-cleaned.png') }); }

  // 2. Cropped photo uploaded through the real file input
  await page.locator('#file').setInputFiles(path.join(root, 'samples', 'desk-lamp-listing.jpg'));
  const c2 = page.locator('.card').first();
  await c2.locator('.card-name', { hasText: 'desk-lamp-listing.jpg' }).waitFor();
  check((await c2.locator('.f-title').allTextContents()).includes('A hidden preview image'), 'uploaded cropped photo: hidden preview found');
  check(!(await c2.locator('.f-title').allTextContents()).includes('The exact place it was taken'), 'uploaded cropped photo: no location claimed');
  if (shotDir) { await page.evaluate(() => window.scrollTo(0, document.querySelector('.card').getBoundingClientRect().top + window.scrollY - 16)); await page.screenshot({ path: path.join(shotDir, '04-hidden-preview.png') }); }

  // 3. Nothing hidden, 4. damaged file
  await page.locator('.sample-btn', { hasText: 'Screenshot' }).click();
  check((await page.locator('.card').first().locator('.card-status').textContent()) === 'Nothing hidden', 'screenshot: Nothing hidden');
  await page.locator('.sample-btn', { hasText: 'Damaged download' }).click();
  const c4 = page.locator('.card').first();
  check((await c4.locator('.card-status').textContent()) === 'Not changed', 'damaged file: Not changed');
  check(/cut off/.test(await c4.locator('.error-note').textContent()), 'damaged file: explains it is cut off');
  check((await c4.getByRole('button').count()) === 0, 'damaged file: no clean button offered');
  if (shotDir) { await page.evaluate(() => window.scrollTo(0, document.querySelector('.results').getBoundingClientRect().top + window.scrollY - 16)); await page.screenshot({ path: path.join(shotDir, '05-edge-cases.png') }); }

  // The page must not be able to send anything.
  const blocked = await page.evaluate(async () => {
    const seen = [];
    document.addEventListener('securitypolicyviolation', (e) => seen.push(e.effectiveDirective));
    const tries = [
      fetch('https://example.com/upload', { method: 'POST', mode: 'no-cors', body: 'x' }).then(() => 'sent', () => 'blocked'),
      fetch('/samples.js').then(() => 'sent', () => 'blocked'),
      new Promise((ok) => { try { navigator.sendBeacon('https://example.com/b', 'x') ? ok('sent?') : ok('blocked'); } catch { ok('blocked'); } }),
    ];
    const results = await Promise.all(tries);
    await new Promise((r) => setTimeout(r, 200));
    return { results, seen };
  });
  check(blocked.results[0] === 'blocked' && blocked.results[1] === 'blocked', 'fetch to another site and to its own server are both blocked: ' + blocked.results.join(','));
  check(blocked.seen.filter((d) => d === 'connect-src').length >= 2, 'the browser reports connect-src policy violations: ' + blocked.seen.join(','));
  const offsite = requests.filter((u) => !u.startsWith(BASE) && !u.startsWith('blob:') && !u.startsWith('data:'));
  check(offsite.length === 0, 'no request left 127.0.0.1 (' + offsite.length + ')');
  const realErrors = consoleErrors.filter((e) => !/example\.com|Content Security Policy|Failed to fetch/i.test(e));
  check(realErrors.length === 0, 'no console errors' + (realErrors.length ? ': ' + realErrors.join(' | ') : ''));

  // Clear all
  await page.getByRole('button', { name: 'Clear all' }).click();
  check((await page.locator('.card').count()) === 0, 'Clear all removes every card');

  // Phone width
  const mob = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 2, colorScheme: 'light', reducedMotion: 'reduce' });
  const mp = await mob.newPage();
  await mp.goto(BASE);
  await mp.locator('.sample-btn', { hasText: 'Sneakers for sale' }).click();
  await mp.locator('.card').first().getByRole('button', { name: 'Remove hidden details' }).click();
  const overflow = await mp.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(overflow <= 0, '375px: no horizontal overflow (' + overflow + ')');
  if (shotDir) { await mp.evaluate(() => window.scrollTo(0, document.querySelector('.card').getBoundingClientRect().top + window.scrollY - 8)); await mp.screenshot({ path: path.join(shotDir, '06-phone.png') }); }

  // Dark mode renders
  const dark = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark', reducedMotion: 'reduce' });
  const dp = await dark.newPage();
  await dp.goto(BASE);
  const bg = await dp.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check(bg === 'rgb(25, 25, 24)', 'dark mode background applied: ' + bg);
} finally {
  await browser.close();
  server.kill();
}
console.log(failures.length ? `\n${failures.length} FAILED` : '\nALL PASSED');
process.exit(failures.length ? 1 : 0);
