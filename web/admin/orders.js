import { PARCEL, STATUS, askReason, badge, orderBody } from "../account.js";
import { newId } from "../checkout.js";
import { api, attempt, checkbox, date, el, may, moment, money, notice, reload, select, field } from "../ui.js";
import { amount, editor, finder, line, lines, more, paise, set, table } from "./parts.js";

/** @param {URLSearchParams} query */
export async function orders(query) {
  const list = await api("GET", `/admin/orders?${query}`);
  return [el("h1", {}, "Orders"), el("div", { className: "tools" }, finder(query, "/admin/orders", "Order number or customer"), select("status", [["", "All orders"], ...Object.entries(STATUS), ["returns", "With an open return"]], query.get("status"), { "aria-label": "Show", onchange: (/** @type {any} */ e) => set(query, "/admin/orders", "status", e.target.value) })),
    table("Orders", list.items, [["Order", (o) => el("a", { href: `/admin/orders/${o.id}` }, o.number)], ["Placed", (o) => date(o.placed_at)], ["Customer", (o) => `${o.customer}, ${o.city}`], ["Pieces", (o) => o.pieces, "number"], ["Total", (o) => money(o.total), "number"], ["Status", (o) => [badge(o.status), ["requested", "approved"].includes(o.return_status) ? el("span", { className: "status warn" }, "Return") : ""]]]), more(query, "/admin/orders", list)];
}

/** @param {number} id */
export async function orderPage(id) {
  const o = await api("GET", `/admin/orders/${id}`);
  const parcel = () => [el("p", { className: "muted" }, "Leave both empty to book the connected courier."), line("Courier", "provider", "", { required: false }), line("Tracking number", "tracking_id", "", { required: false })];
  const given = (/** @type {any} */ d) => (d.provider && d.tracking_id ? { provider: d.provider, tracking_id: d.tracking_id } : {});
  const out = o.shipments.find((/** @type {any} */ s) => s.direction === "out");
  const captured = o.payments.filter((/** @type {any} */ p) => p.status === "captured");
  const refunded = o.refunds.filter((/** @type {any} */ r) => r.status !== "failed").reduce((/** @type {number} */ sum, /** @type {any} */ r) => sum + r.amount, 0);
  const left = captured.reduce((/** @type {number} */ sum, /** @type {any} */ p) => sum + p.amount, 0) - refunded;
  const refund = () => {
    const key = newId();
    editor(`Refund order ${o.number}`, [captured.length > 1 ? field("Payment", select("payment", captured.map((/** @type {any} */ p) => [p.id, `${p.gateway_payment_id}, ${money(p.amount)}`]))) : null, amount("Amount", "amount", left), lines("Why?", "reason", "", { maxLength: 300 })],
      (d) => api("POST", `/payments/${d.payment ?? captured[0].id}/refund`, { amount: paise(d.amount), reason: d.reason, idempotency_key: key }), "Refund");
  };
  const r = o.return;
  const names = new Map(o.items.map((/** @type {any} */ i) => [i.id, i.name]));
  return [el("div", { className: "title" }, el("h1", {}, o.number), badge(o.status)), el("p", {}, o.customer, ", ", el("span", { className: "muted" }, [o.email, o.phone].filter(Boolean).join(", "), `, placed ${moment(o.placed_at)}`)),
    r ? el("div", { className: "note" }, el("p", {}, el("b", {}, `Return ${{ requested: "requested", approved: "on its way back", rejected: "refused", received: "received" }[/** @type {"requested"} */ (r.status)]}: `), r.items.map((/** @type {any} */ i) => `${i.quantity} × ${names.get(i.item)}`).join(", "), ". ", r.reason),
      el("p", { className: "actions" }, r.status === "requested" ? [el("button", { onclick: () => editor("Accept the return", parcel(), (d) => api("POST", `/admin/returns/${r.id}/approve`, given(d)), "Accept") }, "Accept"), el("button", { className: "quiet", onclick: () => askReason("Refuse the return", "Refuse", "What should the customer know?", (note) => api("POST", `/admin/returns/${r.id}/reject`, { note })) }, "Refuse")] : null,
        r.status === "approved" && may("refunds") ? el("button", { onclick: () => editor("The products came back", [el("p", {}, "The customer gets back what they paid for these products."), checkbox("restock", "They can be sold again", true), lines("Note", "note", "", { required: false, maxLength: 300 })], (d) => api("POST", `/admin/returns/${r.id}/receive`, { restock: "restock" in d, note: d.note }), "Refund") }, "Received") : null)) : null,
    el("p", { className: "actions" },
      o.status === "confirmed" ? el("button", { onclick: attempt(async () => { await api("POST", `/admin/orders/${id}/pack`); reload(); }) }, "Mark as packed") : null,
      ["confirmed", "packed"].includes(o.status) ? el("button", { className: o.status === "packed" ? "" : "quiet", onclick: () => editor(`Send order ${o.number}`, parcel(), async (d) => { await api("POST", `/admin/orders/${id}/ship`, given(d)); notice("The parcel is booked."); }, "Send") }, "Send") : null,
      out && out.status !== "delivered" ? el("button", { onclick: () => editor("Where is the parcel?", [field("It is", select("status", Object.entries(PARCEL).filter(([k]) => k !== "booked" && k !== out.status))), line("Note for the customer", "note", "", { required: false })], (d) => api("PUT", `/admin/shipments/${out.id}`, d)) }, "Update the parcel") : null,
      o.can_cancel ? el("button", { className: "quiet", onclick: () => askReason(`Cancel order ${o.number}?`, "Cancel the order", "Why?", (reason) => api("POST", `/admin/orders/${id}/cancel`, { reason })) }, "Cancel") : null,
      left > 0 && may("refunds") && o.status !== "cancelled" ? el("button", { className: "quiet", onclick: refund }, "Refund") : null),
    el("div", { className: "panels" }, orderBody(o))];
}

/** @param {URLSearchParams} query */
export async function refunds(query) {
  const [list, check] = await Promise.all([api("GET", `/admin/refunds?${query}`), api("GET", "/admin/reconciliation")]);
  const problems = [...check.paid_without_order.map((/** @type {any} */ p) => ({ ...p, text: `${money(p.amount)} was paid, but the order is ${STATUS[p.status]?.toLowerCase()}` })), ...check.order_without_payment.map((/** @type {any} */ p) => ({ ...p, text: `Marked as paid, but there is no payment of ${money(p.total)}` }))];
  /** @type {Record<string, string>} */
  const STATE = { pending: "On its way", processed: "Done", failed: "Failed" };
  return [el("h1", {}, "Refunds"), el("section", { className: "card-box" }, el("h2", {}, "Do payments and orders match?"), problems.length || check.waiting_notifications ? el("ul", {}, problems.map((p) => el("li", {}, el("a", { href: `/admin/orders/${p.order_id}` }, p.number), `: ${p.text}`)), check.waiting_notifications ? el("li", {}, `${check.waiting_notifications} notifications from the gateway are still waiting`) : null) : el("p", { className: "good" }, "Yes, every payment belongs to an order or was refunded.")),
    el("div", { className: "tools" }, select("status", [["", "All refunds"], ...Object.entries(STATE)], query.get("status"), { "aria-label": "Show", onchange: (/** @type {any} */ e) => set(query, "/admin/refunds", "status", e.target.value) })),
    table("Refunds", list.items, [["Requested", (r) => moment(r.created_at)], ["Order", (r) => el("a", { href: `/admin/orders/${r.order_id}` }, r.order_number)], ["Amount", (r) => money(r.amount), "number"], ["Why", (r) => r.reason], ["By", (r) => r.requested_by ?? "System"], ["Status", (r) => [el("span", { className: `status ${r.status === "failed" ? "warn" : ""}` }, STATE[r.status]), r.error ? el("p", { className: "error" }, r.error) : "", r.status === "failed" ? el("button", { className: "plain", onclick: attempt(async () => { await api("POST", `/admin/refunds/${r.id}/retry`); notice("We are trying again."); reload(); }) }, "Try again") : ""]]]), more(query, "/admin/refunds", list)];
}
