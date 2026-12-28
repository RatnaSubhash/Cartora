import { $, api, attempt, el, me, money, notice, picture, plural } from "./ui.js";

const MOST = 10;
/** @typedef {{ id: number, variant_id: number, product_id: number, name: string, options: string, photo: string | null, price: number, quantity: number, wanted: number, available: number }} Line */
/** @typedef {{ items: Line[], subtotal: number, discount: number, shipping: number, tax: number, total: number, free_shipping_from: number, coupon: string | null, coupon_problem: string | null, unavailable: { id: number, variant_id: number, name: string, options: string }[] }} Bag */
/** @type {Bag} */
export let bag = { items: [], subtotal: 0, discount: 0, shipping: 0, tax: 0, total: 0, free_shipping_from: 0, coupon: null, coupon_problem: null, unavailable: [] };

// Before signing in, the browser remembers only which products and how many. Names and prices always come from the shop.
/** @returns {{ variant_id: number, quantity: number }[]} */
function visitorItems() {
  try {
    const items = JSON.parse(localStorage.getItem("bag") ?? "[]");
    return items.filter((/** @type {any} */ i) => Number.isInteger(i.variant_id) && Number.isInteger(i.quantity) && i.quantity > 0).slice(0, 50);
  } catch {
    return [];
  }
}

/** @param {Bag} next */
function show(next) {
  bag = next;
  const count = bag.items.reduce((n, i) => n + i.quantity, 0);
  $("bag-count").textContent = count || "";
  $("open-bag").setAttribute("aria-label", `Bag, ${plural(count, "item")}`);
  $("bag").replaceChildren(el("div", { className: "bag-head" }, el("h2", { id: "bag-title" }, "Your bag"), el("button", { className: "plain", "aria-label": "Close", onclick: () => $("bag").close() }, "✕")), ...contents(() => $("bag").close()));
  dispatchEvent(new Event("bag"));
}
export async function loadBag() {
  if (me.user) {
    const items = visitorItems();
    if (items.length) {
      await api("POST", "/cart/items", { items });
      localStorage.removeItem("bag");
    }
    show(await api("GET", "/cart"));
  } else show(await api("POST", "/cart/quote", { items: visitorItems() }));
}

/** @param {number} variant_id */
export async function add(variant_id, quantity = 1) {
  if (me.user) show(await api("POST", "/cart/items", { items: [{ variant_id, quantity }] }));
  else {
    const items = visitorItems();
    const line = items.find((i) => i.variant_id === variant_id);
    if (line) line.quantity = Math.min(MOST, line.quantity + quantity);
    else items.push({ variant_id, quantity });
    localStorage.setItem("bag", JSON.stringify(items));
    await loadBag();
  }
  $("bag").showModal();
}
/** @param {{ id: number, variant_id: number }} line @param {number} quantity */
async function change(line, quantity) {
  if (me.user) return show(await api(quantity ? "PUT" : "DELETE", `/cart/items/${line.id}`, quantity ? { quantity } : undefined));
  localStorage.setItem("bag", JSON.stringify(visitorItems().flatMap((i) => (i.variant_id !== line.variant_id ? [i] : quantity ? [{ ...i, quantity }] : []))));
  await loadBag();
}
/** @param {string | null} code */
export async function useCoupon(code) {
  show(await api(code ? "PUT" : "DELETE", "/cart/coupon", code ? { code } : undefined));
}

/** @param {{ subtotal: number, discount: number, shipping: number, tax: number, total: number }} t */
export function totals(t) {
  /** @param {string} name @param {string} value @param {string} [className] */
  const row = (name, value, className) => el("div", { className }, el("dt", {}, name), el("dd", {}, value));
  return el("dl", { className: "totals" }, row("Products", money(t.subtotal)), t.discount ? row("Discount", `−${money(t.discount)}`) : null, row("Shipping", t.shipping ? money(t.shipping) : "Free"),
    row("Total", money(t.total), "total"), row("Includes GST of", money(t.tax), "muted"));
}

/** The bag's contents, for the side panel and the bag's own page. */
export function contents(close = () => {}) {
  const missing = bag.free_shipping_from - (bag.subtotal - bag.discount);
  return [
    ...bag.unavailable.map((u) => el("p", { className: "note" }, `${u.name}${u.options ? ` (${u.options})` : ""} is sold out. `, el("button", { className: "plain", onclick: attempt(() => change(u, 0)) }, "Remove"))),
    ...bag.items.map((i) => el("div", { className: "line" }, picture(i.photo),
      el("div", {}, el("a", { href: `/product/${i.product_id}`, onclick: close }, i.name), i.options ? el("p", { className: "muted" }, i.options) : null, el("p", { className: "price" }, money(i.price)),
        i.wanted > i.quantity ? el("p", { className: "few" }, `Only ${i.available} left`) : null,
        el("div", { className: "stepper" },
          el("button", { "aria-label": `One ${i.name} less`, onclick: attempt(() => change(i, i.quantity - 1)) }, "−"), el("output", {}, i.quantity),
          el("button", { "aria-label": `One ${i.name} more`, disabled: i.quantity >= Math.min(i.available, MOST), onclick: attempt(() => change(i, i.quantity + 1)) }, "+"))),
      el("button", { className: "plain", "aria-label": `Remove ${i.name}`, onclick: attempt(() => change(i, 0)) }, "✕"))),
    ...(bag.items.length
      ? [bag.shipping && missing > 0 ? el("p", { className: "muted" }, `${money(missing)} more for free shipping.`) : null, totals(bag), el("a", { className: "button", href: "/checkout", onclick: close }, "Check out")]
      : [el("p", {}, "Your bag is empty."), el("a", { className: "button", href: "/shop", onclick: close }, "Browse the shop")]),
  ].filter(Boolean);
}
export function bagPage() {
  const box = el("div");
  const draw = () => (box.isConnected || !box.childElementCount ? box.replaceChildren(...contents()) : removeEventListener("bag", draw));
  draw();
  addEventListener("bag", draw);
  return el("div", { className: "narrow" }, el("h1", {}, "Your bag"), box);
}
/** @param {number} id @param {boolean} wished */
export async function wish(id, wished) {
  await api(wished ? "PUT" : "DELETE", `/wishlist/${id}`);
  notice(wished ? "Added to your wishlist." : "Removed from your wishlist.");
}
