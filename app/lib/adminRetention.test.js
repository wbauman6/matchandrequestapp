import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAdminRoute, renderAdminRoute, ADMIN_INDEX_IO, homeLoaderData } from "./adminRouteTestHelpers.js";
import { workState } from "./requestWork.js";

const shop = "admin-tests.myshopify.com";
const authenticate = { admin: async () => ({ session: { shop } }) };
const post = (path, fields) => new Request(`https://example.com${path}`, { method: "POST", body: new URLSearchParams(fields) });
const row = () => ({ id: "r1", shop, status: "active", requestKind: "item", description: "Gold ring", customerName: "Test customer", matches: [], estateSuggestions: [], _count: { matches: 0 }, updatedAt: new Date() });

for (const file of ["app._index.jsx", "app.history.jsx"]) {
  test(`${file}: a forged delete POST cannot delete a request`, async () => {
    let deletes = 0;
    const route = await loadAdminRoute(file, {
      authenticate, prisma: { request: {
        delete: async () => { deletes++; }, deleteMany: async () => { deletes++; },
      } },
    }, ADMIN_INDEX_IO);
    await route.action({ request: post("/app", { _action: "delete", id: "other-shop-id" }) });
    assert.equal(deletes, 0);
  });
}

test("home and History render no Delete controls; Archive and Reopen remain", async () => {
  const home = await loadAdminRoute("app._index.jsx", {}, ADMIN_INDEX_IO);
  const history = await loadAdminRoute("app.history.jsx");
  const r = row();
  const homeHtml = renderAdminRoute(home.default, homeLoaderData([{ ...r, work: workState(r) }]));
  const historyHtml = renderAdminRoute(history.default, { requests: [{ ...r, status: "archived" }], showAll: false, olderCount: 0, months: 3 });
  for (const html of [homeHtml, historyHtml]) {
    assert.doesNotMatch(html, /value="delete"|>Delete<|Permanently delete|Delete this request/);
  }
  assert.match(homeHtml, /value="archived"/);
  assert.match(historyHtml, /value="reopen"/);
});

test("Close hides a retained request, History finds it, and Reopen restores it", async () => {
  const r = row();
  const prisma = { request: {
    findMany: async ({ where }) => where.status.in.includes(r.status) ? [r] : [],
    count: async () => 0,
    update: async ({ where, data }) => { assert.equal(where.id, r.id); Object.assign(r, data); return r; },
    updateMany: async ({ where, data }) => {
      assert.deepEqual(where, { id: r.id, shop }); Object.assign(r, data); return { count: 1 };
    },
  }, salesperson: { findMany: async () => [] } };
  const home = await loadAdminRoute("app._index.jsx", { authenticate, prisma }, ADMIN_INDEX_IO);
  const history = await loadAdminRoute("app.history.jsx", { authenticate, prisma });
  await home.action({ request: post("/app", { _action: "status", id: r.id, status: "archived" }) });
  assert.equal(r.status, "archived");
  assert.equal((await home.loader({ request: new Request("https://example.com/app") })).requests.length, 0);
  assert.equal((await history.loader({ request: new Request("https://example.com/app/history?all=1") })).requests[0].id, r.id);
  await history.action({ request: post("/app/history", { _action: "reopen", id: r.id }) });
  assert.equal((await home.loader({ request: new Request("https://example.com/app") })).requests[0].id, r.id);
});
