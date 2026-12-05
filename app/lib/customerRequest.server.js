import crypto from "node:crypto";
import { bumpCounter, getCounter } from "./aiBudget.server.js";
import { alertRecipients } from "./alerts.server.js";
import { sendCustomerRequestCapAlert } from "./email.server.js";

/**
 * Abuse + cost protection for the PUBLIC storefront request form.
 *
 * Every other write path in this app is protected by authentication
 * (authenticate.admin / authenticate.pos / CRON_SECRET). The storefront form has
 * none of that, so this module is the whole defence. It runs BEFORE anything
 * expensive: nothing here calls Anthropic or Voyage, and a submission that fails
 * any check never reaches runMatchesForRequest.
 *
 * Layers, cheapest first:
 *   1. Bot token   — HMAC-signed, single-use, min/max age. Kills naive scripted
 *                    POSTs that never loaded the form.
 *   2. Honeypot    — hidden field; only a bot fills it.
 *   3. Validation  — rejects empty/junk before any AI spend.
 *   4. Rate limits — per IP and per email, hourly and daily.
 *   5. Global cap  — hard daily ceiling on customer-submitted requests, with a
 *                    once-a-day alert email when it trips.
 *
 * The global cap is the guard that actually bounds spend: IP and email are both
 * attacker-rotatable, the global counter is not. It exists because of the
 * July 13 runaway.
 */

const num = (v, d) => {
  const n = parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};

export const LIMITS = {
  ipHourly: num(process.env.CUSTOMER_REQUEST_IP_HOURLY_LIMIT, 3),
  ipDaily: num(process.env.CUSTOMER_REQUEST_IP_DAILY_LIMIT, 10),
  emailHourly: num(process.env.CUSTOMER_REQUEST_EMAIL_HOURLY_LIMIT, 2),
  emailDaily: num(process.env.CUSTOMER_REQUEST_EMAIL_DAILY_LIMIT, 5),
  globalDaily: num(process.env.CUSTOMER_REQUEST_DAILY_CAP, 50),
  // Applies only to submissions that arrive with NO form token at all (see the
  // degraded path in customerRequestIntake.server.js). Deliberately tight: it
  // keeps a real customer working through a network blip without handing a bot
  // an unlimited token-free lane.
  noTokenIpHourly: num(process.env.CUSTOMER_REQUEST_NOTOKEN_IP_HOURLY_LIMIT, 2),
};

// How long a form token stays usable, and the minimum time a human plausibly
// needs to fill four fields after first touching the form.
const TOKEN_MAX_AGE_MS = 30 * 60 * 1000;
const TOKEN_MIN_AGE_MS = 3000;

/*
 * Honeypot field name. MUST stay semantically meaningless.
 *
 * This was "company_website" and it silently killed real submissions: Chrome
 * autofill recognises both "company" and "website" as profile field types,
 * fills them even off-screen, and ignores autocomplete="off" for profile data.
 * Every customer with autofill enabled was dropped with a fake success message.
 *
 * Do not name this after anything a browser or password manager can recognise
 * (company, website, url, address, name, email, phone, organization, fax…).
 */
const HONEYPOT_FIELD = "wbj_x2";

function secret() {
  return process.env.SHOPIFY_API_SECRET || "";
}

/**
 * Counter namespace. Production is "cr".
 *
 * scripts/verify-storefront-request.mjs sets CUSTOMER_REQUEST_COUNTER_NS so its
 * traffic gets its own counters. Without that, running the verify script:
 *   - consumed ~10 of the real 50/day global cap,
 *   - throttled nothing but still wrote real per-IP/email limit rows,
 *   - polluted the rejection telemetry the admin dashboard shows, and
 *   - had to delete every `cr:*` row to clean up, wiping live customers'
 *     rate limits and the rejection counts along with it.
 *
 * Read lazily, not captured at import time, so module load order can't freeze
 * the wrong value.
 */
export function counterNamespace() {
  return process.env.CUSTOMER_REQUEST_COUNTER_NS || "cr";
}

const k = (suffix) => `${counterNamespace()}:${suffix}`;

// Truncated keyed hash — rate-limit counters must not become a log of shopper
// IPs and email addresses sitting in the database.
function tag(value) {
  return crypto
    .createHmac("sha256", secret())
    .update(String(value).toLowerCase())
    .digest("hex")
    .slice(0, 16);
}

function hourKey() {
  return new Date().toISOString().slice(0, 13); // e.g. 2026-08-22T14
}

/* ------------------------------------------------------------------ token -- */

/**
 * Mint a single-use form token. The storefront fetches one when the shopper
 * first interacts with the form, so the age check measures real fill time.
 */
export function issueFormToken() {
  const ts = Date.now();
  const nonce = crypto.randomBytes(12).toString("base64url");
  const payload = `${ts}.${nonce}`;
  const sig = crypto.createHmac("sha256", secret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function sigEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/**
 * Verify a form token: signature, age window, and single use.
 *
 * Single-use is enforced by recording the nonce in the daily counter table, so
 * a captured token can't be replayed into a submission flood. The nonce record
 * lives for the calendar day; since tokens expire in 30 minutes, the only gap is
 * a token minted just before UTC midnight, which is bounded and harmless.
 */
export async function verifyFormToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return { ok: false, reason: "token_malformed" };

  const [tsRaw, nonce, sig] = parts;
  const expected = crypto
    .createHmac("sha256", secret())
    .update(`${tsRaw}.${nonce}`)
    .digest("base64url");
  if (!sigEqual(sig, expected)) return { ok: false, reason: "token_bad_signature" };

  const age = Date.now() - Number(tsRaw);
  if (!Number.isFinite(age)) return { ok: false, reason: "token_malformed" };
  if (age > TOKEN_MAX_AGE_MS) return { ok: false, reason: "token_expired" };
  if (age < TOKEN_MIN_AGE_MS) return { ok: false, reason: "token_too_fast" };

  try {
    const uses = await bumpCounter(k(`nonce:${nonce}`));
    if (uses > 1) return { ok: false, reason: "token_replayed" };
  } catch (err) {
    // Fail open on a counter outage, consistent with trackAiCall — the global
    // cap still bounds the damage.
    console.error("[customerRequest] nonce check unavailable:", err?.message || err);
  }

  return { ok: true };
}

/* -------------------------------------------------------------- validation -- */

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;
const URL_RE = /(https?:\/\/|www\.)/gi;

function words(s) {
  return (s.match(/[a-z]{2,}/gi) || []).length;
}

function looksLikeJunk(text) {
  // Mostly not letters — symbol soup, digit strings, other alphabets pasted in.
  const letters = (text.match(/[a-z]/gi) || []).length;
  if (letters / text.length < 0.4) return "junk_low_letters";
  // One real word is not a description of anything. Two is: "Tennis
  // bracelet", "Rolex Submariner", "Pearl necklace" and "14k gold chain" are
  // complete requests, and requiring three words refused them — real customers
  // turned away while bots are stopped earlier by the honeypot and token. A
  // thin request that gets through is still caught downstream: vague leads go
  // to the salesperson as a call, spam goes to the office (requestKind.js).
  if (words(text) < 2) return "junk_too_few_words";
  // Keyboard mashing / padding.
  if (/(.)\1{7,}/.test(text)) return "junk_repeated_characters";
  // Link spam. One link might be a legitimate "something like this: <url>".
  if ((text.match(URL_RE) || []).length > 1) return "junk_links";
  if (/\[url[=\]]|\[link[=\]]|<a\s+href/i.test(text)) return "junk_markup";
  return null;
}

/**
 * Shape + sanity checks on a submission. Returns
 * `{ ok: true, values }` or `{ ok: false, field, reason, message }`.
 * `message` is customer-facing and deliberately vague about bot rules.
 */
export function validateSubmission(body, { hasPhoto = false } = {}) {
  const get = (k) => String(body?.[k] ?? "").trim();

  if (get(HONEYPOT_FIELD)) {
    return { ok: false, field: null, reason: "honeypot", message: null };
  }

  const customerName = get("name").replace(/\s+/g, " ");
  if (customerName.length < 2 || customerName.length > 100 || !/[a-z]/i.test(customerName)) {
    return {
      ok: false,
      field: "name",
      reason: "name_invalid",
      message: "Please enter your name.",
    };
  }

  const customerEmail = get("email").toLowerCase();
  if (customerEmail.length > 200 || !EMAIL_RE.test(customerEmail)) {
    return {
      ok: false,
      field: "email",
      reason: "email_invalid",
      message: "Please enter a valid email address.",
    };
  }

  const phoneRaw = get("phone");
  const phoneDigits = phoneRaw.replace(/\D/g, "");
  if (phoneDigits.length < 10 || phoneDigits.length > 15) {
    return {
      ok: false,
      field: "phone",
      reason: "phone_invalid",
      message: "Please enter a phone number we can reach you on.",
    };
  }

  const description = get("description");
  // With a photo attached, "Like this one" is a complete request: the picture
  // says what the words don't. The salesperson calls to fill in the rest.
  const minLength = hasPhoto ? 2 : 10;
  if (description.length < minLength || description.length > 2000) {
    return {
      ok: false,
      field: "description",
      reason: "description_length",
      message:
        "Please tell us a little more about what you're looking for (at least a few words).",
    };
  }
  const junk = looksLikeJunk(description);
  if (junk && !(hasPhoto && junk === "junk_too_few_words")) {
    return {
      ok: false,
      field: "description",
      reason: junk,
      message:
        "Please describe what you're looking for in your own words so we can help.",
    };
  }

  // Optional. Unparseable or absurd values are dropped rather than rejected —
  // budget is a nice-to-have and must never block a real lead.
  const budgetRaw = get("budget");
  const parsed = budgetRaw ? parseFloat(budgetRaw.replace(/[^0-9.]/g, "")) : NaN;
  const budget = Number.isFinite(parsed) && parsed > 0 && parsed <= 10_000_000 ? parsed : null;

  return {
    ok: true,
    values: { customerName, customerEmail, customerPhone: phoneRaw.slice(0, 40), description, budget },
  };
}

/* ------------------------------------------------------------ rate limits -- */

/**
 * Per-IP and per-email throttles. Counts ATTEMPTS, not successes, so hammering
 * the endpoint burns the attacker's own allowance.
 *
 * Note on IP: Shopify's app proxy sets X-Forwarded-For to the shopper's IP, but
 * a forwarded header is ultimately attacker-influenced. Treat this as friction,
 * not proof — `checkGlobalCap` is the guard that actually bounds spend.
 */
export async function checkRateLimits({ ip, email, degraded = false }) {
  const hour = hourKey();
  const checks = [];

  if (degraded && ip) {
    checks.push({
      key: k(`nt:${tag(ip)}:${hour}`),
      limit: LIMITS.noTokenIpHourly,
      scope: "no_token_ip_hourly",
    });
  }
  if (ip) {
    checks.push({ key: k(`ip:${tag(ip)}:${hour}`), limit: LIMITS.ipHourly, scope: "ip_hourly" });
    checks.push({ key: k(`ip:${tag(ip)}`), limit: LIMITS.ipDaily, scope: "ip_daily" });
  }
  if (email) {
    checks.push({ key: k(`em:${tag(email)}:${hour}`), limit: LIMITS.emailHourly, scope: "email_hourly" });
    checks.push({ key: k(`em:${tag(email)}`), limit: LIMITS.emailDaily, scope: "email_daily" });
  }

  for (const { key, limit, scope } of checks) {
    let count;
    try {
      count = await bumpCounter(key);
    } catch (err) {
      console.error("[customerRequest] rate-limit counter unavailable:", err?.message || err);
      continue; // fail open here; the global cap is the hard stop
    }
    if (count > limit) {
      return {
        ok: false,
        scope,
        message:
          "We've already received a request from you recently. Give us a little time to get back to you, or call the store if it's urgent.",
      };
    }
  }

  return { ok: true };
}

/* -------------------------------------------------------------- global cap -- */

/**
 * Hard daily ceiling on customer-submitted requests for the shop. Bump-then-
 * check (same shape as trackAiCall) so concurrent submissions can't both slip
 * through the last slot. Alerts the shop's admins ONCE per day when it trips.
 */
export async function checkGlobalCap(shop) {
  let count;
  try {
    count = await bumpCounter(k("global"));
  } catch (err) {
    console.error("[customerRequest] global cap counter unavailable:", err?.message || err);
    return { ok: true }; // consistent with trackAiCall; AI budget still applies
  }

  if (count <= LIMITS.globalDaily) return { ok: true };

  console.error(
    `[customerRequest] DAILY CAP HIT: ${count} customer-submitted requests today > limit ${LIMITS.globalDaily} (shop ${shop})`,
  );
  await alertOnce(shop, count);

  return {
    ok: false,
    scope: "global_daily",
    message:
      "We're receiving a lot of requests right now. Please call the store and we'll help you straight away.",
  };
}

async function alertOnce(shop, count) {
  try {
    const firstToday = await bumpCounter(k("cap_alert"));
    if (firstToday !== 1) return;
    const to = await alertRecipients(shop);
    await sendCustomerRequestCapAlert({ shop, count, limit: LIMITS.globalDaily, to });
  } catch (err) {
    // An alert failure must never turn into a request failure.
    console.error("[customerRequest] cap alert failed:", err?.message || err);
  }
}

/* --------------------------------------------------- rejection visibility -- */

/**
 * Every refused submission goes through here.
 *
 * A refusal used to be a bare console.warn on a serverless function — i.e.
 * invisible unless you went digging in Vercel. A honeypot false positive shipped
 * and silently dropped real customers for hours because of exactly that. Now
 * each refusal also increments a per-day, per-reason counter that the admin
 * dashboard shows, so "customers are submitting but nothing is arriving" is
 * something you can SEE.
 *
 * Never throws: telemetry must not be able to fail a request.
 */
export const REJECTION_REASONS = [
  "honeypot",
  "validation",
  "bot_token",
  "rate_limit",
  "daily_cap",
  "no_staff",
];

export async function logRejection(shop, reason, detail = {}) {
  const parts = Object.entries(detail)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  console.warn(`[customer-request] REJECTED reason=${reason} shop=${shop}${parts ? " " + parts : ""}`);
  try {
    await bumpCounter(k(`rej:${reason}`));
    // Also count WHICH rule refused it ("validation" alone hid that a
    // two-word request like "Tennis bracelet" was being turned away). Vercel
    // only keeps the log line above for a short time; this survives.
    if (detail.rule) await bumpCounter(k(`rej:${reason}:${String(detail.rule).slice(0, 40)}`));
  } catch (err) {
    console.error("[customerRequest] rejection counter unavailable:", err?.message || err);
  }
}

/**
 * Today's intake tally for the admin dashboard: how many customer submissions
 * were accepted, and how many were refused, broken down by reason.
 */
export async function intakeStatsToday() {
  const [accepted, ...refused] = await Promise.all([
    getCounter(k("global")),
    ...REJECTION_REASONS.map((r) => getCounter(k(`rej:${r}`))),
  ]);
  const byReason = {};
  REJECTION_REASONS.forEach((r, i) => {
    byReason[r] = refused[i];
  });
  return {
    accepted,
    rejected: refused.reduce((a, b) => a + b, 0),
    byReason,
    limits: LIMITS,
  };
}

/** Today's customer-submitted request count (for the admin app). */
export async function customerRequestsToday() {
  return getCounter(k("global"));
}

export { HONEYPOT_FIELD };
