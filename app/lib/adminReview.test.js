import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAdminRoute, renderAdminRoute } from "./adminRouteTestHelpers.js";

const shop = "admin-tests.myshopify.com";

test("retired Review authenticates and uses the embedded redirect, with no action", async () => {
  const calls = [];
  const route = await loadAdminRoute("app.review.jsx", {
    authenticate: { admin: async () => {
      calls.push("authenticate");
      return { session: { shop }, redirect: (url) => {
        calls.push(url);
        return new Response(null, { status: 302, headers: { Location: url, "X-Embedded-Redirect": "yes" } });
      } };
    } },
    prisma: { match: { findMany: () => assert.fail("retired Review must not query matches") } },
  });
  assert.equal(route.action, undefined, "old confirm/dismiss POST action must be gone");
  const result = await route.loader({ request: new Request("https://example.com/app/review") });
  assert.equal(result.status, 302);
  assert.equal(result.headers.get("Location"), "/app/matches");
  assert.equal(result.headers.get("X-Embedded-Redirect"), "yes");
  assert.deepEqual(calls, ["authenticate", "/app/matches"]);
});

test("app navigation no longer offers Review", async () => {
  const route = await loadAdminRoute("app.jsx");
  const html = renderAdminRoute(route.default, { apiKey: "test-api-key" });
  assert.doesNotMatch(html, /href="\/app\/review"/);
  assert.match(html, /href="\/app\/matches"/);
});

test("Matches query includes borderline pieces and preserves word-only fit labels", async () => {
  const pieces = [
    { id: "high", needsReview: false, confidence: "high", read: false },
    { id: "medium", needsReview: true, confidence: "medium", read: false },
  ];
  const route = await loadAdminRoute("app.matches.jsx", {
    authenticate: { admin: async () => ({ session: { shop } }) },
    prisma: { match: { findMany: async ({ where }) => {
      assert.equal(where.shop, shop);
      assert.equal(where.declined, false);
      assert.equal(where.needsReview, undefined, "borderline candidates are normal salesperson matches");
      return pieces;
    } } },
  });
  const result = await route.loader({ request: new Request("https://example.com/app/matches") });
  assert.deepEqual(result.matches.map((m) => m.id), ["high", "medium"]);
  assert.equal(result.unreadCount, 2);
});
