/*
 * HAR.com public home-value page.
 *
 * Address search is often blocked. Direct /homedetail/ pages are used
 * whenever the URL can be found from a strict search match, HAR's public
 * sitemap, or the public dosearch page. A result is kept only when the
 * property URL and the loaded page both match the requested address.
 * ICE / Cotality / Appraisal District numbers are never taken from a
 * different home. Houston-area homes only. No signup.
 */

const zlib = require("zlib");
const { chromium } = require("playwright");
const {
  harStreetQuery,
  parseLoose,
  addressSlugs,
  slugMatchesAddress,
} = require("./address");
const { browserHeaders, blockKind, withOneRetry, openPage } = require("./harden");

const FINDER_URL = "https://www.har.com/api/typeapp/homevaluesfinder?for=address&query=";
const LISTING_URL = "https://www.har.com/api/typeapp/mainlistingNS?query=";
const SEARCH_URL = "https://www.har.com/search/dosearch?for_sale=2&search_type=quick&quicksearch=";
const SITEMAP_INDEX = "https://sitemap.har.com/sitemap.xml";
const HTML_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const NAMES = ["ICE", "Cotality", "Appraisal District"];

let sitemapFiles = null;
let sitemapLoadedAt = 0;
const SITEMAP_TTL_MS = 6 * 60 * 60 * 1000;

function outcome(status, extra) {
  return {
    sourceId: "har",
    status,
    value: extra.value ?? null,
    low: extra.low ?? null,
    high: extra.high ?? null,
    fetchedAt: new Date().toISOString(),
    error: status === "unavailable" ? extra.error || "No estimate returned" : null,
    estimates: extra.estimates || null,
    url: extra.url || null,
  };
}

function money(raw) {
  if (raw == null || raw === "") return null;
  const value = Number(String(raw).replace(/[$,\s]/g, ""));
  if (!Number.isFinite(value) || value < 10000 || value > 100000000) return null;
  return Math.round(value);
}

function yearNumber(raw) {
  const match = String(raw == null ? "" : raw).match(/\b(19\d{2}|20\d{2})\b/);
  if (!match) return null;
  const year = Number(match[1]);
  if (year < 1990 || year > 2099) return null;
  return year;
}

function confidenceNumber(raw) {
  if (raw == null || raw === "") return null;
  const value = Number(String(raw).replace(/%/g, "").trim());
  if (!Number.isFinite(value)) return null;
  if (value > 0 && value <= 1) return Math.round(value * 100);
  if (value > 1 && value <= 100) return Math.round(value);
  return null;
}

function propertyUrl(myurl) {
  if (typeof myurl !== "string") return null;
  const path = myurl.trim().replace(/^https:\/\/www\.har\.com/i, "");
  if (!/^\/homedetail\/[a-z0-9-]+\/\d+\/?$/i.test(path)) return null;
  return "https://www.har.com" + path.replace(/\/$/, "");
}

function slugFromUrl(url) {
  const match = String(url || "").match(/\/homedetail\/([a-z0-9-]+)\/\d+/i);
  return match ? match[1].toLowerCase() : "";
}

function finderRows(body) {
  let data;
  try {
    data = JSON.parse(body);
  } catch (error) {
    return null;
  }
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.results)) return data.results;
  if (data && Array.isArray(data.data)) return data.data;
  return [];
}

function matchingRow(address, rows) {
  if (!parseLoose(address) || !Array.isArray(rows)) return null;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const url = propertyUrl(row.myurl);
    if (!url) continue;
    if (!slugMatchesAddress(slugFromUrl(url), address)) continue;
    return { url, row };
  }
  return null;
}

function pageText(html) {
  return String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x27;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\\u0026/g, "&")
    .replace(/\s+/g, " ");
}

function pageMatchesAddress(html, address) {
  const parts = parseLoose(address);
  if (!parts) return false;
  const text = pageText(html);
  const slugGuess = addressSlugs(address);
  if (slugGuess.some((slug) => text.toLowerCase().includes(slug.replace(/-/g, " ")))) return true;
  const number = (parts.street.match(/^\d+[a-z]?/i) || [])[0];
  if (!number || !new RegExp("(?:^|[^0-9])" + number + "(?:[^0-9]|$)", "i").test(text)) return false;
  if (!new RegExp("(?:^|[^0-9])" + parts.zip + "(?:[^0-9]|$)").test(text)) return false;
  const streetName = parts.street.replace(/^\d+[a-z]?\s+/i, "").replace(/\b(?:Dr|St|Rd|Ave|Blvd|Ln|Ct|Cir|Pl|Trl|Pkwy|Hwy|Ter|Fwy|Way|Loop|Cv|Pt|Sq|Xing)\b\.?$/i, "").trim();
  if (streetName && !new RegExp(streetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(text)) return false;
  if (parts.city && !new RegExp(parts.city.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(text)) return false;
  return true;
}

function assessedByYear(html) {
  const text = pageText(html);
  const byYear = new Map();
  const assessed = /(19\d{2}|20\d{2})\s+Assessed Value\/Appraisal District:\s*\$?\s*([\d,]{4,})/g;
  let match;
  while ((match = assessed.exec(text))) {
    const year = yearNumber(match[1]);
    const value = money(match[2]);
    if (year != null && value != null && !byYear.has(year)) byYear.set(year, value);
  }
  const market = /\$\s*([\d,]{4,})\s+(19\d{2}|20\d{2})\s+Market Value Per Appraisal District/g;
  while ((match = market.exec(text))) {
    const year = yearNumber(match[2]);
    const value = money(match[1]);
    if (year != null && value != null && !byYear.has(year)) byYear.set(year, value);
  }
  return [...byYear.entries()]
    .map(([year, value]) => ({ year, value }))
    .sort((a, b) => b.year - a.year);
}

function datasetYear(dataset) {
  const direct = yearNumber(dataset && dataset.temporalCoverage);
  if (direct != null && String(dataset.temporalCoverage).trim() === String(direct)) return direct;
  const measured = dataset && Array.isArray(dataset.variableMeasured) ? dataset.variableMeasured : [];
  for (const item of measured) {
    const name = String(item && item.name || "");
    if (/tax year|assessment year|appraisal year/i.test(name)) {
      const year = yearNumber(item.value);
      if (year != null) return year;
    }
    const named = name.match(/^(19\d{2}|20\d{2})\b/);
    if (named) return Number(named[1]);
  }
  return null;
}

function graphsFrom(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data["@graph"])) return data["@graph"];
  return data ? [data] : [];
}

function labelFor(name) {
  const text = String(name || "");
  if (/^ICE\b/i.test(text)) return "ICE";
  if (/^Cotality\b/i.test(text)) return "Cotality";
  if (/^Appraisal District\b/i.test(text)) return "Appraisal District";
  return null;
}

function readDatasets(html) {
  const found = [];
  const pattern = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = pattern.exec(String(html || "")))) {
    let data;
    try {
      data = JSON.parse(match[1]);
    } catch (error) {
      continue;
    }
    for (const graph of graphsFrom(data)) {
      if (!graph || graph["@type"] !== "Dataset") continue;
      const name = labelFor(graph.name);
      if (!name) continue;
      const measured = Array.isArray(graph.variableMeasured) ? graph.variableMeasured : [];
      const row = { name, value: null, low: null, high: null, confidence: null, year: datasetYear(graph) };
      for (const item of measured) {
        const itemName = String(item && item.name || "");
        if (itemName.startsWith("AVM")) {
          row.value = money(item.value);
          row.low = money(item.minValue);
          row.high = money(item.maxValue);
        } else if (itemName.startsWith("Conf")) {
          row.confidence = confidenceNumber(item.value);
        }
      }
      if (row.value != null) found.push(row);
    }
  }
  return found;
}

function bracket(value, low, high) {
  if (low != null && high != null && low <= value && value <= high) return { low, high };
  return { low: null, high: null };
}

function monthIndex(name) {
  const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
  return months.indexOf(String(name || "").toLowerCase());
}

function visibleAvms(html) {
  const text = pageText(html);
  const rows = [];
  const pattern = /(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})\s*\|?\s*\$?\s*([\d,]{4,})\s*\|?\s*\$?\s*([\d,]{4,})/gi;
  let match;
  while ((match = pattern.exec(text))) {
    const ice = money(match[3]);
    const cotality = money(match[4]);
    const month = monthIndex(match[1]);
    const year = Number(match[2]);
    if (ice == null || cotality == null || month < 0) continue;
    rows.push({ year, month, ice, cotality });
  }
  rows.sort((a, b) => (b.year - a.year) || (b.month - a.month));
  return rows[0] || null;
}

function visibleMarketValue(html) {
  const text = pageText(html);
  const match = text.match(/Market Value\s+\$?\s*([\d,]{4,})/i);
  return match ? money(match[1]) : null;
}

function datasetFor(datasets, name, value) {
  const rows = datasets.filter((item) => item.name === name);
  if (value != null) {
    const matched = rows.find((item) => item.value === value);
    if (matched) return matched;
  }
  return rows.length === 1 ? rows[0] : null;
}

function parseHarPage(html) {
  const datasets = readDatasets(html);
  const years = assessedByYear(html);
  const visible = visibleAvms(html);
  const estimates = [];
  for (const name of ["ICE", "Cotality"]) {
    const visibleValue = visible ? (name === "ICE" ? visible.ice : visible.cotality) : null;
    const row = datasetFor(datasets, name, visibleValue);
    const value = visibleValue != null ? visibleValue : (row ? row.value : null);
    if (value == null) continue;
    const range = row && row.value === value ? bracket(value, row.low, row.high) : { low: null, high: null };
    estimates.push({
      name,
      value,
      low: range.low,
      high: range.high,
      confidence: row && row.value === value ? row.confidence : null,
      year: null,
      prior: [],
    });
  }

  const market = visibleMarketValue(html);
  const card = datasetFor(datasets, "Appraisal District", market);
  if (years.length) {
    const [latest, ...older] = years;
    estimates.push({
      name: "Appraisal District",
      value: latest.value,
      low: null,
      high: null,
      confidence: null,
      year: latest.year,
      prior: older.slice(0, 4),
    });
  } else if (market != null) {
    estimates.push({
      name: "Appraisal District",
      value: market,
      low: null,
      high: null,
      confidence: null,
      year: card && card.year ? card.year : null,
      prior: [],
    });
  } else if (card) {
    estimates.push({
      name: "Appraisal District",
      value: card.value,
      low: null,
      high: null,
      confidence: null,
      year: card.year,
      prior: [],
    });
  }

  return estimates.filter((item) => NAMES.includes(item.name));
}

function extractHarUrls(html) {
  const found = [];
  const pattern = /(?:https:\/\/www\.har\.com)?\/homedetail\/[a-z0-9-]+\/\d+/gi;
  let match;
  while ((match = pattern.exec(String(html || "")))) {
    const url = propertyUrl(match[0].startsWith("http") ? match[0] : match[0]);
    if (url && !found.includes(url)) found.push(url);
  }
  return found;
}

function pickUrlForAddress(address, urls) {
  for (const url of urls) {
    if (slugMatchesAddress(slugFromUrl(url), address)) return url;
  }
  return null;
}

function sitemapUrlFromXml(xml, address) {
  for (const slug of addressSlugs(address)) {
    const needle = "/homedetail/" + slug + "/";
    const index = String(xml || "").indexOf(needle);
    if (index === -1) continue;
    const id = (String(xml).slice(index + needle.length).match(/^(\d+)/) || [])[1];
    if (!id) continue;
    const url = "https://www.har.com" + needle + id;
    if (slugMatchesAddress(slugFromUrl(url), address)) return url;
  }
  return null;
}

async function harGet(url, accept, timeoutMs, attempt) {
  const response = await fetch(url, {
    method: "GET",
    redirect: "follow",
    headers: browserHeaders(attempt, accept),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const body = buffer.toString("utf8");
  const kind = blockKind(response.status, body.slice(0, 5000));
  return { status: response.status, body, buffer, blocked: Boolean(kind), kind };
}

async function searchHar(query, address, timeoutMs, attempt) {
  const finder = await harGet(FINDER_URL + encodeURIComponent(query), "application/json", timeoutMs, attempt);
  if (finder.blocked) return { blocked: true, kind: finder.kind };
  if (finder.status === 200) {
    const rows = finderRows(finder.body);
    const match = rows && matchingRow(address, rows);
    if (match) return match;
  }
  const listing = await harGet(LISTING_URL + encodeURIComponent(query), "application/json", timeoutMs, attempt);
  if (listing.blocked) return { blocked: true, kind: listing.kind };
  if (listing.status === 200) {
    const rows = finderRows(listing.body);
    const match = rows && matchingRow(address, rows);
    if (match) return match;
  }
  return null;
}

async function sitemapIndex(timeoutMs, attempt) {
  if (sitemapFiles && Date.now() - sitemapLoadedAt < SITEMAP_TTL_MS) return sitemapFiles;
  const index = await harGet(SITEMAP_INDEX, "application/xml,text/xml,*/*", timeoutMs, attempt);
  if (index.status !== 200 || index.blocked) return [];
  const files = [...index.body.matchAll(/<loc>(https:\/\/sitemap\.har\.com\/propaddress_\d+\.xml\.gz)<\/loc>/g)].map((row) => row[1]);
  sitemapFiles = files;
  sitemapLoadedAt = Date.now();
  return files;
}

async function gunzipXml(buffer) {
  if (buffer && buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
    return zlib.gunzipSync(buffer).toString("utf8");
  }
  return Buffer.from(buffer || "").toString("utf8");
}

async function findInSitemap(address, timeoutMs, attempt) {
  if (!addressSlugs(address).length) return null;
  const files = await sitemapIndex(Math.min(timeoutMs, 12000), attempt);
  if (!files.length) return null;
  const queue = files.slice();
  const workers = Array.from({ length: Math.min(8, queue.length) }, async () => {
    while (queue.length) {
      const file = queue.shift();
      try {
        const response = await harGet(file, "application/gzip,application/xml,*/*", Math.min(timeoutMs, 12000), attempt);
        if (response.status !== 200) continue;
        const xml = await gunzipXml(response.buffer);
        const url = sitemapUrlFromXml(xml, address);
        if (url) return url;
      } catch (error) {
        // A single sitemap file can fail. The others still run.
      }
    }
    return null;
  });
  const hits = await Promise.all(workers);
  return hits.find(Boolean) || null;
}

async function findOnSearchPage(address, timeoutMs, attempt) {
  const page = await harGet(SEARCH_URL + encodeURIComponent(address), HTML_ACCEPT, timeoutMs, attempt);
  if (page.blocked) return { blocked: true, kind: page.kind };
  if (page.status !== 200) return null;
  const url = pickUrlForAddress(address, extractHarUrls(page.body));
  return url ? { url } : null;
}

async function findProperty(address, timeoutMs, attempt) {
  const queries = [address];
  const shortQuery = harStreetQuery(address);
  if (shortQuery && shortQuery.toLowerCase() !== address.toLowerCase()) queries.push(shortQuery);
  let sawBlock = false;
  let blockKindName = "";
  for (const query of queries) {
    const found = await searchHar(query, address, timeoutMs, attempt);
    if (found && found.blocked) {
      sawBlock = true;
      blockKindName = found.kind || blockKindName;
      continue;
    }
    if (found) return found;
  }

  try {
    const sitemapUrl = await findInSitemap(address, timeoutMs, attempt);
    if (sitemapUrl) return { url: sitemapUrl };
  } catch (error) {
    // Sitemap lookup is a fallback. Search and the property page still run.
  }

  const searched = await findOnSearchPage(address, timeoutMs, attempt);
  if (searched && searched.url) return searched;
  if (searched && searched.blocked) {
    sawBlock = true;
    blockKindName = searched.kind || blockKindName;
  }
  if (sawBlock) return { blocked: true, kind: blockKindName };
  return null;
}

function harBlockError(kind, where) {
  if (kind === "rate-limited") return "HAR.com rate-limited the lookup.";
  if (where === "page") return "HAR.com blocked the property page.";
  return "HAR.com blocked the address search.";
}

function avmUrl(propertyPageUrl) {
  const id = String(propertyPageUrl || "").match(/\/(\d+)$/);
  return id ? "https://www.har.com/homevalues/avm_detail?homeid=" + id[1] : null;
}

async function readHarPage(url, address, timeoutMs, attempt) {
  const page = await harGet(url, HTML_ACCEPT, timeoutMs, attempt);
  if (page.status === 200 && slugMatchesAddress(slugFromUrl(url), address) && pageMatchesAddress(page.body, address)) {
    const estimates = parseHarPage(page.body);
    if (estimates.length) return { estimates, url, html: page.body };
  }
  if (page.blocked || page.status === 403 || page.status === 429) {
    return { blocked: true, kind: page.kind || (page.status === 429 ? "rate-limited" : "blocked") };
  }
  if (page.status !== 200) return { missing: true };
  if (!slugMatchesAddress(slugFromUrl(url), address) || !pageMatchesAddress(page.body, address)) {
    return { mismatch: true };
  }
  const estimates = parseHarPage(page.body);
  if (estimates.length) return { estimates, url, html: page.body };
  const fallback = avmUrl(url);
  if (!fallback) return { empty: true };
  const avm = await harGet(fallback, HTML_ACCEPT, timeoutMs, attempt);
  if (avm.blocked || avm.status === 403 || avm.status === 429) {
    return { blocked: true, kind: avm.kind || (avm.status === 429 ? "rate-limited" : "blocked") };
  }
  if (avm.status !== 200 || !pageMatchesAddress(avm.body, address)) return { empty: true };
  const avmEstimates = parseHarPage(avm.body);
  if (!avmEstimates.length) return { empty: true };
  return { estimates: avmEstimates, url, html: avm.body };
}

async function readHarPageInBrowser(url, address, options, timeoutMs, attempt, headed) {
  const launch = {
    headless: !headed,
    args: ["--disable-dev-shm-usage", "--no-sandbox", "--disable-gpu"],
  };
  if (options.chromePath) launch.executablePath = options.chromePath;
  const browser = await chromium.launch(launch);
  try {
    const { page } = await openPage(browser, attempt);
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    try {
      await page.waitForFunction(
        () => /ICE|Cotality|Assessed Value|Appraisal District/i.test(document.body && document.body.innerText || ""),
        { timeout: Math.min(12000, timeoutMs) }
      );
    } catch (error) {
      // The property figures may still be in the HTML after this wait.
    }
    const status = response ? response.status() : 0;
    const html = await page.content();
    if (status === 200 && slugMatchesAddress(slugFromUrl(url), address) && pageMatchesAddress(html, address)) {
      const estimates = parseHarPage(html);
      if (estimates.length) return { estimates, url, html };
    }
    const kind = blockKind(status, html.slice(0, 5000));
    if (kind || status === 403 || status === 429) {
      return { blocked: true, kind: kind || (status === 429 ? "rate-limited" : "blocked") };
    }
    if (status !== 200) return { missing: true };
    if (!slugMatchesAddress(slugFromUrl(url), address) || !pageMatchesAddress(html, address)) {
      return { mismatch: true };
    }
    const estimates = parseHarPage(html);
    if (!estimates.length) return { empty: true };
    return { estimates, url, html };
  } finally {
    await browser.close();
  }
}

function harDone(estimates, url) {
  const primary = estimates.find((item) => item.name === "ICE") || estimates[0];
  const range = bracket(primary.value, primary.low, primary.high);
  return outcome("done", {
    value: primary.value,
    low: range.low,
    high: range.high,
    estimates,
    url,
  });
}

async function scrapeHarAttempt(address, options, deadline, attempt) {
  const requestTimeout = () => Math.max(1000, Math.min(15000, deadline - Date.now()));
  let found;
  try {
    found = await findProperty(address, requestTimeout(), attempt);
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    if (/timeout/i.test(message)) return outcome("unavailable", { error: "HAR.com did not respond in time." });
    return outcome("unavailable", { error: "HAR.com did not show an estimate." });
  }
  if (found && found.blocked) {
    return outcome("unavailable", { error: harBlockError(found.kind, "search") });
  }
  if (!found) return outcome("unavailable", { error: "HAR.com did not find this home." });
  if (!slugMatchesAddress(slugFromUrl(found.url), address)) {
    return outcome("unavailable", { error: "HAR.com did not find this home." });
  }

  let page;
  try {
    page = await readHarPage(found.url, address, requestTimeout(), attempt);
    if (page && page.blocked) {
      page = await readHarPageInBrowser(found.url, address, options, requestTimeout(), attempt, false);
    }
    if (page && page.blocked && process.env.DISPLAY) {
      page = await readHarPageInBrowser(found.url, address, options, requestTimeout(), attempt, true);
    }
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    if (/timeout/i.test(message)) return outcome("unavailable", { error: "HAR.com did not respond in time." });
    return outcome("unavailable", { error: "HAR.com did not show an estimate." });
  }
  if (page && page.blocked) {
    return outcome("unavailable", { error: harBlockError(page.kind, "page") });
  }
  if (page && page.mismatch) {
    return outcome("unavailable", { error: "HAR.com showed a different address." });
  }
  if (!page || !page.estimates || !page.estimates.length) {
    return outcome("unavailable", { error: "HAR.com did not show an estimate." });
  }
  return harDone(page.estimates, found.url);
}

async function scrapeHar(address, options = {}) {
  const deadline = Date.now() + (options.timeoutMs || 70000);
  return withOneRetry(deadline, (attempt) => scrapeHarAttempt(address, options, deadline, attempt));
}

module.exports = {
  scrapeHar,
  parseHarPage,
  matchingRow,
  propertyUrl,
  pageMatchesAddress,
  slugFromUrl,
  extractHarUrls,
  pickUrlForAddress,
  sitemapUrlFromXml,
};
