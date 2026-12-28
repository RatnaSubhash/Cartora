import { account, invoice, notifications, order, orders, receipt, signIn, ticket, tickets } from "./account.js";
import { bagPage, loadBag } from "./bag.js";
import { checkout } from "./checkout.js";
import { about, apiDocs, article, contact, faq, news } from "./pages.js";
import { home, product, shop, wishlist } from "./shop.js";
import { $, api, attempt, el, go, me, notice, plural } from "./ui.js";

/** @type {[RegExp, (query: URLSearchParams, part: string, rest: string) => any, ("customer" | "staff")?][]} */
const PAGES = [
  [/^\/$/, home], [/^\/shop$/, shop], [/^\/product\/(\d+)$/, (q, id) => product(Number(id), q)], [/^\/cart$/, bagPage], [/^\/sign-in$/, signIn],
  [/^\/checkout$/, checkout, "customer"], [/^\/orders$/, orders, "customer"], [/^\/orders\/(\d+)$/, (q, id) => order(Number(id), q), "customer"], [/^\/invoice\/(\d+)$/, (_, id) => invoice(Number(id)), "customer"], [/^\/receipt\/(\d+)$/, (_, id) => receipt(Number(id)), "customer"],
  [/^\/wishlist$/, wishlist, "customer"], [/^\/account$/, account, "customer"], [/^\/notifications$/, notifications, "customer"], [/^\/support$/, tickets, "customer"], [/^\/support\/(\d+)$/, (_, id) => ticket(Number(id)), "customer"],
  [/^\/about$/, about], [/^\/contact$/, contact], [/^\/faq$/, faq], [/^\/news$/, news], [/^\/news\/([\w-]+)$/, (_, slug) => article("news", slug)], [/^\/pages\/([\w-]+)$/, (_, slug) => article("page", slug)], [/^\/api-docs$/, apiDocs],
  // Customers never download the staff pages.
  [/^\/admin(?:\/([\w-]+))?(?:\/([\w-]+))?$/, async (q, part, rest) => (await import("./admin/admin.js")).admin(part, rest, q), "staff"],
];

let turn = 0;
let shownPath = "";
async function show() {
  const mine = ++turn;
  const path = location.pathname;
  const query = new URLSearchParams(location.search);
  $("page").setAttribute("aria-busy", "true");
  /** @type {any} */
  let content;
  try {
    const found = PAGES.find(([pattern]) => pattern.test(path));
    if (!found) content = el("div", { className: "wide" }, el("h1", {}, "There is no such page"), el("a", { className: "button", href: "/" }, "Go to the start"));
    else {
      const [pattern, draw, needs] = found;
      if (needs && !me.user) return go(`/sign-in?next=${path}`, true);
      if (needs === "staff" && !me.user?.staff) content = el("p", { className: "wide" }, "Only staff can see this page.");
      else if (needs === "staff" && me.staff_two_step && !me.user?.two_step) return go("/account", true);
      else {
        const [, part = "", rest = ""] = path.match(pattern) ?? [];
        content = await draw(query, part, rest);
      }
    }
  } catch (e) {
    const { message, status } = /** @type {any} */ (e);
    if (status === 401 && me.user) {
      me.user = null; // the session ended
      return go(`/sign-in?next=${path}`, true);
    }
    content = el("div", { className: "wide" }, el("h1", {}, status === 404 ? "Not found" : "That didn't work"), el("p", { role: "alert" }, message), el("a", { className: "button", href: "/" }, "Go to the start"));
  }
  if (mine !== turn) return; // the visitor has already gone on
  drawAccount();
  $("page").replaceChildren(...[content].flat(9).filter(Boolean));
  $("page").removeAttribute("aria-busy");
  const title = $("page").querySelector("h1")?.textContent;
  document.title = title && path !== "/" ? `${title} – Cartora` : "Cartora";
  $("search").elements.q.value = path === "/shop" ? query.get("q") ?? "" : "";
  if (path !== shownPath) {
    scrollTo(0, 0);
    if (shownPath) $("page").focus({ preventScroll: true }); // screen readers start at the new page
  }
  shownPath = path;
}

function drawAccount() {
  $("account").replaceChildren(...(me.user
    ? [me.user.staff ? el("a", { href: "/admin" }, "Run the shop") : "", el("a", { href: "/orders", "aria-label": me.unread ? `Your account, ${plural(me.unread, "new message")}` : undefined }, "Your account", me.unread ? el("span", { className: "count" }, me.unread) : null),
      el("button", { className: "plain", title: me.user.email ?? me.user.phone, onclick: attempt(async () => {
        await api("POST", "/auth/logout");
        me.user = null;
        await loadBag();
        go("/");
      }) }, "Sign out")]
    : [el("a", { href: "/sign-in" }, "Sign in")]));
  $("demo").hidden = !me.demo;
  /** @param {string} label @param {string} email @param {string} to */
  const be = (label, email, to) => el("button", { className: "plain", "aria-pressed": String(me.user?.email === email), onclick: attempt(async () => {
    me.user = await api("POST", "/demo/sign-in", { email });
    await loadBag();
    await refreshSession();
    go(to);
  }) }, label);
  if (me.demo) $("demo").replaceChildren(el("b", {}, "Demo. "), "Look at it as ", be("Asha, a customer", "asha@example.org", "/orders"), be("the owner", "owner@example.org", "/admin"), be("the order manager", "orders@example.org", "/admin"), be("the stock keeper", "stock@example.org", "/admin"), be("support", "support@example.org", "/admin"));
}
async function refreshSession() {
  Object.assign(me, await api("GET", "/auth/session"));
}
async function drawCompany() {
  const c = await api("GET", "/company");
  const [news] = c.announcements;
  $("announcement").hidden = !news;
  $("announcement").textContent = news ? [news.title, news.body].filter(Boolean).join(". ") : "";
  $("footer-company").replaceChildren(el("b", {}, c.legal_name), el("br"), c.address, el("br"), `${c.email}, ${c.phone}`);
  $("footer-links").replaceChildren(...[["/about", "About us"], ["/contact", "Contact"], ["/faq", "Questions and answers"], ...c.pages.map((/** @type {any} */ p) => [`/pages/${p.slug}`, p.title]), ["/api-docs", "API"]].map(([href, label]) => el("a", { href }, label)));
}

addEventListener("popstate", show);
addEventListener("company", () => void drawCompany()); // staff changed something
document.addEventListener("click", (event) => {
  const link = /** @type {HTMLElement} */ (event.target).closest("a");
  if (!link || link.origin !== location.origin || link.target || link.hash || link.hasAttribute("download") || event.ctrlKey || event.metaKey || event.shiftKey || event.button) return;
  event.preventDefault();
  go(link.pathname + link.search);
});
$("search").onsubmit = (/** @type {SubmitEvent} */ event) => {
  event.preventDefault();
  const q = $("search").elements.q.value.trim();
  go(q ? `/shop?q=${encodeURIComponent(q)}` : "/shop");
};
$("open-bag").onclick = () => $("bag").showModal();
$("bag").onclick = (/** @type {MouseEvent} */ e) => { if (e.target === $("bag")) $("bag").close(); };
addEventListener("storage", () => void loadBag().catch(() => {})); // changed in another tab
// New messages appear without a reload.
setInterval(() => { if (me.user && !document.hidden) void refreshSession().then(drawAccount, () => {}); }, 60_000);

try {
  await refreshSession();
  await Promise.all([loadBag(), drawCompany()]);
} catch (e) {
  notice(/** @type {Error} */ (e).message);
}
show();
