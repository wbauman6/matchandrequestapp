import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadAdminRoute, renderAdminRoute, ADMIN_INDEX_IO } from "./adminRouteTestHelpers.js";

const shop = "admin-tests.myshopify.com";
test("failed-search chip keeps the request-error count and no longer claims all matching is healthy", async () => {
  const rows = ["error", "pending", "ok"].map((matchState) => ({ id: matchState, status: "active", requestKind: "item", source: "staff", description: "Gold ring", matches: [], estateSuggestions: [], _count: { matches: 0 }, matchState }));
  const route = await loadAdminRoute("app._index.jsx", {
    authenticate: { admin: async () => ({ session: { shop } }) },
    prisma: { request: { findMany: async () => rows }, salesperson: { findMany: async () => [] } },
  }, ADMIN_INDEX_IO);
  const data = await route.loader({ request: new Request("https://example.com/app") });
  assert.equal(data.counts.problems, 1, "pending or no-result searches are not failed searches");
  const html = renderAdminRoute(route.default, data);
  assert.match(html, /Searches that failed/);
  assert.doesNotMatch(html, />Problems</);
  const source = await readFile(new URL("../routes/app._index.jsx", import.meta.url), "utf8");
  assert.match(source, /problems: "No request searches have failed\."/);
  assert.doesNotMatch(source, /Nothing is stuck|all matching ran cleanly/);
});

test("drop reports use Checks and describe the remaining count as historical", async () => {
  const route = await loadAdminRoute("app.drops.jsx", {}, {
    "dropRun.server": "export const runWeeklyDrop = () => { throw new Error('No live drops'); };",
  });
  const html = renderAdminRoute(route.default, { runs: [{
    id: "run1", status: "partial", startedAt: "2026-11-01", trigger: "scheduled", failures: [],
    productsDetected: 10, productsEmbedded: 10, embedFailures: 0, activeRequests: 3,
    evalsCompleted: 4, evalsAttempted: 5, evalErrors: 1, matchesCreated: 2, queueRemaining: 6,
  }] });
  assert.match(html, /Checks done/);
  assert.match(html, /Check errors/);
  assert.match(html, /Left at the end of this run/);
  assert.doesNotMatch(html, /Evals done|Eval errors|Queue left/);
});
