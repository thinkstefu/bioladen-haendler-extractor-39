import { Actor, Dataset, KeyValueStore, log } from 'apify';
import { PlaywrightCrawler } from 'crawlee';
import fs from 'fs/promises';

const START_URL = 'https://www.bioladen.de/bio-haendler-suche';

async function loadPlzList(useKvPlz) {
  if (useKvPlz) {
    try {
      const store = await KeyValueStore.open();
      const buf = await store.getValue('plz_cities.txt', { buffer: true });
      if (buf && buf.length) {
        return buf.toString('utf-8').split(/\r?\n/).map(s => s.replace(/#.*/, '').trim()).filter(Boolean);
      }
    } catch {}
    log.warning('useKvPlz=true, aber plz_cities.txt nicht im KV gefunden – fallback auf lokale Datei.');
  }
  try {
    const url = new URL('../data/plz_cities.txt', import.meta.url);
    const txt = await fs.readFile(url, 'utf-8');
    return txt.split(/\r?\n/).map(s => s.replace(/#.*/, '').trim()).filter(Boolean);
  } catch (e) {
    log.error('Konnte data/plz_cities.txt nicht lesen:', e);
    return ['20095'];
  }
}

async function acceptCookies(page) {
  const selectors = [
    'button:has-text("Akzeptieren")',
    'button:has-text("Einverstanden")',
    'button:has-text("Zustimmen")',
    'button:has-text("Alle akzeptieren")',
    '[aria-label*="akzeptieren" i]',
  ];
  for (const sel of selectors) {
    const btn = page.locator(sel);
    if (await btn.count()) { await btn.first().click({ timeout: 1500 }).catch(() => {}); }
  }
  for (const frame of page.frames()) {
    try {
      const fb = frame.locator('button:has-text("Akzeptieren"), button:has-text("Alle akzeptieren")');
      if (await fb.count()) { await fb.first().click({ timeout: 1500 }).catch(() => {}); }
    } catch {}
  }
}

const SEL = {
  inputZip: 'input[name="tx_biohandel_plg[searchplz]"], input[placeholder*="Postleitzahl" i], input[aria-label*="Postleitzahl" i], input[placeholder*="PLZ" i]',
};

function normalizeSpace(s) { return (s || '').replace(/[\s\u00A0]+/g, ' ').trim(); }

function dedupKey(item, mode) {
  if (mode === 'detailUrl') return (item.detailUrl || '').toLowerCase().trim();
  return `${(item.name||'').toLowerCase().trim()}|${(item.street||'').toLowerCase().trim()}|${(item.zip||'').trim()}`;
}

async function selectRadius(page, radiusKm) {
  const selByName = page.locator('select[name*="distance" i], select[name*="radius" i]');
  if (await selByName.count()) {
    try {
      const first = selByName.first();
      const options = await first.locator('option').allTextContents();
      let idx = options.findIndex(t => (t||'').includes(`${radiusKm}`));
      if (idx < 0) idx = 0;
      await first.selectOption({ index: Math.max(0, idx) });
      return;
    } catch {}
  }
  const sel = page.locator('select');
  if (await sel.count()) {
    const options = await sel.first().locator('option').allTextContents();
    let idx = options.findIndex(t => (t||'').includes(`${radiusKm}`));
    if (idx < 0) idx = 0;
    await sel.first().selectOption({ index: Math.max(0, idx) });
    return;
  }
}

async function fillZip(page, postalCode) {
  const loc = page.locator(SEL.inputZip).first();
  try {
    await loc.scrollIntoViewIfNeeded();
    await loc.waitFor({ state: 'attached', timeout: 10000 });
    await loc.focus({ timeout: 1500 }).catch(() => {});
    if (await loc.isVisible()) {
      await loc.fill('');
      await loc.type(String(postalCode), { delay: 30 });
      return;
    }
  } catch {}
  // Fallback: set via JS (single arg object)
  await page.evaluate(({ value, sel }) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error('ZIP input not found');
    el.removeAttribute('disabled');
    el.style.display = 'block';
    el.style.visibility = 'visible';
    el.style.opacity = '1';
    el.value = String(value);
    ['input','change','keyup'].forEach(e => el.dispatchEvent(new Event(e, { bubbles: true })));
  }, { value: String(postalCode), sel: SEL.inputZip });
}

async function triggerSearch(page) {
  const input = page.locator(SEL.inputZip).first();
  try { await input.focus({ timeout: 500 }); } catch {}
  try { await page.keyboard.press('Enter'); } catch {}
  const btn = page.locator('form:has(input[name="tx_biohandel_plg[searchplz]"]) button[type="submit"], button:has-text("Händler finden"), button:has-text("BIO-HÄNDLER FINDEN"), button:has-text("Suchen")').first();
  if (await btn.count()) { await btn.click().catch(()=>{}); return; }
  await page.evaluate((sel) => {
    const input = document.querySelector(sel) || document.querySelector('input[placeholder*="PLZ" i]');
    const form = input ? input.form : document.querySelector('form');
    if (form && form.requestSubmit) form.requestSubmit();
    else if (form) form.submit();
  }, SEL.inputZip);
}

async function waitForResults(page) {
  const startUrl = page.url();
  try { await page.waitForLoadState('networkidle', { timeout: 15000 }); } catch {}
  for (let i = 0; i < 40; i++) {
    const any = await page.evaluate(() => {
      const text = document.body.innerText || '';
      const sels = [
        '.dealer, .dealer-item, .bh-dealer, .result, .entry, .store, [data-dealer]',
        'a:has-text("DETAILS"), a:has-text("Details")',
        '.list, .results, [data-results]',
      ];
      const foundSel = sels.some(s => {
        try { return document.querySelector(s) != null; } catch { return false; }
      });
      return foundSel || /(Ergebnisse|Treffer|Bioladen)/i.test(text);
    });
    const urlChanged = page.url() !== startUrl;
    if (any || urlChanged) break;
    await page.waitForTimeout(500);
  }
}

async function autoScroll(page, maxSteps = 20) {
  for (let i = 0; i < maxSteps; i++) {
    const before = await page.evaluate(() => document.body.scrollHeight);
    await page.mouse.wheel(0, 1200);
    await page.waitForTimeout(300);
    const after = await page.evaluate(() => document.body.scrollHeight);
    if (after <= before) break;
  }
}

function parseAddressBlock(text) {
  const lines = (text || '').split(/\n|·|\|/).map(normalizeSpace).filter(Boolean);
  let street=null, zip=null, city=null;
  if (lines.length >= 2) {
    street = lines[0];
    const m = lines[1].match(/(\d{5})\s+(.+)/);
    if (m) { zip = m[1]; city = m[2]; } else { city = lines[1]; }
  }
  return { street, zip, city };
}

async function extractListItems(page) {
  return await page.evaluate(() => {
    const norm = (s) => (s || '').replace(/[\s\u00A0]+/g, ' ').trim();
    const out = [];
    const candidates = Array.from(document.querySelectorAll('article, li, .card, .result, .dealer, .entry, .store'));
    for (const n of candidates) {
      const t = n.textContent || '';
      if (!/\d{5}\s+[A-Za-zÄÖÜäöüß-]+/.test(t)) continue;
      const nameEl = n.querySelector('h3, h2, .title, .name, [class*="title"]');
      const name = norm(nameEl ? nameEl.textContent : '');
      const addrCand = Array.from(n.querySelectorAll('p, .address, address, .addr, .contact')).map(e=>norm(e.textContent)).filter(Boolean);
      const addr = addrCand.find(x => /\b\d{5}\b/.test(x)) || addrCand[0] || '';
      let street=null, zip=null, city=null;
      const parts = addr.split(/\n|·|\|/).map(norm).filter(Boolean);
      if (parts.length>=2) {
        street = parts[0];
        const m = parts[1].match(/(\d{5})\s+(.+)/);
        if (m) { zip=m[1]; city=m[2]; } else { city=parts[1]; }
      }
      const detA = n.querySelector('a[href^="/"], a[href*="http"]');
      const detailUrl = detA ? detA.href : null;
      const phone = (t.match(/\+?\d[\d\s\-\(\)]{6,}/) || [null])[0];
      out.push({ name, street, zip, city, detailUrl });
    }
    return out;
  });
}

async function enrichWithDetail(context, item) {
  if (!item.detailUrl) return item;
  let page;
  try {
    page = await context.newPage();
    await page.goto(item.detailUrl, { waitUntil: 'domcontentloaded' });
    try { await page.waitForLoadState('networkidle', { timeout: 8000 }); } catch {}

    // Try to read structured fields
    const extra = await page.evaluate(() => {
      const norm = (s) => (s || '').replace(/[\s\u00A0]+/g, ' ').trim();
      const text = document.body.innerText || '';
      const email = (text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i) || [null])[0];
      const phone = (text.match(/\+?\d[\d\s\-\(\)]{6,}/) || [null])[0];
      const websiteEl = document.querySelector('a[href^="http"]:not([href*="facebook.com"]):not([href*="instagram.com"])');
      const website = websiteEl ? websiteEl.href : null;
      const opening = (() => {
        const m = text.match(/(Mo|Di|Mi|Do|Fr|Sa|So)[^\n]{0,60}\d{1,2}[:\.]\d{2}/i);
        return m ? m[0] : null;
      })();
      return { email: email && norm(email), phone: phone && norm(phone), website, openingHours: opening };
    });

    return { ...item, ...extra, source: 'bioladen.de', scrapedAt: new Date().toISOString(), country: 'DE', lat: null, lng: null, openingHours: extra.openingHours || null };
  } catch (e) {
    log.warning(`Detailseite fehlgeschlagen (${item.detailUrl}): ${e.message}`);
    return { ...item, source: 'bioladen.de', scrapedAt: new Date().toISOString(), country: 'DE', lat: null, lng: null };
  } finally {
    if (page) await page.close().catch(()=>{});
  }
}

await Actor.main(async () => {
  const input = await Actor.getInput() || {};
  const { radiusKm = 25, deduplicateBy = 'detailUrl', maxConcurrency = 1, useKvPlz = false } = input;

  log.setLevel(log.LEVELS.INFO);
  log.info('Bioladen.de – Großstadt-PLZ-Scraper startet…');
  log.info(`Config: radius=${radiusKm}km, concurrency=${maxConcurrency}, useKvPlz=${useKvPlz}`);

  const plzList = await loadPlzList(useKvPlz);
  if (!plzList.length) throw new Error('Keine PLZ im plz_cities.txt gefunden.');

  const seen = new Set();

  const crawler = new PlaywrightCrawler({
    maxConcurrency,
    navigationTimeoutSecs: 90,
    requestHandlerTimeoutSecs: 240,
    useSessionPool: true,
    headless: true,
    launchContext: { launchOptions: { args: ['--disable-dev-shm-usage'] } },
    requestHandler: async ({ page, request }) => {
      const { postalCode } = request.userData;
      log.info(`>> ${postalCode}: öffne Seite…`);
      await page.goto(START_URL, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle');
      await acceptCookies(page).catch(()=>{});

      await fillZip(page, postalCode);
      await selectRadius(page, radiusKm);
      await triggerSearch(page);
      await page.waitForTimeout(800);
      await page.waitForLoadState('networkidle').catch(()=>{});

      const list = await extractListItems(page);
      let saved = 0, dropped = 0;

      for (const raw of list) {
        const base = {
          name: raw.name || null,
          street: raw.street || null,
          zip: raw.zip || postalCode,
          city: raw.city || null,
          country: 'DE',
          lat: null,
          lng: null,
          phone: null,
          email: null,
          website: null,
          openingHours: null,
          detailUrl: raw.detailUrl || null,
          source: 'bioladen.de',
          scrapedAt: new Date().toISOString(),
          distanceKm: null,
          category: null,
        };
        const key = dedupKey(base, deduplicateBy);
        if (key && seen.has(key)) { dropped++; continue; }
        if (key) seen.add(key);

        const enriched = await enrichWithDetail(page.context(), base);
        await Dataset.pushData(enriched);
        saved++;
      }

      log.info(`<< ${postalCode}: saved=${saved}, dedup_dropped=${dropped}`);
      await page.close();
    },
  });

  // Seed requests sequentially from the PLZ file
  const requests = plzList.map(pc => ({ url: START_URL, userData: { postalCode: String(pc) } }));
  await crawler.run(requests);

  log.info('Fertig.');
});
