// Run against `bun run dev -- --host 127.0.0.1`.
// PLAYWRIGHT_MODULE can point to an existing Playwright installation.
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL });
const base = process.env.TEST_BASE_URL || 'http://127.0.0.1:1420';
try {
  for (const locale of ['en-US', 'id-ID']) {
    const context = await browser.newContext({ locale });
    const page = await context.newPage();
    const indo = locale === 'id-ID';
    const install = () => page.getByRole('button', { name: indo ? 'Pasang plugin DSH' : 'Install DSH plugins', exact: true });
    const open = async (scenario = '') => {
      await page.goto(`${base}/?offline&pluginInstall=${scenario}`);
      await install().waitFor({ timeout: 5000 });
    };
    await open();
    assert.match(await page.getByRole('dialog').innerText(), indo ? /Belum terpasang/ : /Not installed/);
    await install().click();
    await page.getByRole('button', { name: indo ? 'Memasang…' : 'Installing…', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: indo ? 'Uji koneksi' : 'Test connection', exact: true }).isDisabled(), true);
    await page.getByText(indo ? 'Diperiksa · Daring' : 'Checked · Online', { exact: true }).waitFor();
    assert.equal(await install().count(), 0);
    for (const [scenario, en, id] of [['update', 'Update available', 'Pembaruan tersedia'], ['installed', 'Installed', 'Terpasang']]) {
      await open(scenario);
      assert.match(await page.getByRole('dialog').innerText(), new RegExp(indo ? id : en));
    }
    await open('missing');
    assert.equal(await install().isDisabled(), true);
    assert.match(await page.getByRole('dialog').innerText(), indo ? /tidak tersedia/ : /unavailable/);
    await open('waiting');
    await install().click();
    await page.getByText(indo ? 'Diperiksa · Luring' : 'Checked · Offline', { exact: true }).waitFor();
    assert.equal(await install().isEnabled(), true);
    await open('error');
    await install().click();
    await page.getByRole('alert').waitFor();
    assert.equal(await page.getByRole('alert').innerText(), 'DSH_NOT_FOUND: DSH Desktop was not found (demo).');
    assert.equal(await install().isEnabled(), true);
    await page.getByRole('button', { name: indo ? 'Lanjutkan hanya dengan agen eksternal' : 'Continue external-only', exact: false }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('agent-monitor.demo.v2')).includeExternal), true);
    await context.close();
    console.log(`PASS wizard install: ${locale} success, busy, status, missing resources, offline after install, error, external-only`);
  }
} finally { await browser.close(); }
