import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { build, preview, type PreviewServer } from 'vite';
import { freePort } from './relayHarness';

// The /design guide (#266). It needs no relay: a design-mode build is served by vite preview.
// Checks: the guide stays out of a normal build, axe finds no WCAG AA violation (contrast
// included) in either theme at each density and text size, and the tokens apply per setting.

const root = path.resolve(import.meta.dirname, '..');
const designDir = path.join(root, 'dist-design');
let server: PreviewServer;
let origin = '';

function bundleText(dir: string): string {
  const assets = path.join(dir, 'assets');
  return readdirSync(assets).filter((name) => name.endsWith('.js')).map((name) => readFileSync(path.join(assets, name), 'utf8')).join('\n');
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  await build({ root, mode: 'design', logLevel: 'warn', build: { outDir: designDir, emptyOutDir: true } });
  const port = await freePort();
  server = await preview({ root, logLevel: 'warn', build: { outDir: designDir }, preview: { port, strictPort: true, host: '127.0.0.1' } });
  origin = `http://127.0.0.1:${port}`;
});

test.afterAll(async () => {
  await server?.close();
});

test('a build without VITE_ENABLE_DESIGN_ROUTE leaves the guide out', async () => {
  test.setTimeout(120_000);
  const outDir = mkdtempSync(path.join(tmpdir(), 'sigil-web-prod-'));
  const saved = process.env.VITE_ENABLE_DESIGN_ROUTE;
  delete process.env.VITE_ENABLE_DESIGN_ROUTE;
  try {
    await build({ root, mode: 'production', logLevel: 'warn', build: { outDir, emptyOutDir: true } });
    const production = bundleText(outDir);
    expect(production).not.toContain('design-page');
    expect(production).not.toContain('Sigil design guide');
    expect(bundleText(designDir)).toContain('design-page');
  } finally {
    if (saved !== undefined) process.env.VITE_ENABLE_DESIGN_ROUTE = saved;
    rmSync(outDir, { recursive: true, force: true });
  }
});

async function openGuide(page: Page, query: string) {
  await page.goto(`${origin}/design?${query}`);
  await expect(page.getByRole('heading', { name: 'Room' })).toBeVisible();
}

const COMBOS = [
  { density: 'comfortable', text: 'default', rootPx: '16px', rowSize: 16, radius: '20px' },
  { density: 'compact', text: 'default', rootPx: '16px', rowSize: 14, radius: '10px' },
  { density: 'compact', text: 'small', rootPx: '14px', rowSize: 12.25, radius: '10px' },
] as const;

for (const theme of ['dark', 'light'] as const) {
  for (const combo of COMBOS) {
    test(`${theme}, ${combo.density} + ${combo.text} text: no axe violations and tokens apply`, async ({ page }) => {
      await openGuide(page, `theme=${theme}&density=${combo.density}&text=${combo.text}`);
      const html = page.locator('html');
      await expect(html).toHaveAttribute('data-theme', theme);
      await expect(html).toHaveAttribute('data-density', combo.density);
      await expect(html).toHaveAttribute('data-text-size', combo.text);
      expect(await html.evaluate((el) => getComputedStyle(el).fontSize)).toBe(combo.rootPx);
      const row = page.locator('.timeline li[id^="message-"]').first();
      const rowStyle = await row.evaluate((el) => ({ size: parseFloat(getComputedStyle(el).fontSize), radius: getComputedStyle(el).borderTopLeftRadius }));
      expect(rowStyle.size).toBeCloseTo(combo.rowSize, 1);
      expect(rowStyle.radius).toBe(combo.radius);

      const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      const summary = results.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(' ')).join(', ')}`);
      expect(summary).toEqual([]);
    });
  }
}

test('the guide persists density and text size under sigil.density and sigil.textSize', async ({ page }) => {
  await openGuide(page, 'density=compact&text=small');
  expect(await page.evaluate(() => [localStorage.getItem('sigil.density'), localStorage.getItem('sigil.textSize')])).toEqual(['compact', 'small']);
  await page.goto(`${origin}/design`);
  await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
  await expect(page.locator('html')).toHaveAttribute('data-text-size', 'small');
  await page.getByRole('radio', { name: 'Default' }).check();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-text-size', 'default');
});

test('trust marks show by exception, each with a label, and grouping hides repeated headers', async ({ page }) => {
  await openGuide(page, 'theme=dark');
  const room = page.locator('.design-section.timeline');
  await expect(room).toMatchAriaSnapshot(`
    - heading "Room" [level=2]
  `);
  for (const label of ['Verified with pinned key', 'Signature failed', 'Held for approval', 'Unsigned', 'Not verifiable', 'Checking signature']) {
    await expect(room.getByText(label, { exact: true })).toHaveCount(1);
  }
  // The first two rows are ordinary attested rows from one sender: no mark, second header hidden.
  const first = room.locator('li[id^="message-"]').nth(0);
  const second = room.locator('li[id^="message-"]').nth(1);
  await expect(first.locator('.row-trust')).toHaveCount(0);
  await expect(second).toHaveAttribute('data-continued', 'true');
  await expect(second.locator('.meta')).toHaveCSS('position', 'absolute');
  // A trust change breaks the group: the pinned row keeps its header.
  await expect(room.locator('li[data-row-trust="pinned"]')).not.toHaveAttribute('data-continued', 'true');
});

test('amber stays on act-here controls: own rows and focus use other tokens', async ({ page }) => {
  await openGuide(page, 'theme=light');
  const accent = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--color-accent)';
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  });
  const own = page.locator('.timeline li[data-mine="true"]').first();
  const ownStyle = await own.evaluate((el) => ({ background: getComputedStyle(el).backgroundColor, rule: getComputedStyle(el).borderLeftColor }));
  expect(ownStyle.background).not.toBe(accent);
  expect(ownStyle.rule).not.toBe(accent);
  await page.getByRole('radio', { name: 'Compact' }).focus();
  await page.keyboard.press('Tab');
  const outline = await page.evaluate(() => getComputedStyle(document.activeElement!).outlineColor);
  expect(outline).not.toBe(accent);
});
