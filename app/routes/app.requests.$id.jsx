import { useState, useEffect } from "react";
import { useLoaderData, useActionData, Form, Link, useFetcher } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { sendNoteEmail } from "../lib/email.server";
import { runMatchesForRequest, isMatchStalled, reapStalledMatches } from "../lib/matchRunner.server";
import { parseBudgetFromNotes } from "../lib/budget";
import { workState } from "../lib/requestWork.js";
import { matchFit, DECLINE_REASONS, GROUPS } from "../lib/nextAction.js";
import { photoUrlFor } from "../lib/requestPhoto.server";

export const loader = async ({ request, params }) => {
  const { session } = await authenticate.admin(request);
  const findReq = () =>
    prisma.request.findFirst({
      where: { id: params.id, shop: session.shop },
      include: {
        matches: {
          where: { declined: false },
          // Pieces already picked to show first, then in-budget before
          // over-budget, each by score.
          orderBy: [
            { keptAt: { sort: "desc", nulls: "last" } },
            { overBudget: "asc" },
            { score: "desc" },
            { createdAt: "desc" },
          ],
        },
        notes: {
          orderBy: { createdAt: "asc" },
        },
        // Estate pieces the appraiser has put forward for this request.
        estateSuggestions: {
          where: { status: { in: ["suggested", "approved", "appraised"] } },
          orderBy: { createdAt: "asc" },
        },
        // Every match ever found, declined included — tells "never found
        // anything" apart from "all turned down" (see requestWork.js).
        _count: { select: { matches: true } },
        photo: { select: { createdAt: true } },
      },
    });

  let req = await findReq();
  if (!req) {
    throw new Response("Request not found", { status: 404 });
  }
  // Self-heal on view: a matching pass killed mid-flight (function timeout,
  // deploy, crashed worker) can never write its own error state, so the row
  // would otherwise show "Finding matches…" forever. Reap it and re-read so the
  // page renders the actionable Retry state instead of a permanent spinner.
  if (isMatchStalled(req)) {
    await reapStalledMatches(session.shop);
    req = (await findReq()) ?? req;
  }
  // The same "what happens next" the POS and the Requests list show.
  const work = workState(req);
  return {
    req,
    nextLabel: work.nextAction.label,
    nextIsTodo: work.nextAction.group === GROUPS.DO,
    nonDesigner: work.nonDesigner,
    photoUrl: photoUrlFor(req, session.shop),
  };
};

export const action = async ({ request, params }) => {
  const { session } = await authenticate.admin(request);
  const data = await request.formData();
  const act = data.get("_action");

  // One match: the same decisions the iPad records (api.pos.matches.$id.jsx).
  // Every write is scoped to this request AND this shop.
  const matchWhere = { id: String(data.get("matchId") || ""), requestId: params.id, shop: session.shop };
  const reasonKey = (raw) => {
    const key = String(raw || "").trim();
    return Object.prototype.hasOwnProperty.call(DECLINE_REASONS, key) ? key : null;
  };

  if (act === "keep") {
    await prisma.match.updateMany({
      where: matchWhere,
      data: { keptAt: new Date(), read: true, declined: false, declinedAt: null, declineReason: null },
    });
  }

  if (act === "unkeep") {
    await prisma.match.updateMany({ where: matchWhere, data: { keptAt: null } });
  }

  if (act === "decline") {
    const m = await prisma.match.findFirst({ where: matchWhere, select: { id: true, productTitle: true } });
    if (m) {
      await prisma.match.updateMany({
        where: matchWhere,
        data: { declined: true, read: true, keptAt: null, declinedAt: new Date(), declineReason: null },
      });
      // Returned so the page can offer Undo (and an optional "why").
      return { declined: { id: m.id, title: m.productTitle } };
    }
  }

  if (act === "undo-decline") {
    await prisma.match.updateMany({
      where: matchWhere,
      data: { declined: false, declinedAt: null, declineReason: null },
    });
  }

  if (act === "reason") {
    await prisma.match.updateMany({ where: matchWhere, data: { declineReason: reasonKey(data.get("reason")) } });
    return { reasonSaved: true };
  }

  if (act === "status") {
    const status = String(data.get("status"));
    if (["active", "fulfilled", "archived"].includes(status)) {
      await prisma.request.updateMany({
        where: { id: params.id, shop: session.shop },
        data: { status },
      });
    }
  }

  if (act === "rematch") {
    // Re-run matching for a request whose initial pass failed (or that a user
    // wants refreshed). Runs synchronously — runMatchesForRequest records the
    // new matchState ("ok"/"error") itself.
    const req = await prisma.request.findFirst({
      where: { id: params.id, shop: session.shop },
    });
    if (req) {
      await prisma.request.update({
        where: { id: req.id },
        data: { matchState: "pending", matchError: null },
      });
      await runMatchesForRequest(null, req);
    }
  }

  if (act === "save-match-notes") {
    // Save refinement notes and immediately re-run matching over the combined
    // description + notes. Clearing `embedding` forces a re-embed from the new
    // combined text; a budget stated in the notes updates the request budget.
    const matchNotes = String(data.get("matchNotes") || "").trim() || null;
    const parsedBudget = parseBudgetFromNotes(matchNotes);
    const req = await prisma.request.findFirst({
      where: { id: params.id, shop: session.shop },
    });
    if (req) {
      const updated = await prisma.request.update({
        where: { id: req.id },
        data: {
          matchNotes,
          embedding: null,
          matchState: "pending",
          matchError: null,
          ...(parsedBudget != null ? { budget: parsedBudget } : {}),
        },
      });
      await runMatchesForRequest(null, updated);
    }
    return { notesSaved: true };
  }

  if (act === "decline-all") {
    await prisma.match.updateMany({
      where: { requestId: params.id, shop: session.shop, declined: false },
      data: { declined: true, read: true, keptAt: null, declinedAt: new Date() },
    });
  }

  // Yes / no on an estate piece the appraiser put forward — the same decision
  // a salesperson makes on the iPad, for when they are at a desk instead.
  // Only a yes makes it appraisal work.
  if (act === "estate-decide") {
    const decision = String(data.get("decision") || "");
    if (decision === "approved" || decision === "declined") {
      await prisma.estateSuggestion.updateMany({
        where: {
          id: String(data.get("suggestionId") || ""),
          requestId: params.id,
          shop: session.shop,
          status: "suggested",
        },
        data: { status: decision, decidedAt: new Date(), decidedBy: "Office" },
      });
    }
  }

  if (act === "add-note") {
    const authorName = String(data.get("authorName") || "Staff").trim();
    const body = String(data.get("body") || "").trim();
    const notifyStaff = data.get("notifyStaff") === "on";

    const owned = await prisma.request.count({ where: { id: params.id, shop: session.shop } });
    if (body && authorName && owned) {
      await prisma.note.create({
        data: {
          shop: session.shop,
          requestId: params.id,
          authorName,
          body,
          notifyStaff,
        },
      });

      if (notifyStaff && process.env.RESEND_API_KEY) {
        const req = await prisma.request.findFirst({ where: { id: params.id, shop: session.shop } });
        if (req) {
          sendNoteEmail({
            salespersonName: req.salespersonName,
            salespersonEmail: req.salespersonEmail,
            customerName: req.customerName,
            authorName,
            body,
            shop: session.shop,
          }).catch((err) => console.error("[email] note send failed:", err));
        }
      }
    }
  }

  return null;
};

// Convert a Shopify product GID (gid://shopify/Product/123) into an
// App Bridge link that opens the product page in the admin top frame.
function adminProductUrl(productGid) {
  const id = String(productGid || "").split("/").pop();
  return id ? `shopify:admin/products/${id}` : "#";
}

function DetailField({ label, value }) {
  return (
    <div>
      <div
        style={{
          fontSize: 11,
          fontWeight: 600,
          textTransform: "uppercase",
          letterSpacing: "0.5px",
          color: "#6d7175",
          marginBottom: 4,
        }}
      >
        {label}
      </div>
      <div style={{ fontSize: 14, color: "#212326" }}>{value}</div>
    </div>
  );
}

const tileButton = {
  width: "100%",
  whiteSpace: "nowrap",
  flex: 1,
  borderRadius: 6,
  padding: "10px 12px",
  fontSize: 14,
  fontWeight: 600,
  cursor: "pointer",
};

/**
 * One matched piece. Same words and the same two decisions as the iPad:
 * "Keep to show" or "Not a fit" — no percentage score, no "mark read".
 * Reading a match is not a decision; the salesperson's list only moves on
 * when somebody says yes or no to the piece.
 */
function MatchTile({ m, budget, isLast, nonDesigner }) {
  const fit = matchFit(m);
  const close = fit === "Close match";
  const kept = Boolean(m.keptAt);
  const productHref = adminProductUrl(m.productId);
  const overAmount =
    m.overBudget && budget != null && m.productPrice != null
      ? m.productPrice - budget
      : 0;
  return (
    <div
      style={{
        border: `${kept ? 2 : 1}px solid ${kept ? "#1a7a4a" : !m.read ? "#005bd3" : "#e1e3e5"}`,
        borderRadius: 8,
        padding: 12,
        background: kept ? "#f3faf5" : !m.read ? "#f3f7fe" : "#fff",
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      <a
        href={productHref}
        target="_top"
        style={{
          textDecoration: "none",
          color: "inherit",
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        {m.productImage ? (
          <img
            src={m.productImage}
            alt={m.productTitle}
            style={{
              width: "100%",
              aspectRatio: "1 / 1",
              objectFit: "cover",
              borderRadius: 4,
              border: "1px solid #e1e3e5",
              cursor: "pointer",
            }}
          />
        ) : (
          <div
            style={{
              width: "100%",
              aspectRatio: "1 / 1",
              background: "#f6f6f7",
              borderRadius: 4,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#8c9196",
              fontSize: 12,
            }}
          >
            No photo
          </div>
        )}

        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {kept ? (
            <span style={{ fontSize: 12, fontWeight: 700, padding: "2px 8px", borderRadius: 12, background: "#1a7a4a", color: "#fff" }}>
              Picked to show
            </span>
          ) : (
            !m.read && (
              <span style={{ fontSize: 12, fontWeight: 700, padding: "2px 8px", borderRadius: 12, background: "#005bd3", color: "#fff" }}>
                New
              </span>
            )
          )}
          <span
            style={{
              fontSize: 12,
              fontWeight: 600,
              padding: "2px 8px",
              borderRadius: 12,
              background: close ? "#e3f1df" : "#f1f2f3",
              color: close ? "#1a7a4a" : "#4a4a4a",
            }}
          >
            {fit}
          </span>
        </div>

        <div style={{ fontWeight: 600, fontSize: 14, lineHeight: 1.3, color: "#005bd3" }}>
          {m.productTitle}
        </div>

        {m.productPrice != null && (
          <div style={{ fontSize: 15, fontWeight: 700, color: "#212326" }}>
            ${m.productPrice.toLocaleString()}
          </div>
        )}
      </a>

      {m.overBudget && (
        <div
          style={{
            fontSize: 12,
            fontWeight: 600,
            color: "#a85100",
            background: "#fff5e6",
            border: "1px solid #ffd79d",
            borderRadius: 6,
            padding: "4px 8px",
          }}
        >
          Over their budget{overAmount > 0 ? ` by $${overAmount.toLocaleString()}` : ""}
        </div>
      )}

      {/* Stacked, full width: on a 4-across grid side-by-side buttons wrapped
          "Keep to show" onto two lines. */}
      <div style={{ marginTop: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
        {kept ? (
          <Form method="post" style={{ display: "flex" }}>
            <input type="hidden" name="_action" value="unkeep" />
            <input type="hidden" name="matchId" value={m.id} />
            <button type="submit" style={{ ...tileButton, background: "#fff", border: "1px solid #c9cccf", color: "#414547", fontWeight: 500 }}>
              Undo pick
            </button>
          </Form>
        ) : (
          <Form method="post" style={{ display: "flex" }}>
            <input type="hidden" name="_action" value="keep" />
            <input type="hidden" name="matchId" value={m.id} />
            <button type="submit" style={{ ...tileButton, background: "#008060", border: "none", color: "#fff" }}>
              Keep to show
            </button>
          </Form>
        )}
        <Form method="post" style={{ display: "flex" }}>
          <input type="hidden" name="_action" value="decline" />
          <input type="hidden" name="matchId" value={m.id} />
          <button
            type="submit"
            style={{ ...tileButton, background: "#fff", border: "1px solid #c9cccf", color: "#414547" }}
            onClick={(e) => {
              // The last match is the one that hands the request on — say so
              // before it happens, the same warning the iPad gives.
              if (
                isLast &&
                !confirm(
                  nonDesigner
                    ? "This is the last match. Saying no sends this request to the appraiser to look through estate stock. Continue?"
                    : "This is the last match. Saying no leaves this request waiting for new stock. Continue?",
                )
              ) {
                e.preventDefault();
              }
            }}
          >
            Not a fit
          </button>
        </Form>
      </div>
    </div>
  );
}

/**
 * Shown after "Not a fit": Undo, because a mis-click must never be permanent,
 * and an optional one-click "why" so the office can see why pieces get
 * turned down.
 */
function DeclinedBanner({ declined }) {
  const [hidden, setHidden] = useState(false);
  const reasonFetcher = useFetcher();
  useEffect(() => setHidden(false), [declined?.id]);
  if (!declined || hidden) return null;
  const reasonSaved = reasonFetcher.data?.reasonSaved;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        flexWrap: "wrap",
        background: "#f6f6f7",
        border: "1px solid #c9cccf",
        borderRadius: 8,
        padding: "10px 14px",
        marginBottom: 16,
        fontSize: 14,
      }}
    >
      <span>
        Removed <strong>{declined.title}</strong>.
      </span>
      <Form method="post" style={{ display: "inline" }}>
        <input type="hidden" name="_action" value="undo-decline" />
        <input type="hidden" name="matchId" value={declined.id} />
        <button
          type="submit"
          onClick={() => setHidden(true)}
          style={{ background: "#fff", border: "1px solid #005bd3", color: "#005bd3", borderRadius: 6, padding: "4px 12px", fontSize: 13, fontWeight: 600, cursor: "pointer" }}
        >
          Undo
        </button>
      </Form>
      {reasonSaved ? (
        <span style={{ color: "#1a7a4a", fontSize: 13 }}>Thanks — noted.</span>
      ) : (
        <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          <span style={{ color: "#6d7175", fontSize: 13 }}>Why? (optional)</span>
          {Object.entries(DECLINE_REASONS).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() =>
                reasonFetcher.submit({ _action: "reason", matchId: declined.id, reason: key }, { method: "post" })
              }
              style={{ background: "#fff", border: "1px solid #c9cccf", borderRadius: 14, padding: "3px 10px", fontSize: 12, cursor: "pointer", color: "#414547" }}
            >
              {label}
            </button>
          ))}
        </span>
      )}
      <button
        type="button"
        onClick={() => setHidden(true)}
        aria-label="Dismiss"
        style={{ marginLeft: "auto", background: "none", border: "none", cursor: "pointer", color: "#6d7175", fontSize: 16 }}
      >
        ×
      </button>
    </div>
  );
}

const inputStyle = {
  width: "100%",
  padding: "8px 12px",
  border: "1px solid #c9cccf",
  borderRadius: 6,
  fontSize: 14,
  boxSizing: "border-box",
};

const labelStyle = { fontSize: 12, fontWeight: 600, marginBottom: 4, display: "block" };

function NotesSection({ notes, salespersonName }) {
  const fetcher = useFetcher();
  const [body, setBody] = useState("");
  const [author, setAuthor] = useState("");
  const submitting = fetcher.state !== "idle";

  // Clear body after successful note submission
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data !== undefined) {
      setBody("");
    }
  }, [fetcher.state, fetcher.data]);

  return (
    <div>
      {notes.length === 0 ? (
        <p style={{ color: "#6d7175", margin: "0 0 24px", textAlign: "center", padding: "20px 0" }}>
          No notes yet. Add one below.
        </p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 24 }}>
          {notes.map((n) => (
            <div
              key={n.id}
              style={{
                background: "#f6f6f7",
                borderRadius: 8,
                padding: "12px 16px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "baseline",
                  marginBottom: 6,
                  gap: 8,
                }}
              >
                <span style={{ fontWeight: 600, fontSize: 13 }}>{n.authorName}</span>
                <span style={{ fontSize: 11, color: "#6d7175", flexShrink: 0 }}>
                  {new Date(n.createdAt).toLocaleString(undefined, {
                    month: "short",
                    day: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </span>
              </div>
              <div style={{ fontSize: 14, color: "#212326", whiteSpace: "pre-wrap", lineHeight: 1.5 }}>
                {n.body}
              </div>
            </div>
          ))}
        </div>
      )}

      <fetcher.Form method="post">
        <input type="hidden" name="_action" value="add-note" />
        <div style={{ marginBottom: 10 }}>
          <label style={labelStyle}>Your name</label>
          <input
            name="authorName"
            required
            value={author}
            onChange={(e) => setAuthor(e.target.value)}
            style={inputStyle}
            placeholder="Jane Doe"
          />
        </div>
        <div style={{ marginBottom: 10 }}>
          <label style={labelStyle}>Note</label>
          <textarea
            name="body"
            required
            rows={3}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            style={{ ...inputStyle, resize: "vertical" }}
            placeholder="Add a note or update about this request…"
          />
        </div>
        <div
          style={{
            marginBottom: 14,
            display: "flex",
            alignItems: "center",
            gap: 8,
          }}
        >
          <input type="checkbox" name="notifyStaff" id="notify-check" />
          <label htmlFor="notify-check" style={{ fontSize: 13, cursor: "pointer", color: "#414547" }}>
            Email <strong>{salespersonName}</strong> about this note
          </label>
        </div>
        <button
          type="submit"
          disabled={submitting}
          style={{
            background: "#008060",
            color: "#fff",
            border: "none",
            borderRadius: 6,
            padding: "8px 20px",
            fontSize: 13,
            fontWeight: 600,
            cursor: submitting ? "not-allowed" : "pointer",
            opacity: submitting ? 0.7 : 1,
          }}
        >
          {submitting ? "Saving…" : "Add Note"}
        </button>
      </fetcher.Form>
    </div>
  );
}

/**
 * Refinement notes that live-refine matching. Saving re-runs matching over the
 * combined description + notes; the loader revalidates so the matched-products
 * list below refreshes automatically. Shows an "updating…" state while it runs.
 */
function RefineMatching({ req }) {
  const fetcher = useFetcher();
  const [notes, setNotes] = useState(req.matchNotes || "");
  const busy = fetcher.state !== "idle";
  // Keep the field in sync if the server-updated notes differ (e.g. after save).
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.notesSaved) {
      // no-op: local text already reflects what was typed
    }
  }, [fetcher.state, fetcher.data]);

  return (
    <s-section heading="Refine matching">
      <p style={{ fontSize: 13, color: "#6d7175", margin: "0 0 12px" }}>
        Add details to narrow, broaden, or nudge matches — no new request needed.
        Saving re-runs matching over the description <strong>plus</strong> these notes.
        Examples: &ldquo;must be pear-shaped&rdquo;, &ldquo;any yellow tone is fine&rdquo;,
        &ldquo;budget up to $8,000&rdquo;, &ldquo;prefers vintage&rdquo;.
      </p>
      <fetcher.Form method="post">
        <input type="hidden" name="_action" value="save-match-notes" />
        <textarea
          name="matchNotes"
          rows={3}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          disabled={busy}
          style={{ ...inputStyle, resize: "vertical", opacity: busy ? 0.7 : 1 }}
          placeholder="e.g. must be pear-shaped; any yellow tone is fine; budget up to $8,000; prefers vintage"
        />
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 10 }}>
          <button
            type="submit"
            disabled={busy}
            style={{
              background: "#008060",
              color: "#fff",
              border: "none",
              borderRadius: 6,
              padding: "8px 20px",
              fontSize: 13,
              fontWeight: 600,
              cursor: busy ? "not-allowed" : "pointer",
              opacity: busy ? 0.7 : 1,
            }}
          >
            {busy ? "Updating matches…" : "Save & re-match"}
          </button>
          {busy && (
            <span style={{ fontSize: 13, color: "#005bd3" }}>
              ⏳ Re-evaluating inventory against the refined request…
            </span>
          )}
        </div>
      </fetcher.Form>
    </s-section>
  );
}

export default function RequestDetailPage() {
  const { req, nextLabel, nextIsTodo, nonDesigner, photoUrl } = useLoaderData();
  const actionData = useActionData();
  const unreadCount = req.matches.filter((m) => !m.read).length;
  const totalBudget = req.budget;

  return (
    <s-page heading={req.customerName} backAction={{ content: "Requests", url: "/app" }}>
      <s-section heading="Request details">
        {/* The one next step — the same words the iPad and the Requests list
            use, from the same rules (nextAction.js). */}
        <div
          style={{
            background: nextIsTodo ? "#fff8e6" : "#f6f6f7",
            border: `1px solid ${nextIsTodo ? "#f1c96b" : "#e1e3e5"}`,
            borderRadius: 8,
            padding: "12px 16px",
            marginBottom: 16,
            fontSize: 15,
          }}
        >
          <span style={{ color: "#6d7175", marginRight: 8 }}>{nextIsTodo ? "Next step:" : "Status:"}</span>
          <strong style={{ color: "#212326" }}>{nextLabel}</strong>
        </div>
        {/* Customer-submitted requests were round-robin assigned; the assigned
            salesperson is expected to phone the customer, who has been told only
            that someone will be in touch. They have NOT seen any matches. */}
        {req.source === "customer" && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              flexWrap: "wrap",
              background: "#fff5ea",
              border: "1px solid #ffd79d",
              borderRadius: 8,
              padding: "12px 16px",
              marginBottom: 20,
              fontSize: 14,
            }}
          >
            <strong style={{ color: "#a85100" }}>Submitted online</strong>
            <span style={{ color: "#4a4a4a" }}>
              Assigned to {req.salespersonName} by rotation — call the customer
              {req.customerPhone ? " on " : "."}
              {req.customerPhone && (
                <a href={`tel:${req.customerPhone.replace(/[^\d+]/g, "")}`} style={{ fontWeight: 600 }}>
                  {req.customerPhone}
                </a>
              )}
            </span>
          </div>
        )}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
            gap: 20,
            marginBottom: req.description ? 20 : 0,
          }}
        >
          <DetailField label="Customer" value={req.customerName} />
          <DetailField label="Customer Email" value={req.customerEmail || "—"} />
          <DetailField label="Customer Phone" value={req.customerPhone || "—"} />
          <DetailField label="Source" value={req.source === "customer" ? "Customer (storefront)" : "Staff"} />
          <DetailField label="Salesperson" value={req.salespersonName} />
          <DetailField label="Salesperson Email" value={req.salespersonEmail} />
          <DetailField
            label="Budget"
            value={totalBudget != null ? `$${totalBudget.toLocaleString()}` : "—"}
          />
          <DetailField
            label="Status"
            value={req.status === "fulfilled" ? "Sold" : req.status === "archived" ? "Closed" : "Open"}
          />
          <DetailField
            label="Created"
            value={new Date(req.createdAt).toLocaleDateString()}
          />
        </div>

        {req.description && (
          <div style={{ marginBottom: 16 }}>
            <div
              style={{
                fontSize: 11,
                fontWeight: 600,
                textTransform: "uppercase",
                letterSpacing: "0.5px",
                color: "#6d7175",
                marginBottom: 6,
              }}
            >
              Description
            </div>
            <div style={{ fontSize: 14, color: "#212326" }}>{req.description}</div>
          </div>
        )}

        {photoUrl && (
          <div style={{ marginBottom: 16 }}>
            <div
              style={{
                fontSize: 11,
                fontWeight: 600,
                textTransform: "uppercase",
                letterSpacing: "0.5px",
                color: "#6d7175",
                marginBottom: 6,
              }}
            >
              {req.source === "customer" ? "Their photo" : "Photo"}
            </div>
            <a href={photoUrl} target="_blank" rel="noreferrer" title="Open full size">
              <img
                src={photoUrl}
                alt="What the customer is looking for"
                style={{ maxWidth: 320, maxHeight: 320, borderRadius: 8, border: "1px solid #e1e3e5", display: "block" }}
              />
            </a>
          </div>
        )}


        <div style={{ marginTop: 20, display: "flex", gap: 8, flexWrap: "wrap" }}>
          {req.status !== "fulfilled" && (
            <Form method="post">
              <input type="hidden" name="_action" value="status" />
              <input type="hidden" name="status" value="fulfilled" />
              <button
                type="submit"
                style={{
                  background: "#008060",
                  color: "#fff",
                  border: "none",
                  borderRadius: 6,
                  padding: "8px 16px",
                  fontSize: 13,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Mark sold
              </button>
            </Form>
          )}
          {req.status !== "archived" && (
            <Form method="post">
              <input type="hidden" name="_action" value="status" />
              <input type="hidden" name="status" value="archived" />
              <button
                type="submit"
                style={{
                  background: "#fff",
                  border: "1px solid #c9cccf",
                  borderRadius: 6,
                  padding: "8px 16px",
                  fontSize: 13,
                  cursor: "pointer",
                  color: "#414547",
                }}
              >
                Archive
              </button>
            </Form>
          )}
          {req.status !== "active" && (
            <Form method="post">
              <input type="hidden" name="_action" value="status" />
              <input type="hidden" name="status" value="active" />
              <button
                type="submit"
                style={{
                  background: "#fff",
                  border: "1px solid #c9cccf",
                  borderRadius: 6,
                  padding: "8px 16px",
                  fontSize: 13,
                  cursor: "pointer",
                  color: "#005bd3",
                }}
              >
                Reopen
              </button>
            </Form>
          )}
        </div>
      </s-section>

      {(req.estateSuggestions || []).length > 0 && (
        <s-section heading="Estate pieces from the appraiser">
          <p style={{ color: "#6d7175", marginTop: 0, fontSize: 13 }}>
            The appraiser found these in the estate backlog. Each piece&apos;s
            location and appraisal status are shown below.
          </p>
          <div style={{ display: "grid", gap: 10 }}>
            {req.estateSuggestions.map((e) => (
              <div
                key={e.id}
                style={{
                  display: "flex",
                  gap: 12,
                  alignItems: "center",
                  flexWrap: "wrap",
                  border: "1px solid #e1e3e5",
                  borderRadius: 8,
                  padding: 12,
                  background: e.status === "approved" ? "#f3faf5" : "#fff",
                }}
              >
                <div style={{ flex: 1, minWidth: 240 }}>
                  <div style={{ fontWeight: 600 }}>{e.location}</div>
                  {e.note && <div style={{ fontSize: 13, color: "#6d7175" }}>{e.note}</div>}
                </div>
                {e.status === "approved" || e.status === "appraised" ? (
                  <span style={{ fontSize: 13, color: "#1a7a4a", fontWeight: 600 }}>
                    {e.status === "appraised" ? "Appraised — ready to show" : "Approved — being appraised"}
                  </span>
                ) : (
                  <Form method="post" style={{ display: "flex", gap: 8 }}>
                    <input type="hidden" name="_action" value="estate-decide" />
                    <input type="hidden" name="suggestionId" value={e.id} />
                    <button
                      type="submit"
                      name="decision"
                      value="approved"
                      style={{
                        background: "#008060",
                        color: "#fff",
                        border: "none",
                        borderRadius: 6,
                        padding: "8px 16px",
                        fontSize: 13,
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Yes, please appraise
                    </button>
                    <button
                      type="submit"
                      name="decision"
                      value="declined"
                      style={{
                        background: "#fff",
                        border: "1px solid #c9cccf",
                        borderRadius: 6,
                        padding: "8px 16px",
                        fontSize: 13,
                        cursor: "pointer",
                        color: "#414547",
                      }}
                    >
                      Not a fit
                    </button>
                  </Form>
                )}
              </div>
            ))}
          </div>
        </s-section>
      )}

      <RefineMatching req={req} />

      <s-section
        heading={`Pieces that may suit (${req.matches.length}${
          unreadCount > 0 ? `, ${unreadCount} new` : ""
        })`}
      >
        <DeclinedBanner declined={actionData?.declined} />

        {req.matches.length === 0 ? (
          req.matchState === "error" ? (
            /* Matching failed (transient AI/service error) — offer a retry so a
               genuine result isn't mistaken for "nothing in stock". */
            <div style={{ textAlign: "center", padding: "40px 20px", margin: 0 }}>
              <div style={{ fontSize: 28, marginBottom: 8 }}>⚠️</div>
              <p style={{ color: "#b12b18", fontWeight: 600, margin: "0 0 4px" }}>
                Couldn&apos;t finish finding matches
              </p>
              <p style={{ color: "#6d7175", margin: "0 0 16px", fontSize: 13 }}>
                A temporary error interrupted matching for this request — this is
                <strong> not</strong> a &quot;nothing in stock&quot; result. Retry to run it again.
              </p>
              <Form method="post" style={{ display: "inline-block" }}>
                <input type="hidden" name="_action" value="rematch" />
                <button
                  type="submit"
                  style={{
                    background: "#008060",
                    color: "#fff",
                    border: "none",
                    borderRadius: 6,
                    padding: "8px 20px",
                    fontSize: 13,
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Retry matching
                </button>
              </Form>
            </div>
          ) : req.matchState === "pending" ? (
            /* Background match still running (POS create returns instantly). */
            <div style={{ textAlign: "center", padding: "40px 20px", margin: 0 }}>
              <div style={{ fontSize: 28, marginBottom: 8 }}>⏳</div>
              <p style={{ color: "#202223", fontWeight: 600, margin: "0 0 4px" }}>
                Finding matches…
              </p>
              <p style={{ color: "#6d7175", margin: "0 0 16px", fontSize: 13 }}>
                Matching is running in the background. Refresh in a few seconds — or
                run it now.
              </p>
              <Form method="post" style={{ display: "inline-block" }}>
                <input type="hidden" name="_action" value="rematch" />
                <button
                  type="submit"
                  style={{
                    background: "#fff",
                    border: "1px solid #c9cccf",
                    borderRadius: 6,
                    padding: "8px 20px",
                    fontSize: 13,
                    cursor: "pointer",
                    color: "#414547",
                  }}
                >
                  Run now
                </button>
              </Form>
            </div>
          ) : (
            <div style={{ textAlign: "center", padding: "40px 20px", margin: 0 }}>
              <div style={{ fontSize: 28, marginBottom: 8 }}>👀</div>
              <p style={{ color: "#202223", fontWeight: 600, margin: "0 0 4px" }}>
                Not in stock yet — watching this request
              </p>
              <p style={{ color: "#6d7175", margin: "0 0 16px", fontSize: 13 }}>
                Nothing currently in inventory matches all of this request&apos;s
                requirements. This request stays active, and you&apos;ll be alerted
                automatically if matching inventory arrives.
              </p>
              <Form method="post" style={{ display: "inline-block" }}>
                <input type="hidden" name="_action" value="rematch" />
                <button
                  type="submit"
                  style={{
                    background: "#fff",
                    border: "1px solid #c9cccf",
                    borderRadius: 6,
                    padding: "6px 16px",
                    fontSize: 12,
                    cursor: "pointer",
                    color: "#616161",
                  }}
                >
                  Re-check inventory
                </button>
              </Form>
            </div>
          )
        ) : (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))",
              gap: 16,
            }}
          >
            {req.matches.map((m) => (
              <MatchTile
                key={m.id}
                m={m}
                budget={req.budget}
                isLast={req.matches.length === 1}
                nonDesigner={nonDesigner}
              />
            ))}
          </div>
        )}

        {/* Kept away from everyday buttons and worded as the decision it is.
            Only offered when there is more than one piece to turn down. */}
        {req.matches.length > 1 && (
          <Form method="post" style={{ marginTop: 20, textAlign: "right" }}>
            <input type="hidden" name="_action" value="decline-all" />
            <button
              type="submit"
              style={{
                background: "none",
                border: "none",
                padding: 0,
                fontSize: 13,
                cursor: "pointer",
                color: "#b12b18",
                textDecoration: "underline",
              }}
              onClick={(e) => {
                const msg = nonDesigner
                  ? `Turn down all ${req.matches.length} pieces? This request then goes to the appraiser to look through estate stock. These pieces won't be suggested for it again.`
                  : `Turn down all ${req.matches.length} pieces? These pieces won't be suggested for this request again.`;
                if (!confirm(msg)) e.preventDefault();
              }}
            >
              None of these fit
            </button>
          </Form>
        )}
      </s-section>

      <s-section heading={`Notes (${req.notes.length})`}>
        <NotesSection notes={req.notes} salespersonName={req.salespersonName} />
      </s-section>
    </s-page>
  );
}

export function ErrorBoundary() {
  return (
    <s-page heading="Request not found">
      <s-section>
        <p style={{ margin: 0 }}>
          That request doesn&apos;t exist or doesn&apos;t belong to your shop.{" "}
          <Link to="/app" style={{ color: "#005bd3" }}>
            Back to Requests
          </Link>
        </p>
      </s-section>
    </s-page>
  );
}

export const headers = (h) => boundary.headers(h);
