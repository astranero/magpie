import { test, expect, chromium, type BrowserContext } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Own spec file, own persistent profile: theme lives in localStorage, so a
// shared context would leak the choice into other specs.
const EXT = path.resolve(__dirname, '../dist');
let context: BrowserContext;
let extensionId: string;

test.beforeAll(async () => {
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  extensionId = sw.url().split('/')[2];
});
test.afterAll(async () => { await context?.close(); });

async function panel(theme?: string, storageKey = 'vesper-theme') {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await page.evaluate(([k, t]) => {
    localStorage.removeItem('vesper-theme');
    localStorage.removeItem('magpie-theme');
    if (t) localStorage.setItem(k, t);
  }, [storageKey, theme ?? ''] as const);
  await page.reload();
  return page;
}

test('Vesper defaults to Obsidian Dark (dark-first) and switches cleanly to Crisp Light', async () => {
  const defaultPage = await panel();
  const defaultDark = await defaultPage.evaluate(() => document.documentElement.classList.contains('dark'));
  const darkBg = await defaultPage.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(defaultDark).toBe(true);
  await defaultPage.close();

  const lightPage = await panel('light');
  const lightDark = await lightPage.evaluate(() => document.documentElement.classList.contains('dark'));
  const lightBg = await lightPage.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(lightDark).toBe(false);
  expect(lightBg).not.toBe(darkBg);
  await lightPage.close();
});

test('migrates legacy magpie-theme (including retired ghibli palette) seamlessly to Vesper light', async () => {
  const page = await panel('ghibli', 'magpie-theme');
  const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
  const migrated = await page.evaluate(() => localStorage.getItem('vesper-theme'));
  expect(isDark).toBe(false);
  expect(migrated).toBe('light');
  await page.close();
});

test('Appearance picker switches between Dark and Light immediately without reload', async () => {
  const page = await panel('dark');
  await page.locator('header nav').getByRole('button', { name: /settings/i }).click();
  const lightRadio = page.getByRole('radio', { name: /Light/i }).first();
  await lightRadio.scrollIntoViewIfNeeded();
  await expect(lightRadio).toBeVisible({ timeout: 8000 });
  await lightRadio.click();
  await expect.poll(() =>
    page.evaluate(() => document.documentElement.classList.contains('dark'))
  ).toBe(false);

  const darkRadio = page.getByRole('radio', { name: /Dark/i }).first();
  await darkRadio.click();
  await expect.poll(() =>
    page.evaluate(() => document.documentElement.classList.contains('dark'))
  ).toBe(true);
  await page.close();
});
