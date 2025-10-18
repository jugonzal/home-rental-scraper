// scrape.js
// SPDX-License-Identifier: MIT
// Copyright (c) 2025 Juan
import { chromium } from 'playwright';
import dayjs from 'dayjs';
import fs from 'fs';
import path from 'path';
import { createObjectCsvWriter as createCsvWriter } from 'csv-writer';

/**
 * Simple timestamped logger with levels. Control verbosity via:
 *   LOG_LEVEL=debug node scrape.js
 * Levels: error, warn, info (default), debug
 */
const LEVELS = ['error', 'warn', 'info', 'debug'];
const activeLevel = process.env.LOG_LEVEL && LEVELS.includes(process.env.LOG_LEVEL)
  ? process.env.LOG_LEVEL
  : 'info';
function log(level, ...args) {
  if (LEVELS.indexOf(level) <= LEVELS.indexOf(activeLevel)) {
    const ts = dayjs().format('HH:mm:ss.SSS');
    const prefix = `[${ts}] [${level.toUpperCase()}]`;
    // Map level to console method
    const method = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log';
    console[method](prefix, ...args);
  }
}
function timeStart(label) { console.time(`⏱ ${label}`); }
function timeEnd(label) { console.timeEnd(`⏱ ${label}`); }

/**
 * -------------------
 * CONFIG — tweak here
 * -------------------
 */
const CONFIG = {
  baseUrls: [
    // Kijiji Ontario: House rentals (broad bucket that commonly includes townhouses)
    `https://www.kijiji.ca/b-apartments-condos/ontario/2+bathrooms__2+half+bathrooms__3+bathrooms-3+bedroom+den__4+bedrooms__4+bedroom+den-house__townhouse/c37l9004a120a27949001a29276001?air-conditioning=1&furnished=0&smoking-permitted=0&view=list`,
    `https://www.kijiji.ca/b-apartments-condos/vancouver/2+bathrooms__2+half+bathrooms-3+bedrooms__4+bedrooms__3+bedroom+den-house__townhouse/c37l1700287a120a27949001a29276001?address=Vancouver%2C%20BC&ll=49.2827291%2C-123.1207375&radius=104.0&view=list`,
    `https://www.kijiji.ca/b-apartments-condos/canada/2+bathrooms__2+half+bathrooms-3+bedrooms__4+bedrooms__3+bedroom+den-house__townhouse/c37l0a120a27949001a29276001?view=list`
    // You can add more sources/URLs later to expand coverage
  ],
  maxPagesPerUrl: 25,           // safety limit for PoC; increase later
  requestDelayMs: 2500,        // politeness delay between pages
  daysBack: 21,                 // "this week" window
  minListingsPerTown: 2,       // lowered for sparse early data; raise when coverage increases
  priceMin: 1500,               // basic sanity filters (adjust as needed)
  priceMax: 5000,
  requireTypes: ['house', 'townhouse'], // keep listings that look like these types
  requireBedrooms: 3,          // minimum bedrooms (>=)
  waitForListingSelectorMs: 15000, // max wait per page for listings to appear
  // Phase 1 geo scaffolding
  enableDetailFetch: true,       // phase 2: actively fetch detail pages for coordinates
  maxDetailFetches: 50,          // safety cap on detail navigations
  distanceThresholdKm: 12,       // expanded clustering radius to reduce fragmentation (~10 min+ drive)
};

/**
 * Utilities
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const median = (arr) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 !== 0 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// Haversine distance (km) between two lat/lon points
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth radius km
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.asin(Math.min(1, Math.sqrt(a)));
  return R * c;
}

// Greedy clustering: assign each point to first cluster whose centroid within threshold; else create new cluster.
function clusterListings(listings, distanceThresholdKm) {
  const clusters = [];
  for (const l of listings) {
    if (l.lat == null || l.lon == null) continue; // skip listings without coords
    let assigned = false;
    for (const c of clusters) {
      const dist = haversineKm(l.lat, l.lon, c.centroidLat, c.centroidLon);
      if (dist <= distanceThresholdKm) {
        c.points.push(l);
        // update centroid (mean)
        const n = c.points.length;
        c.centroidLat = c.points.reduce((sum, p) => sum + p.lat, 0) / n;
        c.centroidLon = c.points.reduce((sum, p) => sum + p.lon, 0) / n;
        assigned = true;
        break;
      }
    }
    if (!assigned) {
      clusters.push({
        id: clusters.length + 1,
        points: [l],
        centroidLat: l.lat,
        centroidLon: l.lon,
      });
    }
  }
  return clusters;
}

// Basic IQR outlier trimming
const trimOutliers = (values) => {
  if (values.length < 4) return values;
  const s = [...values].sort((a, b) => a - b);
  const q1 = s[Math.floor(s.length * 0.25)];
  const q3 = s[Math.floor(s.length * 0.75)];
  const iqr = q3 - q1;
  const low = q1 - 1.5 * iqr;
  const high = q3 + 1.5 * iqr;
  return s.filter((v) => v >= low && v <= high);
};

// Try to parse a Kijiji date label (e.g., '2 hours ago', 'Yesterday', '10/13/2025', 'Oct 14')
function parsePostedDate(label) {
  if (!label) return null;

  const now = dayjs();
  const lower = label.trim().toLowerCase();

  if (lower.includes('hour')) return now; // treat "hours ago" as today
  if (lower.includes('minute')) return now;
  if (lower.includes('yesterday')) return now.subtract(1, 'day');

  // 'X days ago'
  const mDays = lower.match(/(\d+)\s+day/);
  if (mDays) return now.subtract(parseInt(mDays[1], 10), 'day');

  // Short formats like '6 d', '12 h', '3 w'
  const mShort = lower.match(/(\d+)\s*([dhw])/);
  if (mShort) {
    const qty = parseInt(mShort[1], 10);
    const unit = mShort[2];
    if (unit === 'd') return now.subtract(qty, 'day');
    if (unit === 'h') return now.subtract(qty, 'hour');
    if (unit === 'w') return now.subtract(qty * 7, 'day');
  }

  // Try common date formats
  // e.g., 10/13/2025
  const mSlash = lower.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (mSlash) {
    const [_, mm, dd, yyyy] = mSlash;
    return dayjs(`${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`);
  }

  // e.g., "Oct 14" (assume current year)
  const mMonDay = lower.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\.?\s+(\d{1,2})/);
  if (mMonDay) {
    const [_, mon, dd] = mMonDay;
    const year = now.year();
    return dayjs(`${mon} ${dd} ${year}`);
  }

  // Fallback: unknown → include (be conservative) or null (exclude)
  return null;
}

function extractBedrooms(text) {
  // Look for "3" near "bed" or "br"
  if (!text) return null;
  const t = text.toLowerCase();
  const m = t.match(/(\d+)\s*(bed|br|bedroom)/);
  if (m) return parseInt(m[1], 10);
  // Some cards may have badges like "3 bedrooms"
  const m2 = t.match(/3\s*bed/);
  if (m2) return 3;
  return null;
}

function looksLikeHouseOrTownhouse(text) {
  if (!text) return false;
  const t = text.toLowerCase();
  return CONFIG.requireTypes.some((kw) => t.includes(kw));
}

function normalizePrice(raw) {
  if (!raw) return null;
  let cleaned = raw.trim();
  cleaned = cleaned.replace(/[$\s]/g, '').replace(/,/g, '');
  cleaned = cleaned.replace(/\.0+$/,'').replace(/\.00$/,'');
  const m = cleaned.match(/^(\d+)(?:\.\d+)?$/);
  if (!m) return null;
  const val = parseInt(m[1], 10);
  if (Number.isNaN(val)) return null;
  if (val < CONFIG.priceMin || val > CONFIG.priceMax) return null;
  return val;
}

function townFromLocation(raw) {
  if (!raw) return null;
  // Kijiji often shows "Town, Province" or "City of Toronto"
  const part = raw.split(',')[0].trim();
  return part.replace(/\s+/g, ' ');
}

// Attempt to collapse neighbourhood-level names to a canonical city for aggregation
function canonicalTown(town) {
  if (!town) return null;
  const t = town.toLowerCase();
  const cityGroups = [
    { city: 'Ottawa', tokens: ['ottawa','orleans','kanata','glebe','rideau','emerald meadows','bridlewood','riverview','cityview','elmvale'] },
    { city: 'Brampton', tokens: ['brampton','snelgrove','credit valley','northgate','fletchers','professors lake','churchill meadows','northwood park'] },
    { city: 'Cambridge', tokens: ['cambridge','preston heights','briardean','north dumfries'] },
    { city: 'Kitchener / Waterloo', tokens: ['kitchener','waterloo'] },
    { city: 'Toronto', tokens: ['toronto','agincourt','swansea','bloor west','scarborough'] },
    { city: 'Newmarket', tokens: ['newmarket'] },
    { city: 'Woodstock', tokens: ['woodstock'] },
    { city: 'Caledon', tokens: ['caledon'] },
    { city: 'Barrie', tokens: ['barrie'] },
    { city: 'Cobourg', tokens: ['cobourg'] },
    { city: 'Hamilton', tokens: ['hamilton','eastmount','university gardens'] },
    { city: 'Richmond Hill', tokens: ['observatory'] },
    { city: 'Peterborough', tokens: ['peterborough','sir sandford fleming','lily lake'] },
    { city: 'London', tokens: ['north london'] },
    { city: 'Mississauga', tokens: ['creditview'] },
  ];
  for (const g of cityGroups) {
    if (g.tokens.some(tok => t.includes(tok))) return g.city;
  }
  // Fallback: capitalize first word
  return town;
}

/**
 * Core scraping for one Kijiji URL with pagination
 */
async function scrapeKijijiUrl(browser, url) {
  const listings = [];
  const stats = {
    pages: 0,
    cardsFound: 0,
    accepted: 0,
    rejected: {
      price: 0,
      bedrooms: 0,
      type: 0,
      date: 0,
      town: 0,
      link: 0,
    },
    dateNull: 0,
    // Geo extraction counters (phase 1)
    geo: {
      cardCoords: 0,
      detailCoords: 0,
      detailAttempts: 0,
      detailFailures: 0,
      jsonLdCoords: 0,
      regexCoords: 0,
    },
  };
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/118 Safari/537.36',
    viewport: { width: 1440, height: 900 },
    locale: 'en-CA',
  });
  // Stealth tweaks
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    window.chrome = { runtime: {} };
  });
  const page = await context.newPage();
  // Log potential listing-related network responses
  page.on('response', async (resp) => {
    const url = resp.url();
    if (/listing|rent|property/i.test(url)) {
      log('debug', 'Response URL', url.slice(0, 180));
    }
  });

  let pageNum = 1;
  while (pageNum <= CONFIG.maxPagesPerUrl) {
    const pagedUrl = pageNum === 1 ? url : `${url}/page-${pageNum}`;
    log('info', `Navigating page ${pageNum} → ${pagedUrl}`);
    timeStart(`page-${pageNum}`);
    let navOk = false;
    try {
      await page.goto(pagedUrl, { waitUntil: 'networkidle', timeout: 60000 });
      navOk = true;
    } catch (navErrNetIdle) {
      log('warn', `networkidle timeout for ${pagedUrl}: ${navErrNetIdle.message}. Retrying with domcontentloaded.`);
      try {
        await page.goto(pagedUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
        navOk = true;
      } catch (navErrDom) {
        log('error', `Navigation failed (domcontentloaded) for ${pagedUrl}: ${navErrDom.message}`);
        break;
      }
    }

    // Handle potential consent or region modals (best-effort; adjust selectors as needed)
    const consentBtn = await page.$('button:has-text("Accept")');
    if (consentBtn) {
      log('info', 'Consent modal detected; clicking Accept.');
      await consentBtn.click().catch(()=>{});
      await page.waitForTimeout(500);
    }

    // Wait for any known listing anchor to appear (best-effort) before querying cards
    try {
      await Promise.race([
        page.waitForSelector('a[data-testid="listing-link"]', { timeout: CONFIG.waitForListingSelectorMs }),
        page.waitForSelector('a.title', { timeout: CONFIG.waitForListingSelectorMs }),
      ]);
    } catch (waitErr) {
      log('warn', `Timeout waiting for a listing anchor on page ${pageNum}. Proceeding with fallback queries.`);
    }

    // Kijiji listing cards — selectors may change; these work today for PoC and are easy to adjust later.
    const selectorGroups = [
      'div.search-item',
      'div[data-listing-id]',
      'li[data-testid="listing-item"]',
      'div[data-testid="listing-card"]',
      'li:has(a[data-testid="listing-link"])',
    ];
    let fallbackCards = [];
    let primaryUsed = '';
    for (const sel of selectorGroups) {
      const found = await page.$$(sel);
      if (found.length) {
        fallbackCards = found;
        primaryUsed = sel;
        break;
      }
    }
    const cardCount = fallbackCards.length;
    stats.pages += 1;
    stats.cardsFound += cardCount;
    log('info', `Page ${pageNum}: cards=${cardCount} selectorUsed=${primaryUsed || 'NONE'}`);
    if (!cardCount) {
      log('warn', `Zero cards detected on page ${pageNum}; saving snapshots (early & late).`);
      const earlyPath = path.join(process.cwd(), 'data', `page_${pageNum}_snapshot_early.html`);
      try {
        fs.writeFileSync(earlyPath, await page.content(), 'utf8');
        log('info', `Early snapshot saved: ${earlyPath}`);
      } catch (e) {
        log('warn', 'Failed to write early snapshot:', e.message);
      }
      // Late snapshot after extra wait
      await page.waitForTimeout(6000);
      const latePath = path.join(process.cwd(), 'data', `page_${pageNum}_snapshot_late.html`);
      try {
        fs.writeFileSync(latePath, await page.content(), 'utf8');
        log('info', `Late snapshot saved: ${latePath}`);
      } catch (e) {
        log('warn', 'Failed to write late snapshot:', e.message);
      }
    }

    for (const card of fallbackCards) {
      if (!process.env.FIRST_CARD_DUMPED) {
        try {
          const outer = await card.evaluate((el) => el.outerHTML);
          const dumpPath = path.join(process.cwd(), 'data', 'card_first_outer.html');
          fs.writeFileSync(dumpPath, outer, 'utf8');
          log('info', `First card outerHTML dumped: ${dumpPath}`);
          process.env.FIRST_CARD_DUMPED = '1';
        } catch (e) {
          log('warn', 'Failed outerHTML dump:', e.message);
        }
      }
      const getFirst = async (selectors, attr = 'textContent') => {
        for (const sel of selectors) {
          try {
            const val = await card.$eval(sel, (el, a) => a === 'textContent' ? el.textContent : el.getAttribute(a), attr).catch(() => null);
            if (val) return val.trim();
          } catch { /* ignore */ }
        }
        return null;
      };

      const title = await getFirst([
        'a.title',
        'a[data-testid="listing-link"]',
        'h3',
      ]);

      let priceRaw = await getFirst([
        '.price',
        '[data-testid="listing-price"]',
        'span:has-text("$")',
        'div:has-text("$")'
      ]);
      // Fallback: regex scan full text for first $amount
      if (!priceRaw) {
        const fullText = (await card.textContent()) || '';
        const m = fullText.match(/\$\s?([\d,]+)/);
        if (m) priceRaw = m[0];
      }

      const locationRaw = await getFirst([
        '.location',
        '[data-testid="listing-location"]',
        'span[aria-label*="location"]'
      ]);

      let dateRaw = await getFirst([
        '.date-posted',
        '[data-testid="listing-date"]',
        'span:has-text("ago")',
        'span:has-text("Yesterday")',
      ]);
      // Try datetime attribute from <time>
      if (!dateRaw) {
        try {
          const timeEl = await card.$('time');
          if (timeEl) {
            const dt = await timeEl.getAttribute('datetime');
            if (dt) dateRaw = dt;
          }
        } catch {/* ignore */}
      }

      const link = await getFirst([
        'a.title',
        'a[data-testid="listing-link"]'
      ], 'href');

      // Attempt coordinate extraction from card (still stub; may expand later)
      const coordsFromCard = extractCoordsFromCard(card);
      if (coordsFromCard) {
        stats.geo.cardCoords += 1;
      }
      let lat = coordsFromCard?.lat || null;
      let lon = coordsFromCard?.lon || null;
      // Phase 2: fetch detail page if coordinates missing and within limits
      if (!lat && CONFIG.enableDetailFetch && stats.geo.detailAttempts < CONFIG.maxDetailFetches && link) {
        stats.geo.detailAttempts += 1;
        try {
          const detail = await fetchCoordsFromDetail(context, link);
          if (detail) {
            lat = detail.lat; lon = detail.lon; stats.geo.detailCoords += 1;
            if (detail.source === 'jsonld') stats.geo.jsonLdCoords += 1;
            if (detail.source === 'regex') stats.geo.regexCoords += 1;
          }
        } catch (e) {
          stats.geo.detailFailures += 1;
          log('debug', 'Detail coord fetch failed', e.message);
        }
      }

      // Attempt JSON metadata extraction if data-analytics present
      let metaBedrooms = null;
      try {
        const analyticsEl = await card.$('[data-analytics]');
        if (analyticsEl) {
          const jsonStr = await analyticsEl.getAttribute('data-analytics');
          if (jsonStr) {
            const parsed = JSON.parse(jsonStr);
            // Heuristic: look for bedrooms value anywhere
            for (const k of Object.keys(parsed)) {
              const v = parsed[k];
              if (typeof v === 'string' && /bed/i.test(k) && /\d/.test(v)) {
                metaBedrooms = parseInt(v.match(/\d+/)[0], 10);
              } else if (typeof v === 'number' && /bed/i.test(k)) {
                metaBedrooms = v;
              }
            }
          }
        }
      } catch (e) {
        log('debug', 'Failed parsing data-analytics JSON', e.message);
      }

      const fullTextForBedrooms = (await card.textContent()) || '';
      // Combined text includes full card text for better bedroom/type detection
      const combinedText = [title, priceRaw, locationRaw, fullTextForBedrooms]
        .filter(Boolean).join(' ').replace(/\s+/g, ' ');
      // Structured unit type & bedrooms extraction
      const unitTypeRaw = await getFirst(['li[aria-label="Unit type"] p']);
      const bedroomsStructuredRaw = await getFirst(['li[aria-label="Bedrooms"] p']);
      let bedroomsStructured = null;
      if (bedroomsStructuredRaw) {
        const mBed = bedroomsStructuredRaw.match(/(\d+(?:\.\d+)?)/);
        if (mBed) {
          bedroomsStructured = Math.floor(parseFloat(mBed[1])); // floor 3.5 => 3
        }
      }

      // Parse fields
      const price = normalizePrice(priceRaw);
      const bedrooms = bedroomsStructured ?? metaBedrooms ?? extractBedrooms(combinedText);
      const isHouseOrTownhouse = unitTypeRaw
        ? CONFIG.requireTypes.some((kw) => unitTypeRaw.toLowerCase().includes(kw))
        : looksLikeHouseOrTownhouse(combinedText);
      const posted = parsePostedDate(dateRaw);
      if (!posted) stats.dateNull += 1;
      const withinWeek =
        posted && posted.isAfter(dayjs().subtract(CONFIG.daysBack, 'day'), 'day');

      const town = townFromLocation(locationRaw);

      // Dump first card HTML if critical fields missing for inspection
      if (!price && !dateRaw && !posted && !process.env.CARD_DUMPED) {
        try {
          const html = await card.innerHTML();
          const dumpPath = path.join(process.cwd(), 'data', 'card_first_dump.html');
          fs.writeFileSync(dumpPath, html, 'utf8');
          log('info', `First card HTML dumped for analysis: ${dumpPath}`);
          process.env.CARD_DUMPED = '1';
        } catch (e) {
          log('warn', 'Failed dumping first card HTML:', e.message);
        }
      }

      // Filters
      let accepted = true;
      if (!price) { stats.rejected.price += 1; accepted = false; }
  if (!(bedrooms >= CONFIG.requireBedrooms)) { stats.rejected.bedrooms += 1; accepted = false; }
      if (!isHouseOrTownhouse) { stats.rejected.type += 1; accepted = false; }
      if (!withinWeek) { stats.rejected.date += 1; accepted = false; }
      if (!town) { stats.rejected.town += 1; accepted = false; }
      if (!link) { stats.rejected.link += 1; accepted = false; }

      if (accepted) {
        stats.accepted += 1;
        listings.push({
          title: title?.trim() || null,
          town,
          price,
          bedrooms,
          posted: posted.format('YYYY-MM-DD'),
          url: link,
          lat,
          lon,
        });
        log('debug', 'ACCEPT', { town, price, bedrooms, date: posted.format('YYYY-MM-DD') });

      } else {
        log('debug', 'REJECT', {
          title: title?.trim()?.slice(0, 60),
          price, bedrooms, isHouseOrTownhouse, withinWeek, town: town || null, hasLink: !!link,
        });
      }
    }

    // Detect if next page exists (Kijiji usually has a pagination bar)
    const nextBtn = await page.$('a[title="Next"]');
    if (!nextBtn) {
      log('info', `No next button on page ${pageNum}; stopping pagination.`);
      timeEnd(`page-${pageNum}`);
      break; // no more pages
    }
    timeEnd(`page-${pageNum}`);
    pageNum += 1;
    await sleep(CONFIG.requestDelayMs);
  }

  await context.close();
  return { listings, stats };
}

// -----------------------------
// Phase 1 Geo Extraction Stubs
// -----------------------------
function extractCoordsFromCard(card) {
  // Intentionally minimal in phase 1: attempt to read any data-* attributes that look like coordinates.
  // Expand later with outerHTML regex scanning.
  // Returning null keeps current behavior unchanged.
  return null;
}

async function fetchCoordsFromDetail(browser, url) {
  const detailPage = await browser.newPage();
  log('debug', 'Detail navigation for coords:', url);
  await detailPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  // Gather JSON-LD scripts
  const scripts = await detailPage.$$eval('script[type="application/ld+json"]', els => els.map(e => e.textContent));
  for (const raw of scripts) {
    try {
      const data = JSON.parse(raw);
      // Some pages may have an array of objects
      const items = Array.isArray(data) ? data : [data];
      for (const obj of items) {
        if (obj && obj.geo && typeof obj.geo === 'object') {
          const { latitude, longitude } = obj.geo;
          const lat = parseFloat(latitude);
          const lon = parseFloat(longitude);
          if (!Number.isNaN(lat) && !Number.isNaN(lon)) {
            await detailPage.close();
            return { lat, lon, source: 'jsonld' };
          }
        }
      }
    } catch (e) {
      // ignore malformed JSON-LD
    }
  }
  // Fallback: regex over full HTML
  const html = await detailPage.content();
  const latMatch = html.match(/"(lat|latitude)"\s*:\s*([0-9.+-]{4,})/i);
  const lonMatch = html.match(/"(lng|lon|longitude)"\s*:\s*([0-9.+-]{4,})/i);
  if (latMatch && lonMatch) {
    const lat = parseFloat(latMatch[2]);
    const lon = parseFloat(lonMatch[2]);
    if (!Number.isNaN(lat) && !Number.isNaN(lon)) {
      await detailPage.close();
      return { lat, lon, source: 'regex' };
    }
  }
  await detailPage.close();
  return null;
}

/**
 * Main
 */
(async () => {
  log('info', '--- Kijiji rental scraper starting ---');
  log('info', 'Config:', {
    baseUrls: CONFIG.baseUrls,
    maxPagesPerUrl: CONFIG.maxPagesPerUrl,
    daysBack: CONFIG.daysBack,
    priceRange: [CONFIG.priceMin, CONFIG.priceMax],
    bedrooms: CONFIG.requireBedrooms,
    requireTypes: CONFIG.requireTypes,
  });
  timeStart('total-run');
  const browser = await chromium.launch({ headless: true });
  // Allow headed mode for debugging via HEADFUL=1
  if (process.env.HEADFUL === '1') {
    log('info', 'Launching browser in headed mode (debug).');
  }

  let allListings = [];
  const aggStats = {
    pages: 0,
    cardsFound: 0,
    accepted: 0,
    rejected: { price: 0, bedrooms: 0, type: 0, date: 0, town: 0, link: 0 },
    dateNull: 0,
  };
  for (const url of CONFIG.baseUrls) {
    log('info', `Scraping base URL: ${url}`);
    timeStart(`url-${url}`);
    try {
      const { listings, stats } = await scrapeKijijiUrl(browser, url);
      allListings = allListings.concat(listings);
      // Merge stats
      aggStats.pages += stats.pages;
      aggStats.cardsFound += stats.cardsFound;
      aggStats.accepted += stats.accepted;
      aggStats.dateNull += stats.dateNull;
      for (const k of Object.keys(aggStats.rejected)) {
        aggStats.rejected[k] += stats.rejected[k];
      }
      log('info', `Finished URL. Accepted=${stats.accepted} / Cards=${stats.cardsFound}`);
    } catch (err) {
      log('error', `Error scraping ${url}:`, err.message);
    } finally {
      timeEnd(`url-${url}`);
    }
    await sleep(CONFIG.requestDelayMs);
  }

  await browser.close();
  log('info', 'Aggregate stats:', aggStats);
  if (!allListings.length) {
    log('warn', 'No listings passed filters. Review rejection counts & selectors.');
  }

  // Deduplicate listings by URL (avoid double counts across refreshes)
  const uniqueListings = [];
  const seenUrls = new Set();
  for (const l of allListings) {
    if (!seenUrls.has(l.url)) {
      seenUrls.add(l.url);
      uniqueListings.push(l);
    }
  }

  // Group by canonical town (city-level)
  const byTown = {};
  for (const l of uniqueListings) {
    const city = canonicalTown(l.town);
    if (!byTown[city]) byTown[city] = [];
    byTown[city].push(l.price);
  }

  // Compute town stats with outlier trimming + median
  const townRows = Object.entries(byTown)
    .map(([town, prices]) => {
      const trimmed = trimOutliers(prices);
      return {
        town,
        listingCount: prices.length,
        medianRent: median(trimmed),
      };
    })
    .filter((r) => r.listingCount >= CONFIG.minListingsPerTown && r.medianRent);

  // Sort by median rent ascending (most affordable first)
  townRows.sort((a, b) => a.medianRent - b.medianRent);

  // Write outputs
  const outDir = path.join(process.cwd(), 'data');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir);

  const timestamp = dayjs().format('YYYYMMDD-HHmmss');
  const rawPath = path.join(outDir, `raw_listings_${timestamp}.json`);
  fs.writeFileSync(rawPath, JSON.stringify(uniqueListings, null, 2), 'utf8');
  log('info', `Raw listings written: ${rawPath} (count=${uniqueListings.length}, deduped from ${allListings.length})`);

  // Town summary retained for reference (not primary report anymore)
  const townCsvPath = path.join(outDir, `weekly_town_summary_${timestamp}.csv`);
  const townCsvWriter = createCsvWriter({
    path: townCsvPath,
    header: [
      { id: 'town', title: 'Town/City' },
      { id: 'medianRent', title: 'Median Rent (3BR House/Townhouse)' },
      { id: 'listingCount', title: '# Listings (7d)' },
    ],
  });
  await townCsvWriter.writeRecords(townRows);
  log('info', `Town summary written: ${townCsvPath} (towns=${townRows.length})`);

  // -----------------------
  // Geographical Clustering
  // -----------------------
  const listingsWithCoords = uniqueListings.filter(l => l.lat != null && l.lon != null);
  if (!listingsWithCoords.length) {
    log('warn', 'No listings have coordinates; skipping clustering output.');
  } else {
    const clusters = clusterListings(listingsWithCoords, CONFIG.distanceThresholdKm);
    log('info', `Clusters formed: ${clusters.length} (threshold=${CONFIG.distanceThresholdKm}km)`);
    // Build cluster stats
    const clusterRows = clusters.map(c => {
      const prices = c.points.map(p => p.price).filter(Boolean);
      const trimmed = trimOutliers(prices);
      // Derive representative label: most common canonical town among points; fallback to first listing's town
      const townCounts = {};
      for (const p of c.points) {
        const ct = canonicalTown(p.town);
        if (!townCounts[ct]) townCounts[ct] = 0;
        townCounts[ct] += 1;
      }
      const dominantTown = Object.entries(townCounts).sort((a,b)=> b[1]-a[1])[0]?.[0] || c.points[0].town || 'Unknown';
      const label = `${dominantTown} (${c.points.length} listings)`;
      return {
        clusterId: c.id,
        centroidLat: c.centroidLat,
        centroidLon: c.centroidLon,
        listingCount: c.points.length,
        medianRent: median(trimmed),
        minPrice: prices.length ? Math.min(...prices) : null,
        maxPrice: prices.length ? Math.max(...prices) : null,
        label,
      };
    }).filter(r => r.listingCount >= 1 && r.medianRent);

    // Sort clusters by median rent ascending
    clusterRows.sort((a,b)=> a.medianRent - b.medianRent);

    // Write cluster CSV
    const clusterCsvPath = path.join(outDir, `weekly_cluster_summary_${timestamp}.csv`);
    const clusterCsv = createCsvWriter({
      path: clusterCsvPath,
      header: [
        { id: 'clusterId', title: 'Cluster ID' },
        { id: 'centroidLat', title: 'Centroid Lat' },
        { id: 'centroidLon', title: 'Centroid Lon' },
        { id: 'medianRent', title: 'Median Rent' },
        { id: 'listingCount', title: '# Listings' },
        { id: 'minPrice', title: 'Min Price' },
        { id: 'maxPrice', title: 'Max Price' },
        { id: 'label', title: 'Representative Label' },
      ],
    });
    await clusterCsv.writeRecords(clusterRows);
    log('info', `Cluster summary written: ${clusterCsvPath} (clusters=${clusterRows.length})`);

    // Write clusters JSON
    const clustersJsonPath = path.join(outDir, `clusters_${timestamp}.json`);
    fs.writeFileSync(clustersJsonPath, JSON.stringify(clusters, null, 2), 'utf8');
    log('info', `Clusters JSON written: ${clustersJsonPath}`);

    // GeoJSON output (points + centroids)
    const geoFeatures = [];
    for (const c of clusters) {
      geoFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [c.centroidLon, c.centroidLat] },
        properties: { clusterId: c.id, type: 'centroid', listingCount: c.points.length }
      });
      for (const p of c.points) {
        geoFeatures.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
          properties: { clusterId: c.id, price: p.price, posted: p.posted }
        });
      }
    }
    const geoJson = { type: 'FeatureCollection', features: geoFeatures };
    const geoJsonPath = path.join(outDir, `clusters_${timestamp}.geojson`);
    fs.writeFileSync(geoJsonPath, JSON.stringify(geoJson, null, 2), 'utf8');
    log('info', `Clusters GeoJSON written: ${geoJsonPath}`);
  }

  log('info', 'Top towns (up to 15):');
  console.table(townRows.slice(0, 15));
  timeEnd('total-run');
  log('info', '--- Scraper finished ---');
})();

