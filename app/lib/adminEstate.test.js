import { test } from "node:test";
import assert from "node:assert/strict";
import { workState, WORK_INCLUDE } from "./requestWork.js";
import { loadAdminRoute, renderAdminRoute, ADMIN_INDEX_IO } from "./adminRouteTestHelpers.js";

const shop = "admin-tests.myshopify.com";
const request = () => new Request("https://example.com/app");
const makeRow = (status = "appraised") => ({
  id: "r1", shop, status: "active", source: "staff", requestKind: "item", description: "Gold ring", customerName: "Test customer", salespersonName: "Test salesperson", createdAt: "2026-11-01", notes: [], matches: [], _count: { matches: 3 }, matchState: "ok",
  estateSuggestions: [{ id: "e1", status, location: "Tray B, envelope 14", note: "Size 7", createdAt: "2026-11-02" }],
});
const photoIO = "export const photoUrlFor = () => null; export const parsePhoto = () => { throw new Error('No photo writes'); }; export const savePhoto = () => { throw new Error('No photo writes'); };";
const matcherIO = "export const runMatchesForRequest = () => { throw new Error('No matching'); }; export const isMatchStalled = () => false; export const reapStalledMatches = () => { throw new Error('No reaping'); };";
const detailIO = { "requestPhoto.server": photoIO, "matchRunner.server": matcherIO, "email.server": "export const sendNoteEmail = () => { throw new Error('No email'); };" };
const admin = { admin: async () => ({ session: { shop } }) };

function loadedRow(include, status = "appraised") {
  const r = makeRow(status);
  return { ...r, estateSuggestions: r.estateSuggestions.filter((e) => include.estateSuggestions.where.status.in.includes(e.status)) };
}

test("shared WORK_INCLUDE and workState retain and count the completed estate piece", () => {
  const r = loadedRow(WORK_INCLUDE);
  const work = workState(r);
  assert.equal(r.estateSuggestions.length, 1);
  assert.equal(work.appraisedEstate, 1);
  assert.equal(work.appraiserReady, false);
  assert.equal(work.nextAction.key, "estateReady");
  assert.equal(work.declinedMatches, 3);
});

test("home classifies estateReady as salesperson decision work, not waiting stock", async () => {
  const route = await loadAdminRoute("app._index.jsx", {
    authenticate: admin,
    prisma: { request: { findMany: async ({ include }) => [loadedRow(include)] }, salesperson: { findMany: async () => [] } },
  }, ADMIN_INDEX_IO);
  const data = await route.loader({ request: request() });
  assert.equal(data.requests[0].work.nextAction.key, "estateReady");
  assert.equal(data.requests[0].work.bucket, "review");
  assert.equal(data.counts.review, 1);
});

test("approved/appraised estate pieces are absent from the Appraiser search rows", async () => {
  for (const status of ["suggested", "approved", "appraised"]) {
    const route = await loadAdminRoute("app.appraiser.jsx", {
      authenticate: admin,
      prisma: { request: { findMany: async ({ include }) => [loadedRow(include, status)] },
        estateSuggestion: { findMany: async () => [] }, match: { findMany: async () => [] } },
    }, { "requestPhoto.server": photoIO });
    const data = await route.loader({ request: request() });
    assert.equal(data.rows.length, 0, status);
  }
});

test("Appraised — done retains location and the handoff on the real request page", async () => {
  let status = "approved";
  const appraiser = await loadAdminRoute("app.appraiser.jsx", {
    authenticate: admin,
    prisma: { estateSuggestion: { updateMany: async ({ where, data }) => {
      assert.deepEqual(where, { id: "e1", shop, status: "approved" }); status = data.status; return { count: 1 };
    } } },
  }, { "requestPhoto.server": photoIO });
  await appraiser.action({ request: new Request("https://example.com/app/appraiser", { method: "POST", body: new URLSearchParams({ _action: "appraised", id: "e1" }) }) });
  const detail = await loadAdminRoute("app.requests.$id.jsx", {
    authenticate: admin, prisma: { request: { findFirst: async ({ include }) => loadedRow(include, status) } },
  }, detailIO);
  const data = await detail.loader({ request: request(), params: { id: "r1" } });
  assert.equal(data.req.estateSuggestions.length, 1);
  assert.equal(data.nextLabel, "Estate piece is ready — show the customer");
  const html = renderAdminRoute(detail.default, data);
  assert.match(html, /Tray B, envelope 14/);
  assert.match(html, /Appraised — ready to show/);
  assert.doesNotMatch(html, /value="estate-decide"|They have not been appraised/);
});

test("real POS list loader loads the appraised piece and returns the same next step", async () => {
  const route = await loadAdminRoute("api.pos.requests.jsx", {
    authenticate: { pos: async () => ({ sessionToken: { dest: `https://${shop}` }, cors: (r) => r }) },
    prisma: { salesperson: { findFirst: async () => ({ role: "salesperson", email: "test@example.com" }) },
      request: { findMany: async ({ include, where }) => {
        assert.equal(where.shop, shop);
        return [loadedRow(include)];
      } } },
  }, { "matchRunner.server": matcherIO, "requestPhoto.server": photoIO });
  const response = await route.loader({ request: new Request("https://example.com/api/pos/requests?staffMemberId=123") });
  const data = await response.json();
  assert.equal(data.requests[0].nextAction.key, "estateReady");
  assert.equal(data.requests[0].nextAction.group, "do");
  assert.equal(data.requests[0].estateSuggestions[0].location, "Tray B, envelope 14");
});
