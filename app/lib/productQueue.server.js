import prisma from "../db.server.js";
import { unauthenticated } from "../shopify.server.js";
import { cosineSimilarity } from "./matching.js";
import {
  embedText,
  buildProductText,
  textHash,
  hasEmbeddingKey,
} from "./embeddings.server.js";
import {
  reasonMatches,
  verifyBatch,
  blendedScore,
  buildReasonParams,
  DROP_MODEL,
  parseReasonReply,
  getClient as getAnthropic,
} from "./reasoningMatch.server.js";
import { trackAiCall } from "./aiBudget.server.js";
import { getRequestEmbedding } from "./matchRunner.server.js";
import { normalizeRequestTerms } from "./jewelryTerms.js";
import { withinBudget, isOverBudget } from "./budget.js";
import { isDropWindow } from "./dropSchedule.js";

// --- Tunables ---------------------------------------------------------------
const RETRIEVAL_GATE = 0.35; // min cosine for a queued product to be judged for a request
const CHUNK = 40; // candidates per batched reasoning call
const CLAIM_BATCH = 100; // queue rows claimed per drain iteration
const MAX_ATTEMPTS = 5; // give up on a queue row after this many failed drains
const CLAIM_TTL_MIN = 3; // minutes before an abandoned claim is reclaimable
const LEASE_MIN = 2; // drain-lock lease length in minutes
const TIME_BUDGET_MS = 90_000; // leave headroom under the 120s function cap
// Max first-pass judgements per Anthropic batch. Each carries ~40 full product
// descriptions, so this keeps one upload comfortably small for a serverless
// function. More work simply goes in the next batch.
const MAX_BATCH_REQUESTS = 300;

/**
 * Drop and catch-up matching goes through Anthropic's Message Batches API at
 * half price. It is not time-sensitive: a batch is submitted on one drain run
 * and its answers are collected on a later one (usually within the hour; at
 * most the next morning's cron). A live request at the counter never uses
 * this — matchRunner calls the model directly. AI_BATCH=0 turns it off.
 */
const batchMode = () => process.env.AI_BATCH !== "0";

/**
 * Instant-ack side of the webhook: upsert the product event and return. An
 * inactive/archived/deleted product cleans up instead of queueing; a SOLD
 * product (0 available inventory) removes its matches but keeps its embedding
 * flagged out-of-stock so a restock can bring it straight back. A newer event
 * for the same product replaces the queued payload (last-write-wins).
 */
export async function enqueueProduct(shop, product) {
  if (!product?.id) return;
  if (product.active === false) {
    await removeFromMatching(shop, product.id, { gone: true });
    await prisma.productQueue.deleteMany({ where: { shop, productId: product.id } }).catch(() => {});
    return;
  }
  if (product.inStock === false) {
    // SOLD (payload carried tracked inventory showing 0 available): drop its
    // matches everywhere (app, POS, digest all read the Match table), flag the
    // embedding so retrieval skips it, clear MatchEval so a restock
    // re-matches, and skip AI work entirely. Payloads WITHOUT inventory data
    // (inStock undefined) enqueue normally — the drain worker verifies
    // availability against the Admin API before matching.
    await removeFromMatching(shop, product.id, { gone: false });
    await prisma.productQueue.deleteMany({ where: { shop, productId: product.id } }).catch(() => {});
    return;
  }
  await prisma.productQueue.upsert({
    where: { shop_productId: { shop, productId: product.id } },
    update: { payload: product, status: "queued", attempts: 0, claimedAt: null },
    create: { shop, productId: product.id, payload: product, status: "queued" },
  });
}

// Lease-based per-shop mutex: at most one drain worker per shop, so AI
// concurrency is bounded no matter how many webhooks land at once. Returns
// true if acquired. An expired lease (crashed worker) is taken over.
async function acquireDrainLock(shop) {
  const rows = await prisma.$queryRawUnsafe(
    `INSERT INTO "DrainLock" (shop, until) VALUES ($1, now() + interval '${LEASE_MIN} minutes')
     ON CONFLICT (shop) DO UPDATE SET until = now() + interval '${LEASE_MIN} minutes'
     WHERE "DrainLock".until < now()
     RETURNING shop`,
    shop,
  );
  return rows.length > 0;
}

async function renewDrainLock(shop) {
  await prisma.$executeRawUnsafe(
    `UPDATE "DrainLock" SET until = now() + interval '${LEASE_MIN} minutes' WHERE shop = $1`,
    shop,
  );
}

async function releaseDrainLock(shop) {
  await prisma
    .$executeRawUnsafe(`UPDATE "DrainLock" SET until = now() WHERE shop = $1`, shop)
    .catch(() => {});
}

// Claim up to CLAIM_BATCH queued rows (skipping fresh claims by other workers).
async function claimBatch(shop) {
  return prisma.$queryRawUnsafe(
    `UPDATE "ProductQueue" SET "claimedAt" = now(), "updatedAt" = now()
     WHERE id IN (
       SELECT id FROM "ProductQueue"
        WHERE shop = $1 AND status = 'queued'
          AND ("claimedAt" IS NULL OR "claimedAt" < now() - interval '${CLAIM_TTL_MIN} minutes')
        ORDER BY "createdAt"
        LIMIT ${CLAIM_BATCH}
        FOR UPDATE SKIP LOCKED)
     RETURNING id, "productId", payload, attempts`,
    shop,
  );
}

// AUTHORITATIVE availability for a batch of products, in ONE Admin API call.
// Webhook payloads can omit variant inventory fields (scope-dependent), so the
// drain never trusts them: it asks Shopify directly. Returns Map(productId →
// { active, inStock }) — deleted products come back { active: false }. Returns
// null when no working offline token is available (caller falls back to
// treating queued items as in stock; the daily backfill/cron self-corrects).
async function fetchAvailability(shop, productIds) {
  try {
    // Offline admin client — the library refreshes the expiring offline token
    // via the durable refresh token (works with no user present).
    const { admin } = await unauthenticated.admin(shop);
    const res = await admin.graphql(
      `#graphql
       query Avail($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { id status totalInventory tracksInventory } } }`,
      { variables: { ids: productIds } },
    );
    const json = await res.json();
    const data = json.data?.nodes;
    if (!data) return null;
    const map = new Map();
    for (const n of data) {
      if (!n?.id) continue;
      map.set(n.id, {
        active: n.status === "ACTIVE",
        inStock: !n.tracksInventory || (n.totalInventory ?? 0) > 0,
      });
    }
    // Ids Shopify returned nothing for = deleted products.
    for (const id of productIds) if (!map.has(id)) map.set(id, { active: false, inStock: false });
    return map;
  } catch (err) {
    console.error("[drain] availability fetch failed:", err?.message || err);
    return null;
  }
}

/**
 * Mid-week sell-through screening (NO AI): verify the given queued products'
 * availability against the Admin API and clean up any that are sold or gone —
 * so a sale removes its matches within seconds even though matching itself
 * only runs in the weekly drop window. In-stock items stay queued for Tuesday.
 */
export async function screenQueueAvailability(shop, productIds) {
  if (!productIds?.length) return 0;
  const avail = await fetchAvailability(shop, productIds);
  if (!avail) return 0;
  let removed = 0;
  for (const [productId, a] of avail) {
    if (a.active && a.inStock) continue;
    await removeFromMatching(shop, productId, { gone: !a.active });
    await prisma.productQueue.deleteMany({ where: { shop, productId } }).catch(() => {});
    removed++;
  }
  return removed;
}

// Cleanup for a product that is archived/deleted (gone=true) or sold: drop its
// non-declined matches and reasoned-pair records; gone also drops the
// embedding, sold just flags it out-of-stock (kept for restocks).
async function removeFromMatching(shop, productId, { gone }) {
  await prisma.match.deleteMany({ where: { shop, productId, declined: false } });
  await prisma.matchEval.deleteMany({ where: { shop, productId } }).catch(() => {});
  if (gone) {
    await prisma.productEmbedding.deleteMany({ where: { productId } }).catch(() => {});
  } else {
    await prisma.productEmbedding
      .updateMany({ where: { shop, productId }, data: { inStock: false } })
      .catch(() => {});
  }
}

// Ensure a queued product has a stored embedding (re-embed only when its text
// hash changed). Only in-stock products reach this point (enqueueProduct plus
// the drain's authoritative availability check filter sold ones), so this also
// flips inStock back on — covering restocks whose text didn't change. Returns
// the vector or null on failure.
async function ensureProductEmbedding(shop, product) {
  const text = buildProductText(product);
  const hash = textHash(text);
  const existing = await prisma.productEmbedding.findUnique({
    where: { productId: product.id },
    select: { hash: true, embedding: true, inStock: true },
  });
  if (existing && existing.hash === hash) {
    if (!existing.inStock) {
      await prisma.productEmbedding
        .updateMany({ where: { productId: product.id }, data: { inStock: true } })
        .catch(() => {});
    }
    return { vec: existing.embedding, hash };
  }
  const vec = await embedText(text, "document").catch(() => null);
  if (!vec) return null;
  await prisma.productEmbedding.upsert({
    where: { productId: product.id },
    update: { hash, embedding: vec, title: product.title, description: product.description, price: product.price, image: product.image, inStock: true },
    create: { shop, productId: product.id, hash, embedding: vec, title: product.title, description: product.description, price: product.price, image: product.image, inStock: true },
  });
  return { vec, hash };
}

/**
 * Pre-compute embeddings for queued products, OUTSIDE the weekly drop window.
 *
 * Why this exists: the drop window has a 90-second budget, and embedding runs
 * at roughly 7.4s per 100 products. A backlog of ~4,000 therefore needs ~5
 * minutes of pure embedding — so the window was spending its entire budget on
 * Voyage round-trips and timing out before reaching the AI matching it exists
 * to do. Every DropRun came back "partial" and the queue grew every week:
 * 4,120 rows, none of them ever attempted (attempts=0 across the board).
 *
 * Embedding is cheap (Voyage) and matching is expensive (Anthropic), so only
 * the cheap half is moved out of the window. This adds ZERO Anthropic cost.
 *
 * Deliberately conservative:
 *  - Queue rows are NOT claimed and NOT deleted. This only warms a cache; the
 *    window drain still does the real work and remains the only thing that
 *    matches, deletes rows, or spends AI budget.
 *  - A newly created embedding is stored with inStock=false, so a product that
 *    has not yet passed the drain's authoritative availability check can never
 *    surface to a salesperson as in-stock. The drain flips it true once it has
 *    verified the product against the Admin API.
 *  - Existing rows keep their current inStock value.
 */
export async function prewarmEmbeddings(shop, { timeBudgetMs = 60_000, limit = 400 } = {}) {
  const stats = { examined: 0, embedded: 0, unchanged: 0, failed: 0, remaining: 0 };
  if (!hasEmbeddingKey()) return { ...stats, skipped: "no embedding key" };

  // Select rows that actually need work, NOT simply the oldest N.
  //
  // Queue rows are never deleted here, so ordering by createdAt alone would
  // hand back the same oldest N on every run: once those were embedded, each
  // subsequent run would re-examine them, find nothing to do, and never reach
  // the rest of the backlog. Prioritising products with no embedding row at
  // all makes repeated runs walk forward through the queue.
  const rows = await prisma.$queryRawUnsafe(
    `
    SELECT q.id, q.payload
    FROM "ProductQueue" q
    LEFT JOIN "ProductEmbedding" e ON e."productId" = q."productId"
    WHERE q.shop = $1 AND q.status = 'queued'
    ORDER BY (e."productId" IS NOT NULL), q."createdAt" ASC
    LIMIT $2
    `,
    shop,
    limit,
  );

  const deadline = Date.now() + timeBudgetMs;
  for (const row of rows) {
    if (Date.now() >= deadline) break;
    const product = row.payload;
    if (!product?.id) continue;
    stats.examined++;

    const text = buildProductText(product);
    const hash = textHash(text);
    const existing = await prisma.productEmbedding.findUnique({
      where: { productId: product.id },
      select: { hash: true },
    });
    if (existing && existing.hash === hash) {
      stats.unchanged++;
      continue;
    }

    const vec = await embedText(text, "document").catch(() => null);
    if (!vec) {
      stats.failed++;
      continue;
    }
    await prisma.productEmbedding.upsert({
      where: { productId: product.id },
      // Only the vector and the text it was derived from. inStock is NOT set
      // here — see the note above.
      update: {
        hash,
        embedding: vec,
        title: product.title,
        description: product.description,
        price: product.price,
        image: product.image,
      },
      create: {
        shop,
        productId: product.id,
        hash,
        embedding: vec,
        title: product.title,
        description: product.description,
        price: product.price,
        image: product.image,
        inStock: false,
      },
    });
    stats.embedded++;
  }

  stats.remaining = await prisma.productQueue.count({ where: { shop, status: "queued" } });
  return stats;
}

// Write one judged chunk: every pair gets a MatchEval ("ok", accepted or not)
// so this product version is never re-judged for this request, and accepted
// pairs become Matches. Shared by the live path and batch collection.
async function writeJudgedChunk(shop, request, chunk, matches, stats) {
  const accepted = new Map(matches.map((m) => [m.productId, m]));
  const dbOps = [];
  for (const c of chunk) {
    const m = accepted.get(c.productId);
    dbOps.push(
      prisma.matchEval.upsert({
        where: { requestId_productId: { requestId: request.id, productId: c.productId } },
        update: { productHash: c._hash, matched: !!m, status: "ok", error: null },
        create: { shop, requestId: request.id, productId: c.productId, productHash: c._hash, matched: !!m, status: "ok" },
      }),
    );
    if (m) {
      const overBudget = isOverBudget(request.budget, c.price);
      const needsReview = m.confidence !== "high";
      const score = blendedScore(m.confidence, c._sim);
      stats.matched++;
      dbOps.push(
        prisma.match.upsert({
          where: { requestId_productId: { requestId: request.id, productId: c.productId } },
          update: { score, confidence: m.confidence, reasoning: m.reason, needsReview, overBudget, productTitle: c.title, productPrice: c.price, productImage: c._image },
          create: { shop, requestId: request.id, productId: c.productId, productTitle: c.title, productPrice: c.price, productImage: c._image, score, confidence: m.confidence, reasoning: m.reason, needsReview, overBudget, matchedKeywords: [], declined: false },
        }),
      );
    }
  }
  await Promise.all(dbOps);
}

// A chunk whose judgement failed: record each pair as "error" (provably
// attempted, not "never evaluated"). The dedupe skips only "ok" pairs, so these
// are redone on a later run.
async function recordChunkError(shop, request, chunk, err, stats) {
  stats.evalErrors += chunk.length;
  const emsg = String(err?.message || err).slice(0, 300);
  await Promise.all(
    chunk.map((c) =>
      prisma.matchEval
        .upsert({
          where: { requestId_productId: { requestId: request.id, productId: c.productId } },
          update: { productHash: c._hash, matched: false, status: "error", error: emsg },
          create: { shop, requestId: request.id, productId: c.productId, productHash: c._hash, matched: false, status: "error", error: emsg },
        })
        .catch(() => {}),
    ),
  );
}

/**
 * Send the collected first-pass judgements as ONE half-price batch. The queue
 * rows involved are held as "batched" until collectBatches writes the answers.
 * If anything fails before Anthropic accepts the batch, the rows stay queued
 * and claimed, and are picked up again once the claim expires — nothing lost.
 */
async function submitBatch(shop, pending, heldRowIds, { critical, stats }) {
  const client = getAnthropic();
  if (!client) return;
  try {
    // Counted against the same daily budget as live calls, one per judgement.
    for (let i = 0; i < pending.length; i++) {
      await trackAiCall({ critical, reason: `drop batch ${shop}` });
    }
  } catch (err) {
    console.error("[drain] AI budget reached while preparing batch — leaving work queued:", err?.message || err);
    stats.aborted = true;
    return;
  }

  const items = {};
  const requests = [];
  for (const p of pending) {
    items[p.customId] = {
      requestId: p.request.id,
      candidates: p.chunk.map((c) => ({
        productId: c.productId,
        title: c.title,
        price: c.price,
        hash: c._hash,
        image: c._image,
        sim: c._sim,
        rowId: c._rowId,
      })),
    };
    requests.push({
      custom_id: p.customId,
      // Drop first pass on Haiku (see DROP_MODEL); the strict double-check at
      // collection stays on Sonnet.
      params: buildReasonParams(
        { description: p.reasoningText, notes: p.notesText, budget: null, candidates: p.chunk },
        0,
        { model: DROP_MODEL },
      ),
    });
  }

  const row = await prisma.aiBatch.create({
    data: { shop, status: "submitting", critical, items, rowIds: [...heldRowIds], requestCount: requests.length },
  });
  try {
    const batch = await client.messages.batches.create({ requests });
    await prisma.aiBatch.update({ where: { id: row.id }, data: { anthropicId: batch.id, status: "submitted" } });
    await prisma.productQueue.updateMany({ where: { id: { in: [...heldRowIds] } }, data: { status: "batched" } });
    stats.batched = (stats.batched || 0) + requests.length;
  } catch (err) {
    console.error("[drain] batch submit failed — rows stay queued:", err?.message || err);
    await prisma.aiBatch
      .update({ where: { id: row.id }, data: { status: "failed", note: String(err?.message || err).slice(0, 300) } })
      .catch(() => {});
    stats.aborted = true;
  }
}

/**
 * Collect every finished batch for a shop: write each answer exactly as the
 * live path would (including the strict double-check, run live because it only
 * touches the few proposed matches), then release the held queue rows.
 * Resumable: an interrupted collection is picked up next run, and chunks that
 * were already written are skipped.
 */
async function collectBatches(shop, { deadline, stats }) {
  const client = getAnthropic();
  if (!client) return;
  const open = await prisma.aiBatch.findMany({ where: { shop, status: "submitted" }, orderBy: { createdAt: "asc" } });
  for (const batch of open) {
    if (Date.now() > deadline) return;
    const info = await client.messages.batches.retrieve(batch.anthropicId);
    if (info.processing_status !== "ended") {
      stats.batchesWaiting = (stats.batchesWaiting || 0) + 1;
      continue;
    }

    const rowIds = Array.isArray(batch.rowIds) ? batch.rowIds : [];
    const rows = await prisma.productQueue.findMany({
      where: { id: { in: rowIds } },
      select: { id: true, productId: true, payload: true, attempts: true, status: true },
    });
    // Only rows still held by THIS batch. A row re-queued by a newer product
    // update has a new payload and will be judged again on its own.
    const held = rows.filter((r) => r.status === "batched");
    const payloadByProduct = new Map(held.map((r) => [r.productId, r.payload]));
    const items = batch.items || {};
    const requestIds = [...new Set(Object.values(items).map((i) => i.requestId))];
    const requests = await prisma.request.findMany({
      where: { id: { in: requestIds }, shop, status: { in: ["active", "pending", "in_review"] }, requestKind: "item" },
    });
    const reqById = new Map(requests.map((r) => [r.id, r]));

    const failedRows = new Set();
    let interrupted = false;
    const results = await client.messages.batches.results(batch.anthropicId);
    for await (const r of results) {
      if (Date.now() > deadline) { interrupted = true; break; }
      const item = items[r.custom_id];
      const request = item && reqById.get(item.requestId);
      if (!request) continue; // closed or deleted since — nothing to write
      const chunk = item.candidates
        .filter((c) => payloadByProduct.has(c.productId))
        .map((c) => ({
          productId: c.productId,
          title: c.title,
          description: payloadByProduct.get(c.productId)?.description || "",
          price: c.price,
          _hash: c.hash,
          _image: c.image,
          _sim: c.sim,
          _rowId: c.rowId,
        }));
      if (chunk.length === 0) continue; // products sold/removed since
      const written = await prisma.matchEval.count({
        where: { requestId: request.id, productId: { in: chunk.map((c) => c.productId) }, status: "ok" },
      });
      if (written === chunk.length) continue; // done on an earlier, interrupted run

      stats.evalsAttempted += chunk.length;
      try {
        if (r.result.type !== "succeeded") throw new Error(`batch item ${r.result.type}`);
        let matches = parseReasonReply(r.result.message, chunk);
        if (matches.length > 0) {
          const byId = new Map(chunk.map((c) => [c.productId, c]));
          const pass = await verifyBatch({
            description: normalizeRequestTerms(request.description || ""),
            notes: normalizeRequestTerms(request.matchNotes || ""),
            candidates: matches.map((m) => byId.get(m.productId)).filter(Boolean),
            critical: batch.critical,
            reason: `drop batch ${shop} (verify)`,
          });
          matches = matches.filter((m) => pass.has(m.productId));
        }
        await writeJudgedChunk(shop, request, chunk, matches, stats);
        stats.evalsCompleted += chunk.length;
      } catch (err) {
        if (err?.budgetExceeded) {
          console.error("[drain] AI budget reached while collecting — resuming next run:", err.message);
          stats.aborted = true;
          interrupted = true;
          break;
        }
        console.error("[drain] batch item failed for request", request.id, err?.message || err);
        await recordChunkError(shop, request, chunk, err, stats);
        for (const c of chunk) failedRows.add(c._rowId);
      }
    }
    if (interrupted) return; // batch stays "submitted"; finished chunks are skipped next time

    const doneIds = held.filter((r) => !failedRows.has(r.id)).map((r) => r.id);
    if (doneIds.length) {
      await prisma.productQueue.deleteMany({ where: { id: { in: doneIds }, status: "batched" } });
      stats.processed += doneIds.length;
    }
    for (const r of held) {
      if (!failedRows.has(r.id)) continue;
      const attempts = r.attempts + 1;
      await prisma.productQueue
        .updateMany({
          where: { id: r.id, status: "batched" },
          data: { attempts, status: attempts >= MAX_ATTEMPTS ? "failed" : "queued", claimedAt: null },
        })
        .catch(() => {});
    }
    await prisma.aiBatch.update({ where: { id: batch.id }, data: { status: "done", collectedAt: new Date() } });
    stats.batchesCollected = (stats.batchesCollected || 0) + 1;
  }
}

/**
 * Drain the product queue for a shop: claim → batch per request → ONE reasoning
 * call per ~40 candidates (+ one batched verify) → upsert matches + MatchEval.
 * Sends NO email — new matches surface in-app/POS immediately and are announced
 * by the scheduled digest (/api/digest) only. Runs under a per-shop lease so a
 * webhook flood never fans out concurrent AI work; a 3,700-product bulk sync
 * costs ~tens of AI calls per request instead of tens of thousands.
 *
 * Returns { processed, matched, aborted } — aborted is set when the AI budget
 * kill switch (or a dead key) stops work with items still queued.
 *
 * WEEKLY SCHEDULE: inventory only changes at the Tuesday 4 PM ET drop, so the
 * drain refuses to run outside that window (see app/lib/dropSchedule.js) —
 * mid-week product-record churn just accumulates in the queue at zero AI cost
 * and is judged once during the next drop window. Pass { force: true }
 * (manual /api/drain-queue?force=1 only) to override.
 */
/**
 * @param {object} [opts]
 * @param {boolean} [opts.force]    ignore the weekly drop window
 * @param {boolean} [opts.critical] this is an in-flight drop that must finish.
 *   Its AI calls may pass the soft daily cap (the hard ceiling still applies),
 *   because stopping at call 500 of 600 leaves the catalogue half-judged and
 *   nothing retries the remainder — a customer's piece then sits unmatched for
 *   a week to save a few cents.
 */
export async function drainProductQueue(shop, { force = false, critical = false } = {}) {
  const stats = {
    processed: 0,
    matched: 0,
    aborted: false,
    embedFailures: 0, // products that couldn't be embedded this drain
    evalsAttempted: 0, // (request × product) pairs sent to the AI
    evalsCompleted: 0, // pairs that finished evaluation (matched or not)
    evalErrors: 0, // pairs whose evaluation errored (recorded, retried next run)
  };
  const windowOk = force || isDropWindow();
  // Finished batches are collected whenever ANY drain runs — the answers are
  // already paid for, so they should never wait for the drop window.
  const openBatches = await prisma.aiBatch.count({ where: { shop, status: "submitted" } });
  if (!windowOk && openBatches === 0) return { ...stats, skipped: "outside weekly drop window" };
  if (!hasEmbeddingKey() || !process.env.ANTHROPIC_API_KEY) return stats; // leave queued
  if (!(await acquireDrainLock(shop))) return stats; // another worker is on it

  const deadline = Date.now() + TIME_BUDGET_MS;
  const useBatch = batchMode();
  const pending = []; // first-pass judgements waiting to go out as one batch
  const heldRowIds = new Set(); // queue rows those judgements cover
  try {
    if (openBatches > 0) await collectBatches(shop, { deadline, stats });
    if (!windowOk) return { ...stats, skipped: "outside weekly drop window" };

    while (Date.now() < deadline && pending.length < MAX_BATCH_REQUESTS) {
      const claimed = await claimBatch(shop);
      if (claimed.length === 0) break;
      await renewDrainLock(shop);
      // Set when the time budget interrupts this claim batch mid-way. The batch
      // is then left claimed (reclaimable after CLAIM_TTL) instead of deleted —
      // pairs already judged are skipped next time via MatchEval, so the redo
      // is cheap and nothing is silently lost.
      let interrupted = false;

      // AUTHORITATIVE availability gate: verify every claimed product against
      // the Admin API (one bulk call). Archived/deleted/sold products are
      // cleaned up and never reach embedding or AI. (If the token is stale and
      // the fetch fails, proceed best-effort — the daily backfill corrects.)
      const avail = await fetchAvailability(shop, claimed.map((r) => r.productId));
      const excludedIds = new Set();
      if (avail) {
        for (const row of claimed) {
          const a = avail.get(row.productId);
          if (a && (!a.active || !a.inStock)) {
            await removeFromMatching(shop, row.productId, { gone: !a.active });
            excludedIds.add(row.id);
          }
        }
        if (excludedIds.size) {
          await prisma.productQueue.deleteMany({ where: { id: { in: [...excludedIds] } } });
          stats.processed += excludedIds.size;
        }
      }

      const items = claimed.filter((r) => !excludedIds.has(r.id)).map((row) => ({ row, product: row.payload }));
      const failedIds = new Set(); // queue row ids to retry later

      // 1) Embeddings (only re-embeds when the product text actually changed).
      // A failure keeps the row queued to retry — never silently skipped.
      const prodInfo = new Map(); // productId -> { vec, hash }
      for (const { row, product } of items) {
        const info = await ensureProductEmbedding(shop, product);
        if (info) prodInfo.set(product.id, info);
        else { failedIds.add(row.id); stats.embedFailures++; }
      }

      // 2) Cheap gates in bulk: existing matches + already-reasoned pairs.
      const productIds = items.map((i) => i.product.id);
      // ONLY item requests. A service job, a buying enquiry, a price question
      // or spam has nothing in the catalogue to match, so every pair sent to
      // the AI for one is money spent on a guaranteed non-answer.
      //
      // Intake already refuses to match these, but that only covers new
      // submissions: the drain re-evaluates EVERY open request against every
      // queued product, so without this filter the junk gets re-judged against
      // the whole catalogue on every single drop. Measured on the live store:
      // 4 non-item requests x ~4,500 queued products, being re-sent to the AI
      // week after week.
      //
      // "vague" is excluded for the same reason — it is a real customer, but
      // there is nothing searchable in the text until someone calls them.
      const requests = await prisma.request.findMany({
        where: {
          shop,
          status: { in: ["active", "pending", "in_review"] },
          requestKind: "item",
        },
      });
      const existing = await prisma.match.findMany({
        where: { shop, productId: { in: productIds } },
        select: { requestId: true, productId: true },
      });
      const known = new Set(existing.map((m) => `${m.requestId}|${m.productId}`));
      const evals = await prisma.matchEval.findMany({
        where: { shop, productId: { in: productIds } },
        select: { requestId: true, productId: true, productHash: true, status: true },
      });
      // Dedupe skips ONLY pairs already evaluated OK at this exact product
      // version. An errored pair (status "error") or a new version is re-evaluated
      // — so an error never permanently suppresses a pair.
      const okEvalHash = new Map(
        evals.filter((e) => e.status === "ok").map((e) => [`${e.requestId}|${e.productId}`, e.productHash]),
      );

      // 3) Per request: gate → chunked batched reasoning → batched verify.
      for (const request of requests) {
        const reqVec = await getRequestEmbedding(request);
        if (!reqVec) continue;

        const candidates = [];
        for (const { row, product } of items) {
          const info = prodInfo.get(product.id);
          if (!info || failedIds.has(row.id)) continue;
          const key = `${request.id}|${product.id}`;
          if (known.has(key)) continue; // already matched
          if (okEvalHash.get(key) === info.hash) continue; // already reasoned OK, unchanged
          if (!withinBudget(request.budget, product.price)) continue;
          const sim = cosineSimilarity(reqVec, info.vec);
          if (sim < RETRIEVAL_GATE) continue;
          candidates.push({ productId: product.id, title: product.title, description: product.description, price: product.price, _rowId: row.id, _hash: info.hash, _image: product.image, _sim: sim });
        }

        const reasoningText = normalizeRequestTerms(request.description || "");
        const notesText = normalizeRequestTerms(request.matchNotes || "");
        for (let i = 0; i < candidates.length; i += CHUNK) {
          const chunk = candidates.slice(i, i + CHUNK);
          if (useBatch) {
            // Half-price path: queue the question, answer it on a later run.
            pending.push({ customId: `r${pending.length}`, request, chunk, reasoningText, notesText });
            for (const c of chunk) heldRowIds.add(c._rowId);
            continue;
          }
          stats.evalsAttempted += chunk.length;
          let matches;
          try {
            matches = await reasonMatches({
              description: reasoningText,
              notes: notesText,
              budget: null, // budget is a soft ranking factor, never an AI gate
              candidates: chunk,
              critical,
              reason: `drop drain ${shop}`,
              model: DROP_MODEL,
            });
            if (matches.length > 0) {
              const cById = new Map(chunk.map((c) => [c.productId, c]));
              const pass = await verifyBatch({
                description: reasoningText,
                notes: notesText,
                candidates: matches.map((m) => cById.get(m.productId)).filter(Boolean),
                critical,
                reason: `drop drain ${shop} (verify)`,
              });
              matches = matches.filter((m) => pass.has(m.productId));
            }
          } catch (err) {
            if (err?.budgetExceeded) {
              // Kill switch: stop ALL work now; items stay queued for tomorrow.
              console.error("[drain] AI budget exhausted — aborting drain:", err.message);
              stats.aborted = true;
              return stats;
            }
            if (err?.status === 401 || err?.status === 403 || err?.status === 400) {
              // Dead key / no credits — nothing will succeed; leave everything queued.
              console.error("[drain] Anthropic unavailable — aborting drain:", err?.message || err);
              stats.aborted = true;
              return stats;
            }
            // Transient chunk failure (already retried inside reason/verify):
            // the rows stay queued and the pairs are redone next drain.
            console.error("[drain] chunk failed for request", request.id, err?.message || err);
            await recordChunkError(shop, request, chunk, err, stats);
            for (const c of chunk) failedIds.add(c._rowId);
            continue;
          }
          stats.evalsCompleted += chunk.length;

          await writeJudgedChunk(shop, request, chunk, matches, stats);
          // Batch mode never waits on the model here, so it never needs to
          // stop mid-claim (which would leave some requests unjudged for rows
          // that are then held by the batch).
          if (!useBatch && Date.now() > deadline) { interrupted = true; break; }
        }
        if (interrupted) break;
      }

      if (interrupted) break; // leave the whole claim batch for the next drain

      // 4) Queue bookkeeping: done rows leave; failed rows retry (capped).
      // (excludedIds were already deleted by the availability gate above.)
      const doneIds = claimed
        .map((r) => r.id)
        .filter((id) => !failedIds.has(id) && !excludedIds.has(id) && !heldRowIds.has(id));
      if (doneIds.length) {
        await prisma.productQueue.deleteMany({ where: { id: { in: doneIds } } });
        stats.processed += doneIds.length;
      }
      for (const row of claimed) {
        if (!failedIds.has(row.id)) continue;
        const attempts = row.attempts + 1;
        await prisma.productQueue
          .update({
            where: { id: row.id },
            // Keep claimedAt set so the retry waits out CLAIM_TTL instead of
            // being reclaimed instantly (a transient outage must not burn all
            // attempts in one drain). MAX_ATTEMPTS exhausted → parked as
            // "failed" (no infinite retry fuel).
            data: { attempts, status: attempts >= MAX_ATTEMPTS ? "failed" : "queued" },
          })
          .catch(() => {});
      }
    }
    if (pending.length > 0) await submitBatch(shop, pending, heldRowIds, { critical, stats });
  } finally {
    await releaseDrainLock(shop);
  }
  return stats;
}
