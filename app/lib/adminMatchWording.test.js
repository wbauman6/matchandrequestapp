import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAdminRoute, renderAdminRoute } from "./adminRouteTestHelpers.js";

const route = await loadAdminRoute("app.matches.jsx");
const piece = (extra) => ({
  id: "m1", requestId: "r1", productTitle: "Gold ring", productPrice: 1200, matchedKeywords: [],
  read: false, createdAt: "2026-11-01", request: { customerName: "Test customer", salespersonName: "Test salesperson", description: "Gold ring", budget: 1000 },
  ...extra,
});
const render = (m) => renderAdminRoute(route.default, { matches: [m], unreadCount: m.read ? 0 : 1 });
const words = (html) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

for (const [fields, fit] of [
  [{ confidence: "high", score: 40 }, "Close match"],
  [{ confidence: "medium", score: 99 }, "Possible match"],
  [{ confidence: "low", score: 80 }, "Possible match"],
  [{ score: 70 }, "Close match"],
  [{ score: 69 }, "Possible match"],
]) {
  test(`Matches renders ${JSON.stringify(fields)} as ${fit}, never a percentage`, () => {
    const visible = words(render(piece(fields)));
    assert.ok(visible.includes(fit));
    assert.doesNotMatch(visible, /\d+\s*%|\bscore\b|\bconfidence\b/i);
    assert.ok(visible.includes("Every piece found for an open request."));
    assert.ok(visible.includes("salesperson keeps it to show or turns it down."));
  });
}

test("Matches keeps picked and over-budget information without numeric confidence", () => {
  const visible = words(render(piece({ confidence: "medium", score: 80, keptAt: "2026-11-01", overBudget: true })));
  assert.ok(visible.includes("Picked to show"));
  assert.ok(visible.includes("Over budget"));
  assert.ok(visible.includes("Possible match"));
  assert.doesNotMatch(visible, /\d+\s*%|\bscore\b|\bconfidence\b/i);
});
