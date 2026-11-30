// Optional accessibility smoke (no external services): npm run build:web && node app/web/test/a11y-browser.mjs
// Starts the real server on a temporary data folder and port, creates one empty project, visits each page in
// Chromium and applies mechanical checks: language, one h1, names on buttons/links/inputs, alt text, unique ids,
// a visible focus indicator on the first tabbable control, and no console errors. It cannot judge contrast or
// reading order; it is a floor, not a full audit.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const port = 4400 + Math.floor(Math.random() * 400);
const server = spawn(process.execPath, ['app/server/src/server.ts'], { cwd: repo, env: { ...process.env, WANDER_ROOT: mkdtempSync(join(tmpdir(), 'a11y-')), WANDER_PORT: String(port) }, stdio: 'ignore' });
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
const project = await (await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'A11y check', languages: ['en'] }) })).json();
const pid = project.id ?? project.project?.id;
const pages = ['#/', '#/research', '#/projects', '#/assets', '#/settings', `#/p/${pid}/overview`, `#/p/${pid}/creative`, `#/p/${pid}/script`];
const browser = await chromium.launch({ executablePath: process.env.WANDER_TEST_CHROMIUM });
const problems = [];
try {
  for (const hash of pages) {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    const errors = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`${base}/${hash}`);
    await page.waitForTimeout(800);
    const found = await page.evaluate(() => {
      const out = [];
      const name = (el) => (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.getAttribute('title') || el.textContent || '').trim() || (el.labels && el.labels.length ? 'label' : '') || el.querySelector?.('img[alt]:not([alt=""])')?.alt || '';
      const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden'; };
      if (!document.documentElement.lang) out.push('html has no lang');
      const h1 = [...document.querySelectorAll('h1')].filter(visible).length;
      if (h1 !== 1) out.push(`expected one h1, found ${h1}`);
      for (const el of document.querySelectorAll('button, a[href], [role=button]')) if (visible(el) && !name(el)) out.push(`unnamed ${el.tagName.toLowerCase()}: ${el.outerHTML.slice(0, 80)}`);
      for (const el of document.querySelectorAll('input:not([type=hidden]), select, textarea')) if (visible(el) && !name(el) && !el.getAttribute('placeholder')) out.push(`unlabelled ${el.tagName.toLowerCase()}: ${el.outerHTML.slice(0, 80)}`);
      for (const el of document.querySelectorAll('img')) if (visible(el) && !el.hasAttribute('alt')) out.push(`img without alt: ${el.src.slice(0, 60)}`);
      const ids = new Map();
      for (const el of document.querySelectorAll('[id]')) ids.set(el.id, (ids.get(el.id) ?? 0) + 1);
      for (const [id, n] of ids) if (n > 1) out.push(`duplicate id ${id}`);
      return out;
    });
    await page.keyboard.press('Tab');
    const focus = await page.evaluate(() => { const el = document.activeElement; if (!el || el === document.body) return 'nothing focusable'; const s = getComputedStyle(el); return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 || s.boxShadow !== 'none' ? '' : `no visible focus on ${el.outerHTML.slice(0, 60)}`; });
    for (const f of [...found, focus, ...errors.map((e) => `console error: ${e}`)].filter(Boolean)) problems.push(`${hash}: ${f}`);
    await page.close();
  }
} finally { await browser.close(); server.kill(); }
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
console.log(`a11y smoke ok on ${pages.length} pages`);
