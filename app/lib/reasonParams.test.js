import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReasonParams, parseReasonReply, SYSTEM, DROP_MODEL } from "./reasoningMatch.server.js";

const candidates = [
  { productId: "gid://p/1", title: "14K WG Cable Chain 18in", description: "white gold", price: 500 },
  { productId: "gid://p/2", title: "Yellow gold rope chain", description: "yellow", price: 400 },
];
const reply = (text, stop = "end_turn") => ({ content: [{ type: "text", text }], stop_reason: stop });

test("the batch path asks exactly the same question as the live path", () => {
  const a = buildReasonParams({ description: "white gold chain", notes: "", budget: null, candidates });
  const b = buildReasonParams({ description: "white gold chain", notes: "", budget: null, candidates });
  assert.deepEqual(a, b, "deterministic for the same input");
  assert.equal(a.temperature, 0, "first attempt is deterministic");
  assert.equal(buildReasonParams({ description: "x", candidates }, 1).temperature, 0.4, "retries loosen");
  assert.equal(a.max_tokens, 8000);
  assert.match(a.messages[0].content, /white gold chain/);
  assert.match(a.messages[0].content, /gid:\/\/p\/2/);
});

test("the long instructions are marked cacheable", () => {
  const p = buildReasonParams({ description: "x", candidates });
  assert.ok(Array.isArray(p.system));
  assert.equal(p.system[0].text, SYSTEM);
  assert.deepEqual(p.system[0].cache_control, { type: "ephemeral" });
});

test("a reply is parsed, ranked, and limited to products that were offered", () => {
  const out = parseReasonReply(
    reply(JSON.stringify({
      matches: [
        { product_id: "gid://p/2", confidence: "medium", reason: "close" },
        { product_id: "gid://p/1", confidence: "high", reason: "exact" },
        { product_id: "gid://p/999", confidence: "high", reason: "not offered" },
      ],
    })),
    candidates,
  );
  assert.deepEqual(out.map((m) => m.productId), ["gid://p/1", "gid://p/2"]);
  assert.equal(out[0].confidence, "high");
});

test("an empty verdict is a real 'nothing matched'", () => {
  assert.deepEqual(parseReasonReply(reply('{"matches":[]}'), candidates), []);
});

test("a truncated or garbled reply throws instead of pretending nothing matched", () => {
  assert.throws(() => parseReasonReply(reply("I think the first one", "max_tokens"), candidates), /unparseable/);
  assert.throws(() => parseReasonReply({ content: [] }, candidates), /unparseable/);
});

test("counter requests use Sonnet; the drop first pass uses Haiku; same question either way", () => {
  const live = buildReasonParams({ description: "white gold chain", candidates });
  const drop = buildReasonParams({ description: "white gold chain", candidates }, 0, { model: DROP_MODEL });
  assert.equal(live.model, "claude-sonnet-4-6");
  assert.equal(DROP_MODEL, "claude-haiku-4-5");
  assert.equal(drop.model, DROP_MODEL);
  assert.deepEqual({ ...drop, model: live.model }, live, "only the model differs");
});
