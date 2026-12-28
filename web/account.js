import { loadBag } from "./bag.js";
import { pay } from "./checkout.js";
import { api, attempt, capital, date, el, field, form, go, input, me, moment, money, notice, page, pages, picture, popup, reload, select } from "./ui.js";

export const STATES = ["Andaman and Nicobar Islands", "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chandigarh", "Chhattisgarh", "Dadra and Nagar Haveli and Daman and Diu", "Delhi", "Goa", "Gujarat", "Haryana", "Himachal Pradesh", "Jammu and Kashmir", "Jharkhand", "Karnataka", "Kerala", "Ladakh", "Lakshadweep", "Madhya Pradesh", "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland", "Odisha", "Puducherry", "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana", "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal"];
/** @type {Record<string, string>} */
export const STATUS = { pending_payment: "Waiting for payment", confirmed: "Being prepared", packed: "Packed", shipped: "On its way", delivered: "Delivered", cancelled: "Cancelled", expired: "Not paid in time" };
/** @type {Record<string, string>} */
export const PARCEL = { booked: "Booked", in_transit: "On its way", out_for_delivery: "Out for delivery", delivered: "Delivered", failed: "Could not be delivered" };
/** @type {Record<string, string>} */
const METHOD = { upi: "UPI", card: "Card", netbanking: "Net banking" };
/** @param {string} status */
export const badge = (status) => el("span", { className: `status ${status}` }, STATUS[status] ?? capital(status));

// ---- signing in -------------------------------------------------------------------------------------
const contactField = (value = "") => field("Email or mobile number", input("contact", { autocomplete: "username", value }));
/** @param {string} label */
const newPassword = (label) => field(label, input("password", { type: "password", autocomplete: "new-password", minLength: 10 }), "At least 10 characters.");
const codeField = (label = "Six-digit code") => field(label, input("code", { inputMode: "numeric", autocomplete: "one-time-code", className: "code", maxLength: 6 }));
/** In the demo nothing is really sent, so the message is shown. @param {any} box @param {string} contact */
async function demoMessage(box, contact) {
  if (!me.demo) return;
  for (let i = 0; i < 8; i++) {
    const digits = contact.replace(/\D/g, "").slice(-10);
    const m = (await api("GET", "/demo/messages")).find((/** @type {any} */ m) => (contact.includes("@") ? m.to === contact.trim().toLowerCase() : m.to.endsWith(digits)));
    if (m) return void box.append(el("p", { className: "note" }, el("b", {}, `Demo: the message says “${m.subject}”. `), m.text));
    await new Promise((done) => setTimeout(done, 400));
  }
}

/** @param {URLSearchParams} query */
export function signIn(query) {
  const box = el("div", { className: "narrow" });
  const next = query.get("next")?.match(/^\/[a-z0-9/-]*$/)?.[0].replace(/^\/+/, "/") ?? "/";
  const done = async (/** @type {any} */ user) => {
    me.user = user;
    await loadBag();
    go(next, true);
  };
  /** @param {string} label @param {() => void} onclick */
  const other = (label, onclick) => el("button", { className: "plain", type: "button", onclick }, label);
  const start = () => box.replaceChildren(el("h1", {}, "Sign in"), form("Sign in", async (d) => {
    try {
      await done(await api("POST", "/auth/login", d));
    } catch (e) {
      if (/** @type {any} */ (e).code !== "code_needed") throw e;
      box.replaceChildren(el("h1", {}, "Second step"), el("p", {}, "Enter the code from your authenticator app."), form("Sign in", async ({ code }) => done(await api("POST", "/auth/login", { ...d, code })), codeField("Code")), el("p", { className: "links" }, other("Start again", start)));
    }
  }, contactField(), field("Password", input("password", { type: "password", autocomplete: "current-password" }))), el("p", { className: "links" }, other("Create an account", register), other("Forgot your password?", forgot)));
  const register = () => box.replaceChildren(el("h1", {}, "Create an account"), form("Continue", async (d) => {
    const { request } = await api("POST", "/auth/register", d);
    ask(d.contact, async (code) => done(await api("POST", "/auth/verify-email", { request, code })));
  }, field("Name", input("name", { autocomplete: "name", maxLength: 80 })), contactField(), newPassword("Password")), el("p", { className: "links" }, other("I have an account", start)));
  const forgot = () => box.replaceChildren(el("h1", {}, "Reset your password"), form("Send me a code", async (d) => {
    const { request } = await api("POST", "/auth/forgot-password", d);
    ask(d.contact, async (code, password) => {
      await api("POST", "/auth/reset-password", { request, code, password });
      notice("Your password is changed. Please sign in.");
      start();
    }, true);
  }, contactField()), el("p", { className: "links" }, other("Back to sign in", start)));
  /** @param {string} contact @param {(code: string, password: string) => Promise<void>} send */
  const ask = (contact, send, reset = false) => {
    box.replaceChildren(el("h1", {}, "Check your messages"), el("p", {}, `We sent a message to ${contact}.`), form(reset ? "Save password" : "Confirm", (d) => send(d.code, d.password), codeField(), reset ? newPassword("New password") : null), el("p", { className: "links" }, other("Start again", start)));
    void demoMessage(box, contact);
  };
  (query.has("new") ? register : start)();
  return box;
}

// ---- addresses --------------------------------------------------------------------------------------
/** @param {any} a */
export const addressText = (a) => [a.line1, a.line2, `${a.city} ${a.pin}`, a.state, a.phone].filter(Boolean).join(", ");
/** @param {any} [a] */
export const addressFields = (a = {}) => [
  field("Name", input("recipient", { autocomplete: "name", maxLength: 80, value: a.recipient ?? "" })), field("Mobile number", input("phone", { type: "tel", autocomplete: "tel", value: a.phone ?? "" })),
  field("House and street", input("line1", { autocomplete: "address-line1", maxLength: 120, value: a.line1 ?? "" })), field("Area or landmark (optional)", input("line2", { autocomplete: "address-line2", maxLength: 120, required: false, value: a.line2 ?? "" })),
  el("div", { className: "row two" }, field("City", input("city", { autocomplete: "address-level2", maxLength: 60, value: a.city ?? "" })), field("PIN code", input("pin", { inputMode: "numeric", autocomplete: "postal-code", maxLength: 6, value: a.pin ?? "" }))),
  field("State", select("state", [["", "Choose"], ...STATES.map((s) => /** @type {[string, string]} */ ([s, s]))], a.state, { required: true, autocomplete: "address-level1" })),
];
/** @param {any} d */
export const addressInput = (d) => ({ recipient: d.recipient, phone: d.phone, line1: d.line1, line2: d.line2, city: d.city, state: d.state, pin: d.pin });

const TABS = [["/orders", "Orders"], ["/wishlist", "Wishlist"], ["/support", "Questions"], ["/notifications", "Messages"], ["/account", "Account"]];
export const tabs = () => el("nav", { className: "tabs", "aria-label": "Your account" }, TABS.map(([href, label]) => el("a", { href, "aria-current": location.pathname === href ? "page" : undefined }, label, href === "/notifications" && me.unread ? ` (${me.unread})` : "")));

export async function account() {
  const [user, addresses, activity] = await Promise.all([api("GET", "/users/profile"), api("GET", "/users/addresses"), api("GET", "/users/activity")]);
  /** @param {any} [a] */
  const editAddress = (a) => popup(a ? "Change address" : "Add an address", (close) => form("Save", async (d) => {
    await api(a ? "PUT" : "POST", `/users/addresses${a ? `/${a.id}` : ""}`, { ...addressInput(d), is_default: "is_default" in d });
    close();
    reload();
  }, addressFields(a), el("label", { className: "check" }, el("input", { type: "checkbox", name: "is_default", checked: a?.is_default ?? false }), " Use this first")));
  const changeContact = () => popup("Add or change an address for messages", (close) => {
    const box = el("div");
    box.append(form("Send me a code", async (d) => {
      const { request } = await api("POST", "/users/contact", d);
      box.replaceChildren(el("p", {}, `We sent a message to ${d.contact}.`), form("Confirm", async ({ code }) => {
        await api("POST", "/users/contact/verify", { request, code });
        close();
        notice("Saved.");
        reload();
      }, codeField()));
      void demoMessage(box, d.contact);
    }, contactField()));
    return box;
  });
  const twoStep = () => popup("Two-step sign-in", (close) => {
    const box = el("div");
    const finish = (/** @type {string} */ path) => form("Confirm", async (d) => {
      await api("POST", path, d);
      close();
      notice("Saved.");
      if (me.user) me.user.two_step = true;
      reload();
    }, codeField("Code from the app"));
    if (user.totp_enabled) box.append(el("p", {}, "Enter a code from your app to turn two-step sign-in off."), finish("/users/two-step/off"));
    else box.append(el("p", {}, "You need an authenticator app on your phone. Signing in then takes your password and a code from the app."), form("Continue", async (d) => {
      const { secret, uri } = await api("POST", "/users/two-step", d);
      box.replaceChildren(el("p", {}, "Add this key to your authenticator app:"), el("p", { className: "key" }, secret.match(/.{4}/g).join(" ")), el("p", {}, "On your phone, ", el("a", { href: uri }, "open it in the app"), "."), finish("/users/two-step/confirm"));
    }, field("Your password", input("password", { type: "password", autocomplete: "current-password" }))));
    return box;
  });
  return page("Your account", tabs(), el("div", { className: "panels" },
    el("section", {}, el("h2", {}, "Profile"), form("Save", async (d) => {
      Object.assign(/** @type {any} */ (me.user), await api("PUT", "/users/profile", d));
      notice("Saved.");
    }, field("Name", input("name", { value: user.name, maxLength: 80, autocomplete: "name" }))), el("p", {}, `Email: ${user.email ?? "none"}`, el("br"), `Mobile: ${user.phone ?? "none"}`), el("button", { className: "quiet", onclick: changeContact }, "Add or change")),
    el("section", {}, el("h2", {}, "Addresses"), addresses.map((/** @type {any} */ a) => el("p", {}, el("b", {}, a.recipient), a.is_default ? " (used first)" : "", el("br"), addressText(a), el("br"),
      el("button", { className: "plain", onclick: () => editAddress(a) }, "Change"), " ", el("button", { className: "plain", onclick: attempt(async () => { await api("DELETE", `/users/addresses/${a.id}`); reload(); }) }, "Remove"))), el("button", { className: "quiet", onclick: () => editAddress() }, "Add an address")),
    el("section", {}, el("h2", {}, "Security"), user.staff && me.staff_two_step && !me.user?.two_step ? el("p", { className: "note" }, "Staff need two-step sign-in before they can work in the shop.") : null,
      el("p", {}, `Two-step sign-in is ${user.totp_enabled ? "on" : "off"}. `, el("button", { className: "plain", onclick: twoStep }, user.totp_enabled ? "Turn off" : "Turn on")),
      el("details", {}, el("summary", {}, "Change password"), form("Save", async (d) => {
        await api("PUT", "/users/password", d);
        notice("Your password is changed. Other devices are signed out.");
        reload();
      }, field("Current password", input("current", { type: "password", autocomplete: "current-password" })), newPassword("New password"))),
      el("details", {}, el("summary", {}, "Recent activity"), el("ul", { className: "plain-list" }, activity.map((/** @type {any} */ a) => el("li", {}, `${capital(a.event)}, ${moment(a.at)}`, a.ip ? el("span", { className: "muted" }, ` from ${a.ip}`) : null)))),
      user.staff ? null : el("details", {}, el("summary", {}, "Delete account"), el("p", {}, "Your profile, addresses, wishlist and messages are removed at once. Orders and invoices are kept, because tax law requires it."), form("Delete my account", async (d) => {
        await api("POST", "/users/delete", d);
        me.user = null;
        await loadBag();
        notice("Your account is deleted.");
        go("/", true);
      }, field("Your password", input("password", { type: "password", autocomplete: "current-password" })))))));
}

// ---- orders -----------------------------------------------------------------------------------------
/** @param {URLSearchParams} query */
export async function orders(query) {
  const list = await api("GET", `/orders?per_page=10&page=${query.get("page") ?? 1}`);
  return page("Your orders", tabs(), list.items.length ? list.items.map((/** @type {any} */ o) => el("article", { className: "order" },
    el("header", {}, el("h2", {}, el("a", { href: `/orders/${o.id}` }, o.number)), badge(o.status), el("span", { className: "muted" }, date(o.placed_at))),
    el("div", { className: "pieces" }, o.items.map((/** @type {any} */ i) => el("div", {}, picture(i.photo), el("span", {}, i.name, i.quantity > 1 ? ` × ${i.quantity}` : "", i.options ? el("span", { className: "muted" }, el("br"), i.options) : null)))), el("b", {}, money(o.total)))) : el("p", {}, "You have not ordered anything yet."), pages(list, (n) => `/orders?page=${n}`));
}

/** The parts of an order that customers and staff both see. @param {any} o */
export function orderBody(o) {
  return [
    el("section", { className: "card-box" }, el("h2", {}, "Products"), o.items.map((/** @type {any} */ i) => el("div", { className: "line" }, picture(i.photo), el("div", {}, el("a", { href: `/product/${i.product_id}` }, i.name), el("p", { className: "muted" }, `${i.options ? `${i.options}. ` : ""}${i.quantity} × ${money(i.price)}`)), el("span", {}, money(i.price * i.quantity)))),
      el("dl", { className: "totals" }, [["Products", money(o.subtotal)], o.discount ? [`Discount${o.coupon ? ` (${o.coupon})` : ""}`, `−${money(o.discount)}`] : null, ["Shipping", o.shipping ? money(o.shipping) : "Free"], ["Total", money(o.total)], ["Includes GST of", money(o.tax)]].filter((x) => x !== null).map(([k, v]) => el("div", { className: k === "Total" ? "total" : "" }, el("dt", {}, k), el("dd", {}, v))))),
    el("section", { className: "card-box" }, el("h2", {}, "Delivery"), el("p", {}, el("b", {}, o.address.recipient), el("br"), addressText(o.address)),
      o.shipments.map((/** @type {any} */ s) => el("div", {}, el("p", {}, el("b", {}, s.direction === "return" ? "Return: " : "", s.provider), el("br"), "Tracking number ", el("code", {}, s.tracking_id)), el("ol", { className: "timeline" }, s.events.map((/** @type {any} */ e) => el("li", {}, PARCEL[e.status], e.note ? `: ${e.note}` : "", el("span", { className: "muted" }, ` ${moment(e.at)}`)))))) , o.shipments.length ? null : el("p", { className: "muted" }, "The tracking number appears here once the order is sent.")),
    el("section", { className: "card-box" }, el("h2", {}, "Payment"), o.payments.length ? el("ul", { className: "plain-list" }, o.payments.map((/** @type {any} */ p) => el("li", {}, `${METHOD[p.method] ?? capital(p.method)}, ${money(p.amount)}: ${{ captured: "paid", failed: "failed", pending: "waiting for the bank" }[/** @type {"failed"} */ (p.status)]}`, p.error ? ` (${p.error})` : "", p.receipt ? [" ", el("a", { href: `/receipt/${p.id}` }, "Receipt")] : null))) : el("p", { className: "muted" }, "Not paid yet."),
      o.refunds.length ? [el("h3", {}, "Refunds"), el("ul", { className: "plain-list" }, o.refunds.map((/** @type {any} */ r) => el("li", {}, `${money(r.amount)}: ${{ pending: "on its way", processed: `sent back on ${date(r.processed_at)}`, failed: r.error ? `failed (${r.error})` : "delayed, we are looking into it" }[/** @type {"pending"} */ (r.status)]}`, el("span", { className: "muted" }, ` ${r.reason}`))))] : null,
      o.invoice ? el("p", {}, el("a", { href: `/invoice/${o.id}` }, `Invoice ${o.invoice}`)) : null),
    el("section", { className: "card-box" }, el("h2", {}, "History"), el("ol", { className: "timeline" }, o.events.map((/** @type {any} */ e) => el("li", {}, capital(e.event), e.note ? `: ${e.note}` : "", el("span", { className: "muted" }, ` ${moment(e.at)}`, e.user_name ? `, ${e.user_name}` : ""))))),
  ];
}
/** @param {string} title @param {string} label @param {string} question @param {(reason: string) => Promise<any>} work */
export const askReason = (title, label, question, work) => popup(title, (close) => form(label, async (d) => {
  await work(d.reason);
  close();
  reload();
}, field(question, el("textarea", { name: "reason", required: true, maxLength: 300 }))));

/** @param {number} id @param {URLSearchParams} query */
export async function order(id, query) {
  const o = await api("GET", `/orders/${id}`);
  const minutes = Math.max(0, Math.ceil((Date.parse(o.expires_at) - Date.now()) / 60_000));
  if (query.has("pay")) {
    history.replaceState(null, "", `/orders/${id}`);
    if (o.status === "pending_payment") setTimeout(attempt(() => pay(id)));
  }
  const sendBack = () => popup("Send products back", (close) => form("Ask for the return", async (d) => {
    const items = o.items.map((/** @type {any} */ i) => ({ item: i.id, quantity: Number(d[`q${i.id}`]) })).filter((/** @type {any} */ i) => i.quantity);
    if (!items.length) throw new Error("Choose at least one product.");
    await api("POST", `/orders/${id}/return`, { reason: d.reason, items });
    close();
    reload();
  }, o.items.map((/** @type {any} */ i) => field(`${i.name}: how many?`, select(`q${i.id}`, Array.from({ length: i.quantity + 1 }, (_, n) => [n, String(n)]), o.items.length === 1 ? i.quantity : 0))), field("Why?", el("textarea", { name: "reason", required: true, maxLength: 500 }))));
  /** @type {Record<string, string>} */
  const RETURN = { requested: "We are looking at your return request.", approved: "Your return is accepted. The courier picks up the parcel.", rejected: `We could not accept your return. ${o.return?.note ?? ""}`, received: "We received your return." };
  return page(`Order ${o.number}`, el("p", {}, badge(o.status), " ", el("span", { className: "muted" }, `placed ${moment(o.placed_at)}`)),
    o.status === "pending_payment" ? el("div", { className: "note" }, el("p", {}, minutes ? `We keep the products for you for ${minutes} more ${minutes === 1 ? "minute" : "minutes"}.` : "The time to pay has run out. The products go back to your bag in a moment."), minutes ? el("button", { onclick: attempt(() => pay(id)) }, `Pay ${money(o.total)}`) : null) : null,
    o.return ? el("p", { className: "note" }, RETURN[o.return.status]) : null,
    el("div", { className: "panels" }, orderBody(o)),
    el("p", { className: "actions" }, o.can_cancel ? el("button", { className: "quiet", onclick: () => askReason(`Cancel order ${o.number}?`, "Cancel the order", "Why? This helps us improve.", async (reason) => { await api("POST", `/orders/${id}/cancel`, { reason }); await loadBag(); }) }, "Cancel order") : null,
      o.can_return ? el("button", { className: "quiet", onclick: sendBack }, "Send something back") : null,
      ["delivered", "cancelled", "expired"].includes(o.status) ? el("button", { className: "quiet", onclick: attempt(async () => { await api("POST", `/orders/${id}/again`); await loadBag(); go("/cart"); }) }, "Order again") : null,
      el("a", { href: `/contact?order=${id}&number=${o.number}` }, "Ask about this order")));
}

/** @param {number} id */
export async function invoice(id) {
  const v = await api("GET", `/orders/${id}/invoice`);
  const local = v.seller.state === v.buyer.state;
  /** @param {number} part */
  const half = (part) => (local ? part / 2 : part);
  /** @param {any} x @param {string} name @param {string} hsn @param {number | string} quantity */
  const row = (x, name, hsn, quantity) => el("tr", {}, el("td", {}, name), el("td", {}, hsn), el("td", {}, quantity), el("td", {}, money(x.taxable)), local ? [el("td", {}, `${money(x.cgst)} (${half(x.tax_percent ?? x.percent)}%)`), el("td", {}, `${money(x.sgst)} (${half(x.tax_percent ?? x.percent)}%)`)] : el("td", {}, `${money(x.igst)} (${x.tax_percent ?? x.percent}%)`), el("td", {}, money(x.total)));
  return el("div", { className: "wide paper" }, el("div", { className: "title" }, el("h1", {}, "Tax invoice"), el("button", { className: "quiet no-print", onclick: () => print() }, "Print or save as PDF")),
    el("div", { className: "parties" }, el("div", {}, el("b", {}, v.seller.legal_name), el("br"), v.seller.address, el("br"), v.seller.state, el("br"), v.seller.gstin ? `GSTIN ${v.seller.gstin}` : "GSTIN not set"), el("div", {}, el("b", {}, "For "), v.buyer.recipient, el("br"), addressText(v.buyer), el("br"), `Place of supply: ${v.buyer.state}`), el("div", {}, `Invoice ${v.number}`, el("br"), date(v.issued_at), el("br"), `Order ${v.order_number}`)),
    el("div", { className: "scroll" }, el("table", {}, el("thead", {}, el("tr", {}, ["Product", "HSN", "Pieces", "Before tax", ...(local ? ["CGST", "SGST"] : ["IGST"]), "Total"].map((h) => el("th", {}, h)))),
      el("tbody", {}, v.items.map((/** @type {any} */ i) => row(i, `${i.name}${i.options ? ` (${i.options})` : ""}`, i.hsn, i.quantity)), v.shipping.total ? row(v.shipping, "Shipping", "9968", "") : null))),
    el("p", { className: "right" }, v.discount ? [`A discount of ${money(v.discount)} is already taken off.`, el("br")] : null, `GST ${money(v.tax)}`, el("br"), el("b", {}, `Total ${money(v.total)}`)));
}
/** @param {number} id */
export async function receipt(id) {
  const r = await api("GET", `/payments/${id}/receipt`);
  return el("div", { className: "narrow paper" }, el("h1", {}, "Payment receipt"), el("dl", { className: "facts" }, [["Receipt", r.number], ["Date", moment(r.captured_at)], ["From", r.customer], ["To", r.seller?.legal_name], ["For order", r.order_number], ["Paid by", METHOD[r.method] ?? r.method], ["Payment number", r.gateway_payment_id], ["Amount", money(r.amount)], ["Refunded", r.refunded ? money(r.refunded) : ""]].filter(([, v]) => v).map(([k, v]) => el("div", {}, el("dt", {}, k), el("dd", {}, v)))), el("button", { className: "quiet no-print", onclick: () => print() }, "Print or save as PDF"));
}

// ---- messages and questions -------------------------------------------------------------------------
/** @param {URLSearchParams} query */
export async function notifications(query) {
  const list = await api("GET", `/notifications?per_page=20&page=${query.get("page") ?? 1}`);
  if (me.unread) {
    await api("POST", "/notifications/read");
    me.unread = 0;
  }
  return page("Messages", tabs(), list.items.length ? list.items.map((/** @type {any} */ n) => el("article", { className: `order ${n.read_at ? "" : "unread"}` }, el("h2", {}, n.link ? el("a", { href: n.link }, n.subject) : n.subject), el("p", {}, n.text), el("p", { className: "muted" }, moment(n.created_at)))) : el("p", {}, "Nothing yet."), pages(list, (n) => `/notifications?page=${n}`));
}
export async function tickets() {
  const list = await api("GET", "/support/tickets");
  return page("Your questions", tabs(), list.map((/** @type {any} */ t) => el("article", { className: "order" }, el("header", {}, el("h2", {}, el("a", { href: `/support/${t.id}` }, t.subject)), badge(t.status), el("span", { className: "muted" }, date(t.updated_at))))), el("a", { className: "button", href: "/contact" }, "Ask something"));
}
/** @param {any} t */
export const conversation = (t) => el("div", { className: "conversation" }, t.messages.map((/** @type {any} */ m) => el("article", { className: m.staff ? "staff" : "" }, el("p", {}, m.text), el("p", { className: "muted" }, `${m.name}, ${moment(m.at)}`))));
/** @param {number} id */
export async function ticket(id) {
  const t = await api("GET", `/support/tickets/${id}`);
  return el("div", { className: "narrow" }, el("h1", {}, t.subject), conversation(t), form("Send", async (d) => {
    await api("POST", `/support/tickets/${id}/messages`, d);
    reload();
  }, field("Write again", el("textarea", { name: "text", required: true, maxLength: 5000 }))));
}
