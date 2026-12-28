// The staff pages. The server checks every permission again; hiding a page here is only for clarity.
import { el, me, may } from "../ui.js";
import { categories, coupons, product, products, stock, movements } from "./goods.js";
import { orderPage, orders, refunds } from "./orders.js";
import { audit, company, content, customers, dashboard, report, reviews, roles, settings, ticket, tickets } from "./office.js";

/** @type {Record<string, [label: string, permission: string, draw: (query: URLSearchParams, rest: string) => any]>} */
const PARTS = {
  dashboard: ["Dashboard", "dashboard", dashboard],
  orders: ["Orders", "orders", (q, id) => (id ? orderPage(Number(id)) : orders(q))],
  refunds: ["Refunds", "refunds", refunds],
  products: ["Products", "products", (q, id) => (id ? product(id === "new" ? null : Number(id)) : products(q))],
  categories: ["Categories", "products", categories],
  inventory: ["Stock", "inventory", (q, id) => (id ? movements(Number(id), q) : stock(q))],
  coupons: ["Coupons", "prices", coupons],
  customers: ["Customers", "customers", customers],
  support: ["Questions", "support", (q, id) => (id ? ticket(Number(id)) : tickets(q))],
  reviews: ["Reviews", "support", reviews],
  content: ["Pages", "content", content],
  company: ["Company", "content", company],
  reports: ["Reports", "reports", (q, id) => report(q, id || "sales")],
  settings: ["Rules", "settings", settings],
  roles: ["Roles", "staff", roles],
  audit: ["Activity log", "audit", audit],
};

/** @param {string} part @param {string} rest @param {URLSearchParams} query */
export async function admin(part, rest, query) {
  const name = part || "dashboard";
  const found = PARTS[name];
  return el("div", { className: "wide admin" },
    el("nav", { className: "side", "aria-label": "Run the shop" }, el("p", { className: "muted" }, me.user?.role_name), Object.entries(PARTS).filter(([, [, permission]]) => may(permission)).map(([key, [label]]) => el("a", { href: key === "dashboard" ? "/admin" : `/admin/${key}`, "aria-current": key === name ? "page" : undefined }, label))),
    el("div", {}, !found ? el("h1", {}, "There is no such page") : may(found[1]) ? await found[2](query, rest) : [el("h1", {}, found[0]), el("p", {}, "Your role doesn't include this.")]));
}
