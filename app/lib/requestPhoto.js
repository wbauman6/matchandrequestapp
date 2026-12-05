import crypto from "node:crypto";
import { Buffer } from "node:buffer";
import process from "node:process";

/**
 * One reference photo per request: a picture of the piece the customer wants
 * (a screenshot from the web, a friend's ring). For staff to LOOK at — it is
 * never sent to the AI and plays no part in matching.
 *
 * Stored in our own database rather than the shop's Files, so it needs no
 * extra Shopify permission and is deleted with its request (cascade).
 * Both the iPad and the website shrink the image before sending it, so a
 * photo is typically 100–400 KB.
 *
 * Images are served from /photos/:requestId behind a signed, expiring link
 * (photoUrl below): an <img> tag can't carry the admin's session token, and
 * the link must not let anyone who guesses an id see a customer's photo.
 */

export const MAX_PHOTO_BYTES = 2 * 1024 * 1024;

const SIGNATURES = [
  { type: "image/jpeg", test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: "image/png", test: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  {
    type: "image/webp",
    test: (b) => b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP",
  },
];

/**
 * Turn what a client sent into a checked image, or say why not.
 * Accepts a bare base64 string or a data: URL. The declared type is ignored —
 * the bytes decide, so a renamed file can't smuggle anything else in.
 *
 * @returns {{ ok: true, data: Buffer, mimeType: string } | { ok: false, reason: string, message: string }}
 */
export function parsePhoto(input) {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw) return { ok: false, reason: "photo_missing", message: "No photo was attached." };

  const base64 = raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw;
  // Rough pre-check before decoding so a huge payload is refused cheaply.
  if (base64.length > Math.ceil((MAX_PHOTO_BYTES * 4) / 3) + 8) {
    return { ok: false, reason: "photo_too_big", message: "That photo is too large. Please try a smaller one." };
  }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) {
    return { ok: false, reason: "photo_unreadable", message: "We couldn't read that photo. Try a screenshot or a JPEG." };
  }
  const data = Buffer.from(base64, "base64");
  if (data.length < 64) {
    return { ok: false, reason: "photo_unreadable", message: "We couldn't read that photo. Try a screenshot or a JPEG." };
  }
  if (data.length > MAX_PHOTO_BYTES) {
    return { ok: false, reason: "photo_too_big", message: "That photo is too large. Please try a smaller one." };
  }
  const kind = SIGNATURES.find((s) => s.test(data));
  if (!kind) {
    return {
      ok: false,
      reason: "photo_type",
      message: "That file isn't a photo we can use. Please attach a JPEG or PNG image.",
    };
  }
  return { ok: true, data, mimeType: kind.type };
}

// ---- Signed links -----------------------------------------------------------

const LINK_DAYS = 7;

function secret() {
  const s = process.env.SHOPIFY_API_SECRET;
  if (!s) throw new Error("SHOPIFY_API_SECRET is not set");
  return s;
}

function sign(requestId, shop, version, exp) {
  return crypto
    .createHmac("sha256", secret())
    .update(`photo:${requestId}:${shop}:${version}:${exp}`)
    .digest("base64url");
}

/**
 * A link to a request's photo that works for 7 days. The expiry is rounded to
 * the day so the same photo keeps the same URL (browser cache) all day.
 * `version` (the photo's save time) changes the URL when a photo is replaced.
 */
export function photoUrl({ requestId, shop, version }, now = Date.now()) {
  const day = 86400;
  const exp = (Math.floor(now / 1000 / day) + LINK_DAYS) * day;
  const v = version ? new Date(version).getTime() : 0;
  const base = (process.env.SHOPIFY_APP_URL || "").replace(/\/$/, "");
  const sig = sign(requestId, shop, v, exp);
  return `${base}/photos/${encodeURIComponent(requestId)}?shop=${encodeURIComponent(shop)}&v=${v}&exp=${exp}&sig=${sig}`;
}

/** Check a /photos link. Constant-time compare; expired links are refused. */
export function verifyPhotoLink({ requestId, shop, v, exp, sig }, now = Date.now()) {
  const expNum = Number(exp);
  if (!requestId || !shop || !sig || !Number.isFinite(expNum)) return false;
  if (expNum * 1000 < now) return false;
  const expected = Buffer.from(sign(requestId, shop, Number(v) || 0, expNum));
  const given = Buffer.from(String(sig));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/** photoUrl for a request loaded with `photo: { select: { createdAt: true } }`, or null. */
export function photoUrlFor(r, shop) {
  if (!r?.photo) return null;
  return photoUrl({ requestId: r.id, shop, version: r.photo.createdAt });
}
