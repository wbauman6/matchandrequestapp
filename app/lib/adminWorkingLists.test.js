import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAdminRoute } from "./adminRouteTestHelpers.js";

const shop = "admin-tests.myshopify.com";
const authenticate = { admin: async () => ({ session: { shop } }) };
const fixtures = ["active", "pending", "fulfilled", "archived"].map((status) => ({
  id: status, requestId: `request-${status}`, shop, status: "approved", declined: false, read: false,
  location: `Tray ${status}`, request: { id: `request-${status}`, status, description: "Gold ring" },
}));
function openRows(where) {
  assert.equal(where.shop, shop);
  return fixtures.filter((r) => !where.request?.status?.in || where.request.status.in.includes(r.request.status));
}

test("Matches excludes fulfilled/archived parents and keeps active/pending", async () => {
  const route = await loadAdminRoute("app.matches.jsx", {
    authenticate, prisma: { match: { findMany: async ({ where }) => openRows(where) } },
  });
  const result = await route.loader({ request: new Request("https://example.com/app/matches") });
  assert.deepEqual(result.matches.map((m) => m.id), ["active", "pending"]);
  assert.equal(result.unreadCount, 2);
});

test("Ready to appraise excludes fulfilled/archived parents and keeps active/pending", async () => {
  const route = await loadAdminRoute("app.appraiser.jsx", {
    authenticate,
    prisma: {
      request: { findMany: async () => [] },
      estateSuggestion: { findMany: async ({ where }) => {
        assert.equal(where.status, "approved");
        return openRows(where);
      } },
    },
  }, { "requestPhoto.server": "export const photoUrlFor = () => null;" });
  const result = await route.loader({ request: new Request("https://example.com/app/appraiser") });
  assert.deepEqual(result.approved.map((e) => e.id), ["active", "pending"]);
});
