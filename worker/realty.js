/*
 * Realty.com public property page, ATTOM automated valuation.
 *
 * The /homedetails/<address-slug> page is server-rendered. Some streets
 * resolve with an abbreviated suffix and others only with the spelled-out
 * street type, so both URL forms are tried. The estimate is read only
 * when the page address matches the request and an ungated ATTOM
 * "Estimated value" is present. An active listing price is never used
 * as a substitute. No login or lead form.
 */

const { chromium } = require("playwright");
const { parseLoose, addressSlugs, slugMatchesAddress } = require("./address");
const { browserHeaders, blockKind, withOneRetry, openPage } = require("./harden");

const HTML_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

function outcome(status, extra) {
  return {
    sourceId: "realty",
    status,
    value: extra.value ?? null,
    low: extra.low ?? null,
    high: extra.high ?? null,
    fetchedAt: new Date().toISOString(),
    error: status === "unavailable" ? extra.error || "No estimate returned" : null,
    url: extra.url || null,
    asOf: extra.asOf || null,
  };
}

function money(raw) {
  if (raw == null || raw === "") return null;
  const value = Number(String(raw).replace(/[$,\s]/g, ""));
  if (!Number.isFinite(value) || value < 10000 || value > 100000000) return null;
  return Math.round(value);
}

function pageText(html) {
  return String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x27;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/&ndash;|&#8211;/gi, "–")
    .replace(/\s+/g, " ");
}

function realtyUrl(slug) {
  if (!slug) return null;
  return "https://www.realty.com/homedetails/" + slug;
}

function slugFromUrl(url) {
  const match = String(url || "").match(/\/homedetails\/([a-z0-9-]+)\/?$/i);
  return match ? match[1].toLowerCase() : "";
}

function pageMatchesAddress(html, address) {
  const parts = parseLoose(address);
  if (!parts) return false;
  const text = pageText(html);
  const number = (parts.street.match(/^\d+[a-z]?/i) || [])[0];
  if (!number || !new RegExp("(?:^|[^0-9])" + number + "(?:[^0-9]|$)", "i").test(text)) return false;
  if (!new RegExp("(?:^|[^0-9])" + parts.zip + "(?:[^0-9]|$)").test(text)) return false;
  const streetName = parts.street
    .replace(/^\d+[a-z]?\s+/i, "")
    .replace(/\b(?:Dr|Drive|St|Street|Rd|Road|Ave|Avenue|Blvd|Boulevard|Ln|Lane|Ct|Court|Cir|Circle|Pl|Place|Trl|Trail|Pkwy|Parkway|Hwy|Highway|Ter|Terrace|Fwy|Freeway|Way|Loop|Cv|Cove|Pt|Point|Sq|Square|Xing|Crossing)\b\.?$/i, "")
    .trim();
  if (streetName && !new RegExp(streetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(text)) return false;
  if (parts.city && !new RegExp(parts.city.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(text)) return false;
  return true;
}

function parseAsOf(text) {
  const match = String(text || "").match(/as of\s+([A-Za-z]+ \d{1,2}, \d{4})/i);
  return match ? match[1] : null;
}

function parseRealtyPage(html) {
  const text = pageText(html);
  const estimate = text.match(/Estimated value:\s*\$?\s*([\d,]{4,})/i);
  if (!estimate) return null;
  const value = money(estimate[1]);
  if (value == null) return null;
  const windowText = text.slice(estimate.index, estimate.index + 220);
  const range = windowText.match(/Range\s*\$?\s*([\d,]{4,})\s*[–-]\s*\$?\s*([\d,]{4,})/i);
  let low = range ? money(range[1]) : null;
  let high = range ? money(range[2]) : null;
  if (low != null && high != null) {
    if (low > high) {
      const swap = low;
      low = high;
      high = swap;
    }
    if (low > value || high < value) {
      low = null;
      high = null;
    }
  } else {
    low = null;
    high = null;
  }
  const attom = /ATTOM automated valuation model/i.test(text);
  if (!attom && !/Estimated value:/i.test(text)) return null;
  return {
    value,
    low,
    high,
    asOf: parseAsOf(windowText) || parseAsOf(text),
  };
}

function looksLikeListingOnly(html) {
  const text = pageText(html);
  if (/Estimated value:/i.test(text)) return false;
  return /(?:for sale|active|list price|listed at)/i.test(text);
}

async function realtyGet(url, timeoutMs, attempt) {
  const response = await fetch(url, {
    method: "GET",
    redirect: "follow",
    headers: browserHeaders(attempt, HTML_ACCEPT),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.text();
  const kind = blockKind(response.status, body.slice(0, 5000));
  return { status: response.status, body, blocked: Boolean(kind) || /just a moment|cf-mitigated|attention required/i.test(body.slice(0, 2000)), kind: kind || "blocked" };
}

async function realtyGetInBrowser(url, options, timeoutMs, attempt, headed) {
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
        () => /Estimated value:/i.test(document.body && document.body.innerText || ""),
        { timeout: Math.min(12000, timeoutMs) }
      );
    } catch (error) {
      // Cloudflare may still be on screen. The HTML check below decides.
    }
    const status = response ? response.status() : 0;
    const html = await page.content();
    const textHasEstimate = /Estimated value:/i.test(html);
    const blocked = !textHasEstimate && (Boolean(blockKind(status, html.slice(0, 5000))) || /just a moment|attention required|you have been blocked/i.test(html.slice(0, 3000)));
    return { status: textHasEstimate ? 200 : status, body: html, blocked, kind: status === 429 ? "rate-limited" : "blocked" };
  } finally {
    await browser.close();
  }
}

function candidateUrls(address) {
  return addressSlugs(address).map(realtyUrl).filter(Boolean);
}

async function scrapeRealtyAttempt(address, options, deadline, attempt) {
  const requestTimeout = () => Math.max(1000, Math.min(15000, deadline - Date.now()));
  const urls = candidateUrls(address);
  if (!urls.length) return outcome("unavailable", { error: "Realty.com did not find this home." });

  let sawBlock = false;
  let sawMismatch = false;
  let sawListing = false;
  for (const url of urls) {
    let page;
    try {
      page = await realtyGet(url, requestTimeout(), attempt);
      if (page.blocked) {
        page = await realtyGetInBrowser(url, options, requestTimeout(), attempt, false);
      }
      if (page.blocked && process.env.DISPLAY) {
        page = await realtyGetInBrowser(url, options, requestTimeout(), attempt, true);
      }
    } catch (error) {
      const message = String(error && error.message ? error.message : error);
      if (/timeout/i.test(message)) return outcome("unavailable", { error: "Realty.com did not respond in time." });
      continue;
    }
    if (page.status === 404) continue;
    const slug = slugFromUrl(url);
    if (page.status === 200 && slugMatchesAddress(slug, address) && pageMatchesAddress(page.body, address)) {
      const parsedOk = parseRealtyPage(page.body);
      if (parsedOk) {
        return outcome("done", {
          value: parsedOk.value,
          low: parsedOk.low,
          high: parsedOk.high,
          url,
          asOf: parsedOk.asOf,
        });
      }
    }
    if (page.blocked || page.status === 403 || page.status === 429) {
      sawBlock = true;
      continue;
    }
    if (page.status !== 200) continue;
    if (!slugMatchesAddress(slug, address) || !pageMatchesAddress(page.body, address)) {
      sawMismatch = true;
      continue;
    }
    const parsed = parseRealtyPage(page.body);
    if (!parsed) {
      if (looksLikeListingOnly(page.body)) sawListing = true;
      continue;
    }
    return outcome("done", {
      value: parsed.value,
      low: parsed.low,
      high: parsed.high,
      url,
      asOf: parsed.asOf,
    });
  }

  if (sawBlock) return outcome("unavailable", { error: "Realty.com blocked the lookup." });
  if (sawListing) return outcome("unavailable", { error: "Realty.com did not show an ATTOM estimate." });
  if (sawMismatch) return outcome("unavailable", { error: "Realty.com showed a different address." });
  return outcome("unavailable", { error: "Realty.com did not show an estimate." });
}

async function scrapeRealty(address, options = {}) {
  const deadline = Date.now() + (options.timeoutMs || 70000);
  return withOneRetry(deadline, (attempt) => scrapeRealtyAttempt(address, options, deadline, attempt));
}

module.exports = {
  scrapeRealty,
  parseRealtyPage,
  pageMatchesAddress,
  candidateUrls,
  slugFromUrl,
};
