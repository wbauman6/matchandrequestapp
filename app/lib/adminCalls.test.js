import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAdminRoute, renderAdminRoute, ADMIN_INDEX_IO, homeLoaderData } from "./adminRouteTestHelpers.js";
import { workState } from "./requestWork.js";

const route = await loadAdminRoute("app._index.jsx", {}, ADMIN_INDEX_IO);
const makeRow = (changes) => {
  const r = { id: "r1", status: "active", source: "customer", requestKind: "item", description: "Gold ring", customerName: "Test customer", customerPhone: "555-0100", matches: [], estateSuggestions: [], _count: { matches: 0 }, ...changes };
  return { ...r, work: workState(r) };
};
const render = (changes) => renderAdminRoute(route.default, homeLoaderData([makeRow(changes)]));

for (const kind of ["spam", "question", "service", "buying", "price"]) {
  test(`${kind} website enquiry has neither call control nor amber phone styling`, () => {
    const html = render({ requestKind: kind });
    assert.doesNotMatch(html, /value="mark-called"|>Spoke to customer<|>Undo called</);
    assert.doesNotMatch(html, /color:#a85100[^>]*>555-0100/);
  });
}
for (const status of ["fulfilled", "archived"]) {
  test(`${status} website request cannot show call controls`, () => {
    for (const calledAt of [null, "2026-11-01"]) {
      assert.doesNotMatch(render({ status, calledAt }), /value="mark-called"/);
    }
  });
}

test("new item/vague website leads still offer Spoke to customer", () => {
  for (const requestKind of ["item", "vague"]) {
    const html = render({ requestKind });
    assert.match(html, /value="mark-called"/);
    assert.match(html, />Spoke to customer</);
    assert.match(html, /color:#a85100[^>]*>555-0100/);
  }
});

test("recorded calls keep Undo, while a future callback is not shown as due", () => {
  assert.match(render({ calledAt: "2026-11-01", callOutcome: "spoke" }), />Undo called</);
  const html = render({ calledAt: null, callOutcome: "message", followUpAt: "2099-01-01T09:00:00" });
  assert.doesNotMatch(html, /value="mark-called"/);
  assert.doesNotMatch(html, /color:#a85100[^>]*>555-0100/);
});
