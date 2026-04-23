const express = require('express');
const cors = require('cors');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');

puppeteer.use(StealthPlugin());

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = 3000;
const CAMA_PATH = path.join(__dirname, 'cama.csv');

// ─── LOAD CAMA FILE ───────────────────────────────────────────────────────────
let camaRecords = [];
if (fs.existsSync(CAMA_PATH)) {
  const raw = fs.readFileSync(CAMA_PATH, 'utf-8').replace(/^\uFEFF/, '');
  camaRecords = parse(raw, { columns: true, skip_empty_lines: true, relax_quotes: true });
  console.log(`Loaded ${camaRecords.length} CAMA records`);
} else {
  console.warn('WARNING: cama.csv not found. Place the Berks County CAMA file as cama.csv in this folder.');
}

// ─── CAMA LOOKUP ──────────────────────────────────────────────────────────────
function lookupCama(street, city) {
  if (!camaRecords.length) return null;

  const normalize = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  // Parse input street into number + name
  const parts = street.trim().split(/\s+/);
  const inputNum = parts[0];
  const inputName = normalize(parts.slice(1).join(' '));
  const inputCity = normalize(city);

  const match = camaRecords.find(r => {
    const recNum  = normalize(r.ADRNO);
    const recStr  = normalize([r.ADRDIR, r.ADRSTR, r.ADRSUF].join(' '));
    const recCity = normalize(r.CITYNAME);
    return recNum === normalize(inputNum) &&
           recStr.includes(inputName) &&
           recCity.includes(inputCity);
  });

  if (!match) return null;

  return {
    assessedValue: parseFloat(match.TOTAL_VALUE) || null,
    landValue:     parseFloat(match.LAND_VALUE)  || null,
    buildingValue: parseFloat(match.BLDG_VALUE)  || null,
    lastSalePrice: parseFloat(match.PRICE)        || null,
    lastSaleDate:  match.SALEDT ? match.SALEDT.split(' ')[0] : null,
    owner:         match.OWN1   || null,
    yearBuilt:     match.YRBLT  || null,
    sqft:          match.SFLA   || null,
  };
}

// ─── REDFIN SCRAPE ────────────────────────────────────────────────────────────
async function scrapeRedfin(address) {
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36');

    // Search Redfin
    const searchUrl = `https://www.redfin.com/stingray/do/location-autocomplete?location=${encodeURIComponent(address)}&count=1&v=2`;
    await page.goto(searchUrl, { waitUntil: 'networkidle2', timeout: 20000 });

    const searchBody = await page.evaluate(() => document.body.innerText);
    let propertyUrl = null;

    try {
      // Strip Redfin's JSONP wrapper {}&&{...}
      const json = JSON.parse(searchBody.replace(/^[^{]*/, ''));
      const payload = json?.payload;
      const sections = payload?.sections || [];
      for (const section of sections) {
        const rows = section.rows || [];
        for (const row of rows) {
          if (row.url) {
            propertyUrl = 'https://www.redfin.com' + row.url;
            break;
          }
        }
        if (propertyUrl) break;
      }
    } catch (e) {
      console.error('Could not parse Redfin search response:', e.message);
    }

    if (!propertyUrl) return { error: 'Property not found on Redfin' };

    // Visit property page
    await page.goto(propertyUrl, { waitUntil: 'networkidle2', timeout: 30000 });
    await new Promise(r => setTimeout(r, 2000));

    const estimate = await page.evaluate(() => {
      // Try multiple selectors Redfin uses for estimate
      const selectors = [
        '[data-rf-test-id="avmValue"]',
        '.avm-value',
        '[class*="avm"] [class*="value"]',
        '[class*="estimateValue"]',
        '[class*="estimate-value"]',
        '.home-main-stats-variant [class*="price"]',
      ];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el && el.innerText.includes('$')) return el.innerText.trim();
      }

      // Fallback: search all text for estimate pattern
      const allText = document.body.innerText;
      const match = allText.match(/Redfin Estimate[^$]*(\$[\d,]+)/);
      if (match) return match[1];

      return null;
    });

    const displayUrl = propertyUrl;

    return {
      estimate: estimate ? parseInt(estimate.replace(/[$,]/g, '')) : null,
      estimateRaw: estimate,
      url: displayUrl
    };

  } catch (err) {
    return { error: err.message };
  } finally {
    if (browser) await browser.close();
  }
}

// ─── API ENDPOINT ─────────────────────────────────────────────────────────────
app.post('/lookup', async (req, res) => {
  const { street, city, state, zip } = req.body;

  if (!street || !city) {
    return res.status(400).json({ error: 'Street and city are required' });
  }

  const fullAddress = `${street}, ${city}, ${state || 'PA'} ${zip || ''}`.trim();
  console.log(`Looking up: ${fullAddress}`);

  // Run CAMA and Redfin in parallel
  const [camaData, redfinData] = await Promise.all([
    Promise.resolve(lookupCama(street, city)),
    scrapeRedfin(fullAddress)
  ]);

  const assessedValue = camaData?.assessedValue || null;
  const assessedX3    = assessedValue ? assessedValue * 3.0 : null;
  const marketValue   = redfinData?.estimate || null;
  const difference    = (assessedX3 && marketValue) ? marketValue - assessedX3 : null;
  const overtaxed     = difference !== null ? difference < 0 : null;

  res.json({
    address: fullAddress,
    cama: camaData,
    redfin: redfinData,
    analysis: {
      assessedValue,
      assessedX3,
      marketValue,
      difference,
      overtaxed
    }
  });
});

app.listen(PORT, () => {
  console.log(`\nProperty Tax Checker running at http://localhost:${PORT}`);
  console.log('Open that URL in your browser to use the tool.\n');
});
