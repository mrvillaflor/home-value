/*
 * Homebot lookup through Matthew Villaflor's public agent link.
 *
 * Opens the link, chooses an address from the autocomplete, and reads a
 * labeled estimate only if it is already on the screen. It never types an
 * email, name, phone, or password, and it never clicks sign up, continue,
 * a magic link, Get rate, Send, or Go.
 */

const { chromium } = require("playwright");
const { parseLoose, formatAddress, streetVariants } = require("./address");
const { openPage, blockError, withOneRetry } = require("./harden");

const HOMEBOT_URL = "https://get.homebot.ai/?id=d349faa6-b63a-427c-874f-13ead9609b31";
const SIGNUP_ERROR = "Homebot requires a signup to show the estimate.";
const NO_ESTIMATE_ERROR = "Homebot did not show an estimate.";
const PREVIEW_FRAME_SELECTOR = 'iframe[src*="preview/home"], iframe[src*="homebotapp.com"]';

function homebotQuery(address) {
  const parts = parseLoose(address);
  return parts ? formatAddress(parts) : String(address || "").trim();
}

function parseHomebotEstimate(text) {
  const source = String(text || "");
  const label = source.match(/the estimated value of your home is/i);
  if (!label) return null;
  const after = source.slice(label.index, label.index + label[0].length + 48);
  const match = after.match(/\$\s*(\d{1,3}(?:,\d{3})+|\d{4,9})/);
  if (!match) return null;
  const value = Number(match[1].replace(/,/g, ""));
  if (!Number.isFinite(value) || value < 10000 || value > 100000000) return null;
  return value;
}

function previewMentionsAddress(text, address) {
  const source = String(text || "");
  const query = homebotQuery(address);
  const parts = parseLoose(query);
  const streetNumber = ((parts && parts.street) || query).match(/\d+[a-z]?/i);
  if (streetNumber && source.includes(streetNumber[0])) return true;
  if (!parts) return false;
  const lower = source.toLowerCase();
  if (streetVariants(parts.street).some((street) => lower.includes(street.toLowerCase()))) return true;
  const name = parts.street.replace(/^\d+[a-z]?\s+/i, "").trim().toLowerCase();
  return Boolean(name) && lower.includes(name);
}

function previewIsLoading(text) {
  const source = String(text || "").replace(/\s+/g, " ").trim();
  if (!source) return true;
  if (parseHomebotEstimate(source) != null) return false;
  if (asksForSignup(source)) return false;
  if (/^loading\.\.\.?$/i.test(source)) return true;
  if (/\bloading\.\.\./i.test(source) && !/previewing digest for/i.test(source)) return true;
  if (/^homebot(?:\s+loading\.\.\.)?(?:\s+©.*)?$/i.test(source)) return true;
  return false;
}

function asksForSignup(text) {
  const source = String(text || "");
  // The preview digest shows the estimate and still offers an optional
  // "Unlock your free report" email form underneath. That is not a wall.
  if (parseHomebotEstimate(source) != null) return false;
  // The public agent landing page always includes "Sign in with Email"
  // for people who already have Homebot. That copy is not a signup wall.
  const cleaned = source.replace(/already have homebot access\??\s*sign in with email/ig, " ");
  return /gathering more info|trouble verifying some of the details|first name[\s\S]{0,120}email address|email address[\s\S]{0,80}\b(?:submit|go)\b|sign up to (?:see|unlock|view)|unlock your (?:free )?(?:report|estimate|home value)|create a password|magic link|continue with email|sign in with email/i.test(cleaned);
}

function normalizeSuggestion(text) {
  return String(text || "").toLowerCase().replace(/[.,#]/g, " ").replace(/\s+/g, " ").trim();
}

function suggestionZip(text) {
  const source = String(text || "");
  const trailing = source.match(/\b(\d{5})(?:-\d{4})?\s*$/);
  if (trailing) return trailing[1];
  const withState = source.match(/\b(?:[A-Z]{2}|Texas)\s+(\d{5})(?:-\d{4})?\b/i);
  return withState ? withState[1] : "";
}

function suggestionHasUnit(text) {
  return /(?:\b(?:unit|apt|apartment|suite|ste)\b|#)\s*[a-z0-9-]+/i.test(String(text || ""));
}

function suggestionMatchesAddress(suggestion, address) {
  const text = normalizeSuggestion(suggestion);
  if (!text) return false;
  const query = homebotQuery(address);
  const parts = parseLoose(query);
  const streetNumber = ((parts && parts.street) || query).match(/\d+[a-z]?/i);
  const number = streetNumber ? streetNumber[0].toLowerCase() : "";
  if (!number || !new RegExp("(?:^|\\D)" + number + "(?:\\D|$)").test(text)) return false;

  if (parts) {
    const streetOk = streetVariants(parts.street).some((street) => text.includes(normalizeSuggestion(street)));
    if (!streetOk) {
      const nameTokens = normalizeSuggestion(parts.street).split(" ").filter((token) => token && token !== number);
      const suffixes = new Set(["dr", "drive", "st", "street", "rd", "road", "ave", "avenue", "blvd", "boulevard", "ln", "lane", "ct", "court", "cir", "circle", "pl", "place", "trl", "trail", "pkwy", "parkway", "hwy", "highway", "ter", "terrace", "way", "loop"]);
      const required = nameTokens.filter((token) => !suffixes.has(token));
      if (!required.length || required.some((token) => !new RegExp("(?:^|\\s)" + token + "(?:\\s|$)").test(text))) {
        return false;
      }
    }
    const zip = parts.zip;
    const foundZip = suggestionZip(suggestion);
    if (zip && foundZip && zip !== foundZip) return false;
    const city = normalizeSuggestion(parts.city);
    if (city && text.includes(",") && !text.includes(city) && !(zip && foundZip === zip)) return false;
  }

  const unit = (String(address).match(/(?:\b(?:unit|apt|apartment|suite|ste)\b|#)\s*[A-Za-z0-9-]+/i) || [""])[0];
  if (unit) {
    const unitId = unit.replace(/^(?:unit|apt|apartment|suite|ste|#)\s*/i, "").toLowerCase();
    const unitOk = unitId && (
      new RegExp("(?:\\b(?:unit|apt|apartment|suite|ste)\\b|#)\\s*" + unitId + "\\b", "i").test(String(suggestion || ""))
      || new RegExp("(?:^|\\s)" + unitId + "(?:\\s|$)").test(text)
    );
    if (!unitOk) return false;
  }
  return true;
}

function pickHomebotSuggestion(address, suggestionTexts) {
  const rows = Array.isArray(suggestionTexts) ? suggestionTexts : [];
  const matches = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (suggestionMatchesAddress(rows[i], address)) matches.push(i);
  }
  if (!matches.length) return -1;
  const query = homebotQuery(address);
  const parts = parseLoose(query);
  const zip = parts ? parts.zip : "";
  const wantsUnit = /(?:\b(?:unit|apt|apartment|suite|ste)\b|#)\s*[A-Za-z0-9-]+/i.test(String(address || ""));
  const ranked = matches.slice().sort((left, right) => {
    const leftText = rows[left];
    const rightText = rows[right];
    const leftZip = zip && suggestionZip(leftText) === zip ? 1 : 0;
    const rightZip = zip && suggestionZip(rightText) === zip ? 1 : 0;
    if (leftZip !== rightZip) return rightZip - leftZip;
    if (!wantsUnit) {
      const leftUnit = suggestionHasUnit(leftText) ? 1 : 0;
      const rightUnit = suggestionHasUnit(rightText) ? 1 : 0;
      if (leftUnit !== rightUnit) return leftUnit - rightUnit;
    }
    return left - right;
  });
  return ranked[0];
}

function homebotUnavailableError(details = {}) {
  const previewText = String(details.previewText || "");
  const pageText = String(details.pageText || "");
  if (parseHomebotEstimate(previewText) != null) return null;
  if (details.previewAppeared && asksForSignup(previewText)) return SIGNUP_ERROR;
  if (!details.previewAppeared && asksForSignup(pageText) && !/add your street address/i.test(pageText)) {
    return SIGNUP_ERROR;
  }
  return NO_ESTIMATE_ERROR;
}

function outcome(status, extra) {
  return {
    sourceId: "homebot",
    status,
    value: extra.value ?? null,
    low: extra.low ?? null,
    high: extra.high ?? null,
    fetchedAt: new Date().toISOString(),
    error: status === "unavailable" ? extra.error || "No estimate returned" : null,
  };
}

async function readPreviewText(frame) {
  if (!frame) return "";
  return frame.evaluate(() => (document.body && document.body.innerText) || "").catch(() => "");
}

async function waitForPreviewResult(page, frameHandle, address, timeLeft) {
  const deadline = Date.now() + Math.min(15000, timeLeft());
  let lastText = "";
  while (Date.now() < deadline) {
    const frame = frameHandle ? await frameHandle.contentFrame() : null;
    lastText = await readPreviewText(frame);
    const value = parseHomebotEstimate(lastText);
    if (value != null && previewMentionsAddress(lastText, address)) {
      return { value, text: lastText, signup: false };
    }
    if (!previewIsLoading(lastText) && asksForSignup(lastText)) {
      return { value: null, text: lastText, signup: true };
    }
    await page.waitForTimeout(Math.min(250, Math.max(50, deadline - Date.now())));
  }
  const frame = frameHandle ? await frameHandle.contentFrame() : null;
  lastText = await readPreviewText(frame) || lastText;
  const value = parseHomebotEstimate(lastText);
  if (value != null && previewMentionsAddress(lastText, address)) {
    return { value, text: lastText, signup: false };
  }
  return { value: null, text: lastText, signup: asksForSignup(lastText) };
}

async function collectSuggestions(page, timeLeft) {
  const suggestions = page.locator('[role="option"]');
  const appeared = await suggestions.first().waitFor({ timeout: Math.min(8000, timeLeft()) }).then(() => true).catch(() => false);
  if (!appeared) return { appeared: false, texts: [], suggestions };
  const count = Math.min(await suggestions.count(), 8);
  const texts = [];
  for (let i = 0; i < count; i += 1) {
    texts.push(((await suggestions.nth(i).innerText()) || "").replace(/\s+/g, " "));
  }
  return { appeared: true, texts, suggestions };
}

async function typeAddress(page, address) {
  const box = page.locator('input[placeholder="Add your street address..."]');
  await box.waitFor({ state: "visible", timeout: 8000 });
  await box.click({ timeout: 5000 });
  await box.fill("");
  await box.pressSequentially(address, { delay: 25 });
}

async function scrapeHomebot(address, options = {}) {
  const deadline = Date.now() + (options.timeoutMs || 40000);
  return withOneRetry(deadline, (attempt) => scrapeHomebotAttempt(address, options, deadline, attempt));
}

async function scrapeHomebotAttempt(address, options, deadline, attempt) {
  const timeLeft = () => Math.max(500, deadline - Date.now());
  const launch = {
    headless: true,
    args: ["--disable-dev-shm-usage", "--no-sandbox", "--disable-gpu"],
  };
  if (options.chromePath) launch.executablePath = options.chromePath;

  const browser = await chromium.launch(launch);
  try {
    const { page } = await openPage(browser, attempt);
    page.setDefaultTimeout(Math.min(12000, timeLeft()));

    const response = await page.goto(HOMEBOT_URL, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(20000, timeLeft()),
    });
    const status = response ? response.status() : 0;
    const title = await page.title().catch(() => "");
    const snippet = await page.evaluate(() => ((document.body && document.body.innerText) || "").slice(0, 2000)).catch(() => "");
    const blocked = blockError("Homebot", status, title + "\n" + snippet);
    if (blocked) return outcome("unavailable", { error: blocked });
    if (!response || status >= 400) {
      return outcome("unavailable", { error: "Homebot did not load." });
    }

    const box = page.locator('input[placeholder="Add your street address..."]');
    const fieldReady = await box.waitFor({ state: "visible", timeout: Math.min(10000, timeLeft()) }).then(() => true).catch(() => false);
    if (!fieldReady) {
      return outcome("unavailable", { error: "Homebot's address field was not on the page." });
    }

    const query = homebotQuery(address);
    await typeAddress(page, query);
    let collected = await collectSuggestions(page, timeLeft);
    if (!collected.appeared && query !== String(address || "").trim()) {
      await typeAddress(page, String(address || "").trim());
      collected = await collectSuggestions(page, timeLeft);
    }
    if (!collected.appeared) {
      const pageText = await page.evaluate(() => (document.body && document.body.innerText) || "");
      return outcome("unavailable", {
        error: homebotUnavailableError({ pageText, previewAppeared: false }),
      });
    }

    // Click the suggestion for this house. ArrowDown would accept whatever
    // is first, including a different address.
    const picked = pickHomebotSuggestion(query, collected.texts);
    if (picked < 0) {
      const pageText = await page.evaluate(() => (document.body && document.body.innerText) || "");
      return outcome("unavailable", {
        error: homebotUnavailableError({ pageText, previewAppeared: false }),
      });
    }
    await collected.suggestions.nth(picked).click({ timeout: 5000 });

    const frameHandle = await page.waitForSelector(PREVIEW_FRAME_SELECTOR, {
      timeout: Math.min(12000, timeLeft()),
    }).catch(() => null);
    const pageText = await page.evaluate(() => (document.body && document.body.innerText) || "");
    if (!frameHandle) {
      return outcome("unavailable", {
        error: homebotUnavailableError({ pageText, previewAppeared: false }),
      });
    }

    const preview = await waitForPreviewResult(page, frameHandle, query, timeLeft);
    if (preview.value != null) {
      return outcome("done", { value: preview.value });
    }
    return outcome("unavailable", {
      error: homebotUnavailableError({
        previewText: preview.text,
        pageText: await page.evaluate(() => (document.body && document.body.innerText) || ""),
        previewAppeared: true,
      }),
    });
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    if (/timeout/i.test(message)) {
      return outcome("unavailable", { error: "Homebot did not respond in time." });
    }
    return outcome("unavailable", { error: NO_ESTIMATE_ERROR });
  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = {
  scrapeHomebot,
  parseHomebotEstimate,
  asksForSignup,
  previewIsLoading,
  previewMentionsAddress,
  suggestionMatchesAddress,
  pickHomebotSuggestion,
  homebotUnavailableError,
  homebotQuery,
  SIGNUP_ERROR,
  NO_ESTIMATE_ERROR,
};
