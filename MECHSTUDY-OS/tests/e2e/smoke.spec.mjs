import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { _electron as electron } from 'playwright-core';

const require = createRequire(import.meta.url);
const appDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function parseRgb(rgbStr) {
  const m = String(rgbStr || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function relativeLuminance([r, g, b]) {
  const toLin = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
}

function contrastRatio(rgbA, rgbB) {
  const l1 = relativeLuminance(rgbA);
  const l2 = relativeLuminance(rgbB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

test('MECHSTUDY OS E2E smoke: isolation, dark dropdown contrast >= 7:1, RTU<->GATE switch & core pages', async () => {
  const electronExe = require('electron');
  const tmpUserDir = mkdtempSync(join(tmpdir(), 'mechstudy-e2e-'));
  const isolatedDb = join(tmpUserDir, 'data', 'mechstudy.db');

  const electronApp = await electron.launch({
    executablePath: electronExe,
    args: [
      appDir,
      `--user-data-dir=${tmpUserDir}`,
      ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : []),
    ],
    env: {
      ...process.env,
      APPDATA: tmpUserDir,
      MECHSTUDY_DB_PATH: isolatedDb,
      MECHSTUDY_ALLOW_MULTI_INSTANCE: '1',
    },
  });

  const pageErrors = [];
  const fatalConsoleErrors = [];

  try {
    const page = await electronApp.firstWindow();
    await page.setViewportSize({ width: 1366, height: 820 });

    page.on('pageerror', (err) => {
      pageErrors.push(err?.message || String(err));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const txt = msg.text();
        if (/React|Hook|Uncaught|TypeError|ReferenceError|no such column/i.test(txt)) {
          fatalConsoleErrors.push(txt);
        }
      }
    });

    await page.waitForFunction(() => Boolean(window.api && window.api.app && window.api.whiteboard), {
      timeout: 30000,
    });

    const appInfo = await page.evaluate(async () => await window.api.app.info());
    const activeDbLoc = String(appInfo?.paths?.dbPath || appInfo?.paths?.dataDir || appInfo?.paths?.db || '');
    assert.ok(
      activeDbLoc.toLowerCase().startsWith(tmpUserDir.toLowerCase()),
      `Expected isolated temp DB path inside ${tmpUserDir}, got ${JSON.stringify(appInfo?.paths)}`,
    );

    // Dismiss initial track chooser modal cleanly if visible
    const startupModal = page.locator('[data-testid="startup-mode-modal"]');
    await startupModal.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    if (await startupModal.isVisible().catch(() => false)) {
      await startupModal.locator('button').first().click();
      await startupModal.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    }

    // Check dark mode & <select>/<option> contrast inside Whiteboard Tutor
    await page.getByRole('button', { name: /AI Tutor/i }).first().click();
    await page.waitForTimeout(300);
    await page.getByRole('button', { name: /Pencil Whiteboard|Whiteboard/i }).first().click();
    await page.waitForSelector('[data-testid="whiteboard-tutor-view"]', { timeout: 12000 });

    const darkAudit = await page.evaluate(() => {
      const htmlTheme = document.documentElement.getAttribute('data-theme');
      const colorScheme = getComputedStyle(document.documentElement).colorScheme;
      const sel = document.querySelector('[data-testid="whiteboard-subject-select"]');
      const opt = sel?.querySelector('option');
      const selStyle = sel ? getComputedStyle(sel) : null;
      const optStyle = opt ? getComputedStyle(opt) : null;
      const toolbar = document.querySelector('[data-testid="whiteboard-toolbar"]');
      const optLabels = Array.from(sel?.querySelectorAll('option') || []).map(o => o.textContent || '');
      const optgroups = Array.from(sel?.querySelectorAll('optgroup') || []).map(g => g.getAttribute('label') || '');
      return {
        htmlTheme,
        colorScheme,
        selBg: selStyle?.backgroundColor || '',
        selFg: selStyle?.color || '',
        optBg: optStyle?.backgroundColor || '',
        optFg: optStyle?.color || '',
        toolbarOverflow: toolbar ? toolbar.scrollWidth > window.innerWidth : false,
        optLabels,
        optgroups,
      };
    });

    assert.equal(darkAudit.htmlTheme, 'dark');
    assert.ok(darkAudit.colorScheme.includes('dark'));
    assert.equal(darkAudit.toolbarOverflow, false, 'Whiteboard toolbar must not overflow 1366px viewport');
    assert.ok(darkAudit.optgroups.some(g => g.includes('Semester 3')), 'Subjects must be grouped by Semester');
    assert.equal(
      darkAudit.optLabels.some(l => /3ME1-02|4ME1-02|Technical\s+Communication/i.test(l)),
      false,
      'Technical Communication must be excluded from Whiteboard subject dropdown',
    );

    const selBg = parseRgb(darkAudit.selBg);
    const selFg = parseRgb(darkAudit.selFg);
    const optBg = parseRgb(darkAudit.optBg);
    const optFg = parseRgb(darkAudit.optFg);
    assert.ok(selBg && selFg && optBg && optFg, 'Select and Option must resolve RGB styles');
    assert.ok(relativeLuminance(selBg) < 0.15, `Select background must be dark, got ${darkAudit.selBg}`);
    assert.ok(relativeLuminance(optBg) < 0.15, `Option background must be dark, got ${darkAudit.optBg}`);
    assert.ok(contrastRatio(selFg, selBg) >= 7.0, `Select contrast must be >= 7:1, got ${contrastRatio(selFg, selBg).toFixed(2)}`);
    assert.ok(contrastRatio(optFg, optBg) >= 7.0, `Option contrast must be >= 7:1, got ${contrastRatio(optFg, optBg).toFixed(2)}`);

    // Visit major pages + toggle RTU <-> GATE cleanly
    const navButtons = [
      /^Home$/i,
      /Library/i,
      /Lectures/i,
      /Formulas/i,
      /Practice/i,
      /Exam/i,
      /Planner/i,
      /Analytics/i,
      /^Settings$/i,
    ];
    for (const pattern of navButtons) {
      const btn = page.getByRole('button', { name: pattern }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click();
        await page.waitForTimeout(220);
      }
      const errBannerVisible = await page.locator('text=/Something went wrong/i').isVisible().catch(() => false);
      assert.equal(errBannerVisible, false, `Error boundary triggered on nav ${pattern}`);
    }

    // Verify mode switch RTU -> GATE -> RTU inside Topbar/Sidebar
    const gateToggle = page.getByRole('button', { name: /\bGATE\b/i }).first();
    if (await gateToggle.isVisible().catch(() => false)) {
      await gateToggle.click();
      await page.waitForTimeout(250);
    }
    const rtuToggle = page.getByRole('button', { name: /\bRTU\b/i }).first();
    if (await rtuToggle.isVisible().catch(() => false)) {
      await rtuToggle.click();
      await page.waitForTimeout(250);
    }

    assert.equal(pageErrors.length, 0, `Uncaught page errors: ${pageErrors.join(' | ')}`);
    assert.equal(fatalConsoleErrors.length, 0, `Fatal console errors: ${fatalConsoleErrors.join(' | ')}`);
  } finally {
    await electronApp.close().catch(() => {});
    try {
      rmSync(tmpUserDir, { recursive: true, force: true });
    } catch {
      // ignore Windows handle release delay
    }
  }
});
