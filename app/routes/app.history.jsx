import { useState } from "react";
import { useLoaderData, Form, Link } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { matchesSearch } from "../lib/nextAction.js";
import { KIND_LABEL } from "../lib/requestKind.js";

// Requests for a piece of jewellery — what History is for. Everything else
// that came in through the form (repairs, "do you buy gold?", sales pitches,
// job applications) is kept, but under its own tab so it does not bury the
// record of what customers wanted and bought.
const isItemRequest = (r) => !r.requestKind || r.requestKind === "item" || r.requestKind === "vague";

// Requests older than this drop out of the default History view. HIDDEN, never
// deleted: this is the record of what a customer asked for and what was sold
// to them, and a jeweller may need it years later. "Show older" brings it
// back, and nothing is ever removed from the database by age.
const RECENT_MONTHS = 3;

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const showAll = url.searchParams.get("all") === "1";

  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - RECENT_MONTHS);

  const where = { shop: session.shop, status: { in: ["fulfilled", "archived"] } };
  const requests = await prisma.request.findMany({
    where: showAll ? where : { ...where, updatedAt: { gte: cutoff } },
    include: { _count: { select: { matches: true } } },
    orderBy: { updatedAt: "desc" },
  });

  // Counted separately so the "Show older" control can state how many are
  // hidden — an unlabelled toggle gives no reason to press it.
  const olderCount = showAll
    ? 0
    : await prisma.request.count({ where: { ...where, updatedAt: { lt: cutoff } } });

  return { requests, showAll, olderCount, months: RECENT_MONTHS };
};

export const action = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const data = await request.formData();

  // Scoped to this shop: an id alone must never reach another store's row.
  const where = { id: String(data.get("id") || ""), shop: session.shop };

  if (data.get("_action") === "reopen") {
    await prisma.request.updateMany({ where, data: { status: "active" } });
  }

  if (data.get("_action") === "delete") {
    await prisma.request.deleteMany({ where });
  }

  return null;
};

const STATUS_STYLE = {
  fulfilled: { bg: "#e3f1df", color: "#1a7a4a", label: "Sold" },
  archived: { bg: "#f6f6f7", color: "#616161", label: "Closed" },
};

const clip = (text, n) => {
  const t = String(text || "").trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}\u2026` : t;
};

export default function HistoryPage() {
  const { requests: allRequests, showAll, olderCount, months } = useLoaderData();
  // "What did she buy last time?" — find a closed request by customer or item.
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState("items");
  const searching = search.trim().length > 0;
  const found = searching ? allRequests.filter((r) => matchesSearch(r, search)) : allRequests;
  const itemRows = found.filter(isItemRequest);
  const otherRows = found.filter((r) => !isItemRequest(r));
  const requests = tab === "items" ? itemRows : otherRows;

  return (
    <s-page heading="History">
      <s-section
        heading={
          showAll
            ? `${found.length} closed (all time)`
            : `${found.length} closed in the last ${months} months`
        }
      >
        <div style={{ marginBottom: 12 }}>
          <label htmlFor="history-search" style={{ position: "absolute", left: -9999 }}>
            Find a closed request
          </label>
          <input
            id="history-search"
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Find a closed request — customer name, phone, email, or the item"
            style={{
              width: "100%",
              padding: "8px 12px",
              border: "1px solid #c9cccf",
              borderRadius: 6,
              fontSize: 14,
              boxSizing: "border-box",
            }}
          />
          {searching && !showAll && olderCount > 0 && (
            <div style={{ fontSize: 12, color: "#6d7175", marginTop: 6 }}>
              Searching the last {months} months.{" "}
              <a href="/app/history?all=1" style={{ color: "#005bd3" }}>
                Search everything
              </a>
            </div>
          )}
        </div>
        {/* Older requests are hidden, never deleted — this is the record of
            what a customer asked for and what was sold to them. */}
        {(olderCount > 0 || showAll) && (
          <p style={{ fontSize: 13, color: "#6d7175", marginTop: 0, marginBottom: 14 }}>
            {showAll ? (
              <>
                Showing everything.{" "}
                <a href="/app/history" style={{ color: "#005bd3" }}>
                  Show just the last {months} months
                </a>
              </>
            ) : (
              <>
                {olderCount} older request{olderCount === 1 ? " is" : "s are"} hidden to keep
                this list short. Nothing is ever deleted.{" "}
                <a href="/app/history?all=1" style={{ color: "#005bd3" }}>
                  Show older
                </a>
              </>
            )}
          </p>
        )}
        <div role="tablist" style={{ display: "flex", gap: 8, marginBottom: 14 }}>
          {[
            ["items", `Customer requests (${itemRows.length})`],
            ["other", `Other enquiries (${otherRows.length})`],
          ].map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
              style={{
                padding: "6px 14px",
                borderRadius: 16,
                fontSize: 13,
                fontWeight: 600,
                cursor: "pointer",
                border: `1px solid ${tab === key ? "#212326" : "#c9cccf"}`,
                background: tab === key ? "#212326" : "#fff",
                color: tab === key ? "#fff" : "#414547",
              }}
            >
              {label}
            </button>
          ))}
        </div>
        {requests.length === 0 ? (
          <p style={{ color: "#6d7175", textAlign: "center", padding: "40px 0", margin: 0 }}>
            {searching
              ? "No closed request matches that. Try fewer words."
              : olderCount > 0
              ? `Nothing closed in the last ${months} months. ${olderCount} older request${olderCount === 1 ? "" : "s"} are hidden.`
              : tab === "other"
              ? "No other enquiries closed."
              : "No sold or closed requests yet."}
          </p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}>
              <thead>
                <tr style={{ background: "#f6f6f7", textAlign: "left" }}>
                  {["What they wanted", "Customer", "Salesperson", "Outcome", "Closed", ""].map(
                    (h) => (
                      <th
                        key={h}
                        style={{
                          padding: "10px 16px",
                          fontSize: 11,
                          fontWeight: 600,
                          textTransform: "uppercase",
                          letterSpacing: "0.5px",
                          color: "#6d7175",
                        }}
                      >
                        {h}
                      </th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {requests.map((r) => {
                  const { bg, color, label } = STATUS_STYLE[r.status] || STATUS_STYLE.archived;
                  return (
                    <tr key={r.id} style={{ borderBottom: "1px solid #e1e3e5", opacity: 0.85 }}>
                      <td style={{ padding: "12px 16px", maxWidth: 420 }}>
                        <Link
                          to={`/app/requests/${r.id}`}
                          style={{ color: "#212326", fontWeight: 600, textDecoration: "none" }}
                        >
                          {clip(r.description, 140) || "(no description)"}
                        </Link>
                        {!isItemRequest(r) && (
                          <div style={{ fontSize: 12, color: "#6d7175", marginTop: 2 }}>
                            {KIND_LABEL[r.requestKind] || r.requestKind}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "12px 16px", fontSize: 13 }}>
                        {r.customerName}
                        {(r.customerPhone || r.customerEmail) && (
                          <div style={{ fontSize: 12, color: "#6d7175", whiteSpace: "nowrap" }}>
                            {r.customerPhone || r.customerEmail}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "12px 16px", color: "#6d7175", fontSize: 13 }}>
                        {r.salespersonName}
                      </td>
                      <td style={{ padding: "12px 16px" }}>
                        <span
                          style={{
                            fontSize: 12,
                            fontWeight: 600,
                            padding: "2px 10px",
                            borderRadius: 12,
                            background: bg,
                            color,
                          }}
                        >
                          {label}
                        </span>
                      </td>
                      <td style={{ padding: "12px 16px", fontSize: 12, color: "#8c9196" }}>
                        {new Date(r.updatedAt).toLocaleDateString()}
                      </td>
                      <td style={{ padding: "12px 16px" }}>
                        <div style={{ display: "flex", gap: 8 }}>
                          <Form method="post">
                            <input type="hidden" name="_action" value="reopen" />
                            <input type="hidden" name="id" value={r.id} />
                            <button
                              type="submit"
                              style={{
                                background: "none",
                                border: "none",
                                cursor: "pointer",
                                fontSize: 12,
                                color: "#005bd3",
                              }}
                            >
                              Reopen
                            </button>
                          </Form>
                          <Form method="post">
                            <input type="hidden" name="_action" value="delete" />
                            <input type="hidden" name="id" value={r.id} />
                            <button
                              type="submit"
                              style={{
                                background: "none",
                                border: "none",
                                cursor: "pointer",
                                fontSize: 12,
                                color: "#d72c0d",
                              }}
                              onClick={(e) => {
                                if (!confirm("Permanently delete this request?")) e.preventDefault();
                              }}
                            >
                              Delete
                            </button>
                          </Form>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </s-section>
    </s-page>
  );
}

export const headers = (h) => boundary.headers(h);
