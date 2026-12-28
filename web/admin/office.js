import { STATES, badge, conversation } from "../account.js";
import { api, attempt, capital, checkbox, date, el, field, form, go, may, me, moment, money, notice, plural, reload, select, stars } from "../ui.js";
import { amount, download, editor, finder, line, lines, more, paise, set, table, whole } from "./parts.js";

// ---- dashboard --------------------------------------------------------------------------------------
/** Sales of each day as columns. The same numbers are in the sales report. @param {{ day: string, sales: number, orders: number }[]} days */
function chart(days) {
  const NS = "http://www.w3.org/2000/svg";
  /** @param {string} tag @param {Record<string, any>} props @param {string} [text] */
  const s = (tag, props, text) => {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(props)) node.setAttribute(k, String(v));
    if (text) node.textContent = text;
    return node;
  };
  const [W, H, left, bottom] = [760, 220, 62, 26];
  const most = Math.max(...days.map((d) => d.sales), 1);
  const size = 10 ** Math.floor(Math.log10(most));
  const step = [0.25, 0.5, 1, 2.5].map((n) => n * size).find((n) => most / n <= 4) ?? size;
  const top = Math.ceil(most / step) * step;
  const y = (/** @type {number} */ v) => 8 + (H - bottom - 8) * (1 - v / top);
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `Sales in the last ${days.length} days, ${money(days.reduce((n, d) => n + d.sales, 0))} in total` });
  for (let v = 0; v <= top; v += step) svg.append(s("line", { x1: left, x2: W, y1: y(v), y2: y(v), class: "grid-line" }), s("text", { x: left - 8, y: y(v) + 4, "text-anchor": "end" }, v >= 1e7 ? `₹${(v / 1e7).toLocaleString("en-IN")} L` : money(v)));
  const tip = el("div", { className: "tip", hidden: true });
  const width = (W - left) / days.length;
  const label = (/** @type {string} */ day) => new Date(`${day}T00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  days.forEach((d, i) => {
    const x = left + i * width;
    const h = y(0) - y(d.sales);
    if (h > 0) {
      const [a, b, r] = [x + 3, x + width - 3, Math.min(4, h)];
      svg.append(s("path", { d: `M${a} ${y(0)}V${y(d.sales) + r}Q${a} ${y(d.sales)} ${a + r} ${y(d.sales)}H${b - r}Q${b} ${y(d.sales)} ${b} ${y(d.sales) + r}V${y(0)}Z`, class: "bar" }));
    }
    if (i % 7 === 1) svg.append(s("text", { x: x + width / 2, y: H - 6, "text-anchor": i > days.length - 3 ? "end" : "middle" }, label(d.day)));
    const hit = s("rect", { x, y: 0, width, height: H - bottom, fill: "transparent" });
    hit.addEventListener("pointerenter", () => {
      tip.hidden = false;
      tip.replaceChildren(el("b", {}, money(d.sales)), el("br"), `${label(d.day)}, ${d.orders} ${d.orders === 1 ? "order" : "orders"}`);
      tip.style.left = `${Math.min(82, Math.max(4, ((x + width / 2) / W) * 100 - 8))}%`;
    });
    hit.addEventListener("pointerleave", () => (tip.hidden = true));
    svg.append(hit);
  });
  return el("div", { className: "chart" }, svg, tip);
}

export async function dashboard() {
  const d = await api("GET", "/admin/dashboard");
  /** @param {string} label @param {any} value @param {string} [href] @param {string} [permission] */
  const figure = (label, value, href = "", permission = "") => el("div", {}, el("dt", {}, label), el("dd", {}, href && may(permission) ? el("a", { href }, value) : value));
  return [el("h1", {}, "Dashboard"), el("dl", { className: "figures" },
    d.sales === undefined ? null : [figure("Sales", money(d.sales)), figure("After refunds", money(d.sales - d.refunds))], figure("Paid orders", d.orders), figure("Customers", d.customers, "/admin/customers", "customers"),
    figure("To send", d.to_send, "/admin/orders?status=confirmed", "orders"), figure("On the way", d.on_the_way, "/admin/orders?status=shipped", "orders"), figure("Completed", d.completed, "/admin/orders?status=delivered", "orders"), figure("Waiting for payment", d.waiting_for_payment, "/admin/orders?status=pending_payment", "orders")),
  el("ul", { className: "todo" }, [[d.returns, ["open return", "open returns"], "/admin/orders?status=returns", "orders"], [d.tickets, ["unanswered question", "unanswered questions"], "/admin/support?open=1", "support"], [d.reviews, ["review to check", "reviews to check"], "/admin/reviews?status=waiting", "support"], [d.failed_refunds, ["failed refund", "failed refunds"], "/admin/refunds?status=failed", "refunds"]].filter(([n, , , p]) => n && may(p)).map(([n, text, href]) => el("li", {}, el("a", { href }, plural(n, text[0], text[1]))))),
  d.days.length ? el("section", { className: "card-box" }, el("h2", {}, "Sales in the last 30 days"), chart(d.days), el("a", { href: "/admin/reports/sales" }, "See the numbers")) : null,
  el("div", { className: "panels" }, el("section", { className: "card-box" }, el("h2", {}, "Low stock"), d.low_stock.length ? el("ul", { className: "plain-list" }, d.low_stock.map((/** @type {any} */ x) => el("li", {}, `${x.name} `, el("span", { className: "muted" }, x.sku), ": ", el("b", {}, x.available), " left"))) : el("p", {}, "Everything is in stock."), may("inventory") ? el("a", { href: "/admin/inventory?low=1" }, "Change stock") : null),
    d.recent_payments.length ? el("section", { className: "card-box" }, el("h2", {}, "Recent payments"), el("ul", { className: "plain-list" }, d.recent_payments.map((/** @type {any} */ p) => el("li", {}, el("a", { href: `/admin/orders/${p.order_id}` }, p.number), ` ${money(p.amount)} `, el("span", { className: "muted" }, `${p.status === "captured" ? "" : `${p.status}, `}${moment(p.created_at)}`))))) : null)];
}

// ---- reports ----------------------------------------------------------------------------------------
/** @param {URLSearchParams} query @param {string} id */
export async function report(query, id) {
  const [all, r] = await Promise.all([api("GET", "/admin/reports"), api("GET", `/admin/reports/${id}?${query}`)]);
  const asked = new URLSearchParams({ from: r.from, to: r.to });
  const shown = r.rows.slice(0, 500);
  /** @param {string} key */
  const total = (key) => r.rows.reduce((/** @type {number} */ n, /** @type {any} */ row) => n + (row[key] ?? 0), 0);
  const sums = r.columns.filter((/** @type {any} */ c) => c.money && c.key !== "value");
  return [el("h1", {}, r.title), el("div", { className: "tools" }, select("report", all.map((/** @type {any} */ x) => [x.id, x.title]), id, { "aria-label": "Report", onchange: (/** @type {any} */ e) => go(`/admin/reports/${e.target.value}?${asked}`) }),
    r.dated ? form("Show", async (d) => go(`/admin/reports/${id}?${new URLSearchParams({ from: d.from, to: d.to })}`), el("input", { type: "date", name: "from", value: r.from, "aria-label": "From", required: true }), el("input", { type: "date", name: "to", value: r.to, "aria-label": "To", required: true })) : null, download(`/admin/reports/${id}?${asked}&format=csv`, "Export")),
  sums.length && r.rows.length ? el("p", {}, sums.map((/** @type {any} */ c, /** @type {number} */ i) => [i ? ", " : "", `${c.label.replace(" ₹", "")} `, el("b", {}, money(total(c.key)))])) : null,
  table(r.title, shown, r.columns.map((/** @type {any} */ c) => [c.label.replace(" ₹", ""), (/** @type {any} */ row) => (c.money ? money(row[c.key]) : c.key === "day" ? date(row[c.key]) : row[c.key]), c.money || typeof shown[0]?.[c.key] === "number" ? "number" : ""])), r.rows.length > shown.length ? el("p", { className: "muted" }, `The first ${shown.length} of ${r.rows.length} lines. The export has all of them.`) : null];
}

// ---- people -----------------------------------------------------------------------------------------
/** @param {URLSearchParams} query */
export async function customers(query) {
  const [list, roles] = await Promise.all([api("GET", `/admin/customers?${query}`), api("GET", "/admin/roles").catch(() => [])]);
  const staff = query.get("staff") === "1";
  /** @param {any} u */
  const activity = async (u) => {
    const events = await api("GET", `/admin/customers/${u.id}/activity`);
    const { popup } = await import("../ui.js");
    popup(`Activity of ${u.name}`, () => el("ul", { className: "plain-list" }, events.length ? events.map((/** @type {any} */ e) => el("li", {}, `${capital(e.event)}, ${moment(e.at)}`, el("span", { className: "muted" }, e.ip ? ` from ${e.ip}` : ""))) : el("li", {}, "Nothing yet.")));
  };
  return [el("h1", {}, "Customers and staff"), el("div", { className: "tools" }, finder(query, "/admin/customers", "Name, email or number"), el("a", { className: "button quiet", href: staff ? "/admin/customers" : "/admin/customers?staff=1" }, staff ? "Show everyone" : "Only staff")),
    table("Customers", list.items, [["Name", (u) => [u.name, el("br"), el("span", { className: "muted" }, [u.email, u.phone].filter(Boolean).join(", "))]], ["Since", (u) => date(u.created_at)], ["Orders", (u) => u.orders, "number"], ["Spent", (u) => money(u.spent), "number"], ["Role", (u) => [u.role === "customer" ? "" : u.role_name, u.status === "active" ? "" : el("span", { className: "status warn" }, capital(u.status))]],
      ["", (u) => [el("button", { className: "plain", onclick: attempt(() => activity(u)) }, "Activity"), " ", may("staff") && u.id !== me.user?.id && u.status === "active" ? [el("button", { className: "plain", onclick: () => editor(`Role of ${u.name}`, [field("Role", select("role", roles.map((/** @type {any} */ r) => [r.id, r.name]), u.role)), el("p", { className: "muted" }, "They have to sign in again.")], (d) => api("PUT", `/admin/customers/${u.id}/role`, d)) }, "Role"), " "] : "",
        u.id === me.user?.id || u.status === "deleted" ? "" : el("button", { className: "plain", onclick: () => editor(u.status === "active" ? `Suspend ${u.name}?` : `Let ${u.name} back in?`, [lines("Why?", "reason", "", { maxLength: 300 })], (d) => api("PUT", `/admin/customers/${u.id}/status`, { status: u.status === "active" ? "suspended" : "active", reason: d.reason }), u.status === "active" ? "Suspend" : "Let back in") }, u.status === "active" ? "Suspend" : "Let back in")]]]), more(query, "/admin/customers", list)];
}
export async function roles() {
  const [list, permissions] = await Promise.all([api("GET", "/admin/roles"), api("GET", "/admin/permissions")]);
  return [el("h1", {}, "Roles"), el("p", {}, "Give someone a role on the ", el("a", { href: "/admin/customers" }, "customers page"), "."), el("div", { className: "panels" }, list.filter((/** @type {any} */ r) => r.staff).map((/** @type {any} */ r) => el("section", { className: "card-box" }, el("h2", {}, r.name), r.id === "super_administrator" ? el("p", {}, "May do everything.")
    : form("Save", async (d) => { await api("PUT", `/admin/roles/${r.id}`, { permissions: Object.keys(d) }); notice("Saved."); }, permissions.map((/** @type {any} */ p) => checkbox(p.id, p.description, r.permissions.includes(p.id)))))))];
}
/** @param {URLSearchParams} query */
export async function audit(query) {
  const list = await api("GET", `/admin/audit?${query}`);
  return [el("h1", {}, "Activity log"), el("p", { className: "muted" }, "Entries can't be changed or removed."), table("Activity log", list.items, [["When", (a) => moment(a.at)], ["Who", (a) => a.user_name ?? "System"], ["What", (a) => `${capital(a.action)}: ${a.entity} ${a.entity_id}`], ["Details", (a) => (Object.keys(a.details).length ? el("code", {}, JSON.stringify(a.details)) : "")]]), more(query, "/admin/audit", list)];
}

// ---- support ----------------------------------------------------------------------------------------
/** @param {URLSearchParams} query */
export async function tickets(query) {
  const list = await api("GET", `/admin/tickets?${query}`);
  return [el("h1", {}, "Questions"), table("Questions", list.items, [["Subject", (t) => el("a", { href: `/admin/support/${t.id}` }, t.subject)], ["From", (t) => t.name], ["Last change", (t) => moment(t.updated_at)], ["Status", (t) => badge(t.status)]]), more(query, "/admin/support", list)];
}
/** @param {number} id */
export async function ticket(id) {
  const t = await api("GET", `/admin/tickets/${id}`);
  return [el("h1", {}, t.subject), el("p", {}, `${t.name}, ${t.contact} `, badge(t.status), " ", t.order_id && may("orders") ? el("a", { href: `/admin/orders/${t.order_id}` }, "See the order") : null), conversation(t), form("Send the answer", async (d) => {
    await api("POST", `/admin/tickets/${id}/answer`, { text: d.text, close: "close" in d });
    notice("Your answer is on its way.");
    reload();
  }, lines("Answer", "text", "", { maxLength: 5000 }), checkbox("close", "This is done"))];
}
/** @param {URLSearchParams} query */
export async function reviews(query) {
  const list = await api("GET", `/admin/reviews?${query}`);
  /** @type {Record<string, string>} */
  const STATE = { waiting: "Waiting", published: "Published", hidden: "Hidden" };
  /** @param {any} r @param {string} status @param {string} label */
  const button = (r, status, label) => (r.status === status ? "" : el("button", { className: "plain", onclick: attempt(async () => { await api("PUT", `/admin/reviews/${r.id}`, { status }); reload(); }) }, label));
  return [el("h1", {}, "Reviews"), el("div", { className: "tools" }, select("status", [["", "All reviews"], ...Object.entries(STATE)], query.get("status"), { "aria-label": "Show", onchange: (/** @type {any} */ e) => set(query, "/admin/reviews", "status", e.target.value) })),
    table("Reviews", list.items, [["Product", (r) => el("a", { href: `/product/${r.product_id}` }, r.product)], ["Review", (r) => [stars(r.stars), el("br"), r.text]], ["By", (r) => `${r.name}, ${date(r.written_at)}`], ["Status", (r) => el("span", { className: `status ${r.status === "waiting" ? "warn" : ""}` }, STATE[r.status])], ["", (r) => [button(r, "published", "Publish"), " ", button(r, "hidden", "Hide")]]]), more(query, "/admin/reviews", list)];
}

// ---- pages and rules --------------------------------------------------------------------------------
/** @type {Record<string, string>} */
const KIND = { page: "Page", news: "News", faq: "Question and answer", announcement: "Announcement" };
export async function content() {
  const list = await api("GET", "/admin/content");
  /** @param {any} [c] */
  const edit = (c) => editor(c ? `Change “${c.title}”` : "Write something new", [field("Kind", select("kind", Object.entries(KIND), c?.kind ?? "news")), line("Title", "title", c?.title), line("Address", "slug", c?.slug, { maxLength: 60, pattern: "[a-z0-9\\-]+", placeholder: "new-watches" }),
    lines("Text", "body", c?.body, { required: false, className: "tall" }, "Leave a line empty between paragraphs. Start a line with ## for a heading, or - for a list."), whole("Position", "position", c?.position ?? 0), checkbox("published", "Show it on the site", c?.published ?? true)],
  async (d) => {
    await api(c ? "PUT" : "POST", `/admin/content${c ? `/${c.id}` : ""}`, { kind: d.kind, slug: d.slug, title: d.title, body: d.body, position: Number(d.position), published: "published" in d });
    dispatchEvent(new Event("company"));
  });
  return [el("div", { className: "title" }, el("h1", {}, "Pages, news and answers"), el("button", { onclick: () => edit() }, "Write something new")), table("Pages", list, [["Title", (c) => c.title], ["Kind", (c) => KIND[c.kind]], ["Changed", (c) => date(c.updated_at)], ["", (c) => (c.published ? "" : el("span", { className: "status" }, "Hidden"))], ["", (c) => el("button", { className: "plain", onclick: () => edit(c) }, "Change")]])];
}
export async function company() {
  const c = await api("GET", "/company");
  return [el("h1", {}, "Company details"), el("p", { className: "muted" }, "New invoices show these details. Invoices already made keep the old ones."), form("Save", async (d) => {
    await api("PUT", "/admin/company", d);
    notice("Saved.");
    dispatchEvent(new Event("company"));
  }, line("Name of the shop", "name", c.name), line("Legal name", "legal_name", c.legal_name), line("GSTIN", "gstin", c.gstin, { required: false, maxLength: 15 }), line("Address", "address", c.address, { maxLength: 300 }), field("State", select("state", STATES.map((s) => /** @type {[string, string]} */ ([s, s])), c.state)), line("Email", "email", c.email, { type: "email" }), line("Phone", "phone", c.phone, { maxLength: 30 }), line("Hours", "hours", c.hours, { required: false }), line("Grievance officer", "grievance_officer", c.grievance_officer, { required: false }), line("How to reach the grievance officer", "grievance_contact", c.grievance_contact, { required: false }), lines("About the company", "about", c.about, { className: "tall" }))];
}
export async function settings() {
  const r = await api("GET", "/admin/settings");
  return [el("h1", {}, "Rules"), form("Save", async (d) => {
    await api("PUT", "/admin/settings", {
      shipping_fee: paise(d.shipping_fee), free_shipping_from: paise(d.free_shipping_from), shipping_tax_percent: Number(d.shipping_tax_percent), reservation_minutes: Number(d.reservation_minutes), return_days: Number(d.return_days), max_discount_percent: Number(d.max_discount_percent),
      cancel_after_packing: "cancel_after_packing" in d, review_moderation: "review_moderation" in d, delivery_pins: d.delivery_pins.split(/[\s,]+/).filter(Boolean),
    });
    notice("Saved. The rules count from now on.");
  }, el("h2", {}, "Shipping"), el("div", { className: "row" }, amount("Shipping costs", "shipping_fee", r.shipping_fee), amount("Free from", "free_shipping_from", r.free_shipping_from), field("GST on shipping (%)", el("input", { type: "number", name: "shipping_tax_percent", min: 0, max: 100, step: "0.01", required: true, value: r.shipping_tax_percent }))),
  lines("PIN codes we deliver to", "delivery_pins", r.delivery_pins.join(", "), { required: false }, "Whole codes or their first digits, such as 56 or 682001. Empty means all of India."),
  el("h2", {}, "Orders"), el("div", { className: "row" }, whole("Minutes to pay", "reservation_minutes", r.reservation_minutes, { min: 5, max: 120 }), whole("Days to return", "return_days", r.return_days, { max: 90 }), whole("Largest discount (%)", "max_discount_percent", r.max_discount_percent, { max: 90 })), checkbox("cancel_after_packing", "Customers can still cancel an order that is packed", r.cancel_after_packing), checkbox("review_moderation", "Check reviews before they appear", r.review_moderation))];
}
