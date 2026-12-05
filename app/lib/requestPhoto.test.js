import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import process from "node:process";

process.env.SHOPIFY_API_SECRET = process.env.SHOPIFY_API_SECRET || "test-secret";
process.env.SHOPIFY_APP_URL = "https://app.example.com";

const { parsePhoto, photoUrl, verifyPhotoLink, MAX_PHOTO_BYTES } = await import("./requestPhoto.js");

// Smallest real images: the bytes decide the type, not what the client says.
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 2)]);

test("parsePhoto accepts JPEG and PNG, bare base64 or a data: URL", () => {
  const a = parsePhoto(jpeg.toString("base64"));
  assert.equal(a.ok, true);
  assert.equal(a.mimeType, "image/jpeg");
  const b = parsePhoto(`data:image/png;base64,${png.toString("base64")}`);
  assert.equal(b.ok, true);
  assert.equal(b.mimeType, "image/png");
});

test("parsePhoto refuses things that are not images, whatever they claim to be", () => {
  const html = Buffer.from("<html><script>alert(1)</script>" + "x".repeat(200));
  const r = parsePhoto(`data:image/jpeg;base64,${html.toString("base64")}`);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "photo_type");
  assert.ok(r.message);
  assert.equal(parsePhoto("not base64 !!!").ok, false);
  assert.equal(parsePhoto("").reason, "photo_missing");
});

test("parsePhoto refuses an oversized photo before decoding it", () => {
  const big = Buffer.concat([jpeg, Buffer.alloc(MAX_PHOTO_BYTES + 10)]);
  assert.equal(parsePhoto(big.toString("base64")).reason, "photo_too_big");
});

test("a photo link verifies, and only for the same request, shop and version", () => {
  const now = Date.UTC(2026, 11, 5);
  const url = new URL(photoUrl({ requestId: "r1", shop: "a.myshopify.com", version: new Date(now) }, now));
  assert.equal(url.origin + url.pathname, "https://app.example.com/photos/r1");
  const q = Object.fromEntries(url.searchParams);
  const good = { requestId: "r1", ...q };
  assert.equal(verifyPhotoLink(good, now), true);
  assert.equal(verifyPhotoLink({ ...good, requestId: "r2" }, now), false, "another request");
  assert.equal(verifyPhotoLink({ ...good, shop: "b.myshopify.com" }, now), false, "another shop");
  assert.equal(verifyPhotoLink({ ...good, v: "1" }, now), false, "another version");
  assert.equal(verifyPhotoLink({ ...good, sig: q.sig.slice(0, -1) + "A" }, now), false, "tampered");
});

test("a photo link stops working after it expires", () => {
  const now = Date.UTC(2026, 11, 5);
  const q = Object.fromEntries(new URL(photoUrl({ requestId: "r1", shop: "a.myshopify.com" }, now)).searchParams);
  assert.equal(verifyPhotoLink({ requestId: "r1", ...q }, now + 6 * 86400000), true);
  assert.equal(verifyPhotoLink({ requestId: "r1", ...q }, now + 9 * 86400000), false);
});
