import { add, wish } from "./bag.js";
import { api, attempt, date, el, field, form, go, me, money, notice, page, pages, picture, plural, prose, reload, select, stars } from "./ui.js";

/** @typedef {{ id: number, name: string, category: string, created_at: string, price: number, list_price: number | null, available: number, variants: number, photo: string | null, alt: string, stars: number | null, reviews: number }} Card */
/** @typedef {{ id: number, parent_id: number | null, name: string, photo: string | null }} Category */

/** @param {{ price: number, list_price: number | null }} p @param {string} [from] */
const price = (p, from = "") => el("p", { className: "price" }, from, money(p.price), p.list_price ? [" ", el("s", { "aria-label": `before ${money(p.list_price)}` }, money(p.list_price))] : null);
/** @param {Card} p */
const card = (p) =>
  el("article", { className: "card" },
    el("a", { href: `/product/${p.id}`, className: "photo", tabIndex: -1, "aria-hidden": "true" }, picture(p.photo),
      p.available <= 0 ? el("span", { className: "badge out" }, "Sold out")
        : p.list_price ? el("span", { className: "badge sale" }, `−${Math.round((1 - p.price / p.list_price) * 100)}%`)
        : p.created_at && Date.now() - Date.parse(p.created_at) < 30 * 86_400_000 ? el("span", { className: "badge" }, "New") : null),
    el("p", { className: "category" }, p.category), el("h3", {}, el("a", { href: `/product/${p.id}` }, p.name)), stars(p.stars, p.reviews), price(p, p.variants > 1 ? "from " : ""));
/** @param {Card[]} list */
const grid = (list) => el("div", { className: "grid" }, list.map(card));

export async function home() {
  const [featured, fresh, categories, news] = await Promise.all([api("GET", "/products?featured=1&per_page=8"), api("GET", "/products?new=1&sort=newest&per_page=4"), api("GET", "/categories"), api("GET", "/content/news")]);
  const top = categories.filter((/** @type {Category} */ c) => !c.parent_id && c.photo);
  return [
    el("section", { className: "hero" }, el("div", {}, el("h1", {}, "Dress with ", el("em", {}, "timeless grace")), el("p", {}, "Clothing, watches, jewellery and things for the home."), el("a", { className: "button", href: "/shop" }, "Shop now"))),
    top.length ? el("section", { className: "wide" }, el("h2", {}, "Shop by category"), el("div", { className: "categories" }, top.map((/** @type {Category} */ c) => el("a", { href: `/shop?category=${c.id}` }, picture(c.photo), el("span", {}, c.name))))) : null,
    featured.items.length ? el("section", { className: "wide" }, el("h2", {}, "Featured"), grid(featured.items)) : null,
    fresh.items.length ? el("section", { className: "wide" }, el("h2", {}, "New arrivals"), grid(fresh.items)) : null,
    news.length ? el("section", { className: "wide" }, el("h2", {}, "News"), el("div", { className: "news" }, news.slice(0, 2).map((/** @type {any} */ n) => el("article", {}, el("h3", {}, el("a", { href: `/news/${n.slug}` }, n.title)), el("p", { className: "muted" }, date(n.updated_at)), prose(n.body.split(/\n\s*\n/)[0]))))) : null,
  ];
}

/** Categories in their order, with subcategories behind their parents. @param {Category[]} all @returns {[number, string][]} */
export function categoryOptions(all, parent = /** @type {number | null} */ (null), prefix = "") {
  return all.filter((c) => c.parent_id === parent).flatMap((c) => [/** @type {[number, string]} */ ([c.id, prefix + c.name]), ...categoryOptions(all, c.id, `${prefix}${c.name} › `)]);
}

/** The address holds the filters, so a search can be shared and the back button works. @param {URLSearchParams} query */
export async function shop(query) {
  const category = query.get("category");
  const request = new URLSearchParams(query);
  for (const key of ["min", "max"]) if (request.get(key)) request.set(key, String(Math.round(Number(request.get(key)) * 100)));
  const [list, categories, filters] = await Promise.all([api("GET", `/products?${request}`), api("GET", "/categories"), api("GET", `/products/filters${category ? `?category=${category}` : ""}`)]);
  /** @param {(q: URLSearchParams) => void} edit */
  const change = (edit) => {
    const next = new URLSearchParams(query);
    edit(next);
    next.delete("page");
    go(`/shop${next.size ? `?${next}` : ""}`);
  };
  /** @param {string} key @param {string} value */
  const set = (key, value) => change((q) => (value ? q.set(key, value) : q.delete(key)));
  /** @param {string} key @param {string} label */
  const toggle = (key, label) => el("label", { className: "check" }, el("input", { type: "checkbox", checked: query.has(key), onchange: (/** @type {any} */ e) => set(key, e.target.checked ? "1" : "") }), ` ${label}`);
  const chosen = new Set(query.getAll("attribute"));
  const title = query.get("q") ? `Results for “${query.get("q")}”` : categories.find((/** @type {Category} */ c) => String(c.id) === category)?.name ?? (query.has("new") ? "New arrivals" : query.has("sale") ? "Sale" : "The collection");
  return el("div", { className: "wide" }, el("h1", {}, title),
    el("div", { className: "listing" },
      el("details", { className: "filters", open: innerWidth > 800 }, el("summary", {}, "Filters"),
        field("Category", select("category", [["", "All"], ...categoryOptions(categories)], category, { onchange: (/** @type {any} */ e) => change((q) => (q.delete("attribute"), e.target.value ? q.set("category", e.target.value) : q.delete("category"))) })),
        el("fieldset", {}, el("legend", {}, "Price (₹)"), form("Set", async (d) => change((q) => {
          for (const key of ["min", "max"]) d[key] ? q.set(key, d[key]) : q.delete(key);
        }), el("div", { className: "row two" }, ["min", "max"].map((key) => el("input", { type: "number", name: key, min: 0, "aria-label": key === "min" ? "Lowest price" : "Highest price", placeholder: key === "min" ? "from" : "to", value: query.get(key) ?? "" }))))),
        filters.options.map((/** @type {any} */ o) => el("fieldset", {}, el("legend", {}, o.name), o.values.map((/** @type {string} */ v) => {
          const key = `${o.name}:${v}`;
          return el("label", { className: "check" }, el("input", { type: "checkbox", checked: chosen.has(key), onchange: (/** @type {any} */ e) => change((q) => {
            if (e.target.checked) chosen.add(key);
            else chosen.delete(key);
            q.delete("attribute");
            for (const a of chosen) q.append("attribute", a);
          }) }), ` ${v}`);
        }))),
        toggle("in_stock", "In stock"), toggle("sale", "On sale"), toggle("new", "New"),
        query.size ? el("p", {}, el("a", { href: "/shop" }, "Clear all")) : null),
      el("div", {},
        el("div", { className: "title" }, el("p", { role: "status", className: "muted" }, plural(list.total, "product")),
          select("sort", [["", "Featured"], ["low", "Price, low to high"], ["high", "Price, high to low"], ["rating", "Best rated"], ["newest", "Newest"]], query.get("sort"), { "aria-label": "Sort by", onchange: (/** @type {any} */ e) => set("sort", e.target.value) })),
        list.items.length ? grid(list.items) : el("p", {}, "Nothing matches. Try fewer filters."),
        pages(list, (n) => { const q = new URLSearchParams(query); q.set("page", String(n)); return `/shop?${q}`; }))));
}

/** @param {number} id @param {URLSearchParams} query */
export async function product(id, query) {
  const [p, reviews, wishlist] = await Promise.all([api("GET", `/products/${id}`), api("GET", `/products/${id}/reviews?per_page=20&page=${query.get("reviews") ?? 1}`), me.user ? api("GET", "/wishlist") : []]);
  const related = (await api("GET", `/products?category=${p.category_id}&per_page=5`)).items.filter((/** @type {Card} */ x) => x.id !== id).slice(0, 4);
  /** @type {any} */
  let chosen = p.variants.find((/** @type {any} */ v) => v.available > 0) ?? p.variants[0];

  const main = picture(p.images[0]?.photo, p.images[0]?.alt || p.name);
  main.loading = "eager";
  const thumbs = p.images.length > 1 ? el("div", { className: "thumbs" }, p.images.map((/** @type {any} */ i, /** @type {number} */ n) => el("button", { className: "plain", "aria-label": `Photo ${n + 1}`, onclick: () => ((main.src = `/photos/${i.photo}`), (main.alt = i.alt || p.name)) }, picture(i.photo)))) : null;

  const buy = el("div");
  const names = [...new Set(p.variants.flatMap((/** @type {any} */ v) => Object.keys(v.attributes)))];
  const draw = () => {
    const quantity = select("quantity", Array.from({ length: Math.min(10, Math.max(0, chosen.available)) }, (_, i) => [i + 1, String(i + 1)]));
    buy.replaceChildren(price(chosen),
      ...names.map((name) => {
        const values = [...new Set(p.variants.map((/** @type {any} */ v) => v.attributes[name]).filter(Boolean))];
        return el("fieldset", { className: "options" }, el("legend", {}, name), values.map((value) => {
          // The variant with this value that agrees with the other choices, if there is one.
          const others = names.filter((n) => n !== name);
          const fit = p.variants.find((/** @type {any} */ v) => v.attributes[name] === value && others.every((n) => v.attributes[n] === chosen.attributes[n])) ?? p.variants.find((/** @type {any} */ v) => v.attributes[name] === value);
          return el("label", { className: fit.available > 0 ? "" : "gone" }, el("input", { type: "radio", name: `option-${name}`, checked: chosen.attributes[name] === value, onchange: () => { chosen = fit; draw(); buy.querySelector(`input[name="option-${name}"]:checked`)?.focus(); } }), el("span", {}, value));
        }));
      }),
      chosen.available > 0
        ? el("div", {}, chosen.available <= 3 ? el("p", { className: "few" }, `Only ${chosen.available} left`) : el("p", { className: "good" }, "In stock"), form("Add to bag", () => add(chosen.id, Number(quantity.value)), field("Quantity", quantity)))
        : el("p", { className: "error" }, "Sold out"));
  };
  draw();
  let wished = wishlist.some((/** @type {any} */ w) => w.id === id);
  const heart = el("button", { className: "quiet", "aria-pressed": String(wished), onclick: attempt(async () => {
    if (!me.user) return go(`/sign-in?next=/product/${id}`);
    wished = !wished;
    await wish(id, wished);
    heart.textContent = wished ? "♥ On your wishlist" : "♡ Add to wishlist";
    heart.setAttribute("aria-pressed", String(wished));
  }) }, wished ? "♥ On your wishlist" : "♡ Add to wishlist");
  const delivery = el("p", { role: "status" });
  return el("div", { className: "wide" },
    el("div", { className: "product" }, el("div", {}, main, thumbs),
      el("div", {}, el("p", { className: "category" }, el("a", { href: `/shop?category=${p.category_id}` }, p.category)), el("h1", {}, p.name), stars(p.stars, p.reviews) ?? el("p", { className: "muted" }, "No reviews yet"), buy, el("p", {}, heart),
        el("p", {}, p.description),
        p.specifications.length ? el("table", { className: "specs" }, el("tbody", {}, p.specifications.map((/** @type {any} */ x) => el("tr", {}, el("th", { scope: "row" }, x.name), el("td", {}, x.value))))) : null,
        form("Check delivery", async ({ pin }) => {
          const d = await api("GET", `/delivery/${encodeURIComponent(pin)}`);
          delivery.textContent = d.delivers ? `We deliver to ${pin}. ${d.shipping_fee ? `Shipping costs ${money(d.shipping_fee)}, and is free from ${money(d.free_shipping_from)}.` : "Shipping is free."} Returns within ${d.return_days} days.` : `We don't deliver to ${pin} yet.`;
        }, field("PIN code", el("input", { name: "pin", inputMode: "numeric", autocomplete: "postal-code", required: true, maxLength: 6 }))), delivery)),
    el("section", { className: "reviews" }, el("h2", {}, "Reviews"),
      reviews.mine ? el("p", { className: "note" }, { waiting: "Thank you. Your review appears once we have checked it.", published: "Your review is published.", hidden: "Your review is not shown." }[/** @type {"waiting"} */ (reviews.mine.status)]) : null,
      reviews.may_review ? el("details", {}, el("summary", {}, reviews.mine ? "Change your review" : "Write a review"),
        form("Save review", async (d) => {
          await api("PUT", `/products/${id}/review`, { stars: Number(d.stars), text: d.text });
          notice("Thank you for your review.");
          reload();
        }, field("Stars", select("stars", [5, 4, 3, 2, 1].map((n) => [n, String(n)]), reviews.mine?.stars ?? 5)), field("Your review (optional)", el("textarea", { name: "text", maxLength: 2000, value: reviews.mine?.text ?? "" })))) : null,
      reviews.items.length ? reviews.items.map((/** @type {any} */ r) => el("article", {}, stars(r.stars), el("p", {}, r.text), el("p", { className: "muted" }, `${r.name}, ${date(r.written_at)}. Bought here.`))) : el("p", { className: "muted" }, "Only people who received this product can review it."),
      pages(reviews, (n) => `/product/${id}?reviews=${n}`)),
    related.length ? el("section", {}, el("h2", {}, `More in ${p.category}`), grid(related)) : null);
}

export async function wishlist() {
  const list = await api("GET", "/wishlist");
  return page("Your wishlist", list.length ? el("div", { className: "grid" }, list.map((/** @type {any} */ p) => {
    const node = card({ ...p, created_at: "", alt: "", variants: 1, stars: null, reviews: 0, available: p.active ? p.available : 0, price: p.price ?? 0 });
    node.append(el("button", { className: "plain", onclick: attempt(async () => { await wish(p.id, false); reload(); }) }, "Remove"));
    return node;
  })) : el("p", {}, "Nothing here yet. Use “Add to wishlist” on a product's page."));
}
