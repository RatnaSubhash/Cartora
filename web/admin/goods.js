import { categoryOptions } from "../shop.js";
import { api, attempt, checkbox, date, el, field, form, go, input, may, moment, money, notice, picture, plural, reload, select } from "../ui.js";
import { amount, download, editor, finder, line, lines, more, paise, table, whole } from "./parts.js";

/** @param {Record<string, string>} a */
const options = (a) => Object.entries(a).map(([k, v]) => `${k}: ${v}`).join(", ");

// ---- products ---------------------------------------------------------------------------------------
/** @param {URLSearchParams} query */
export async function products(query) {
  const list = await api("GET", `/admin/products?${query}`);
  const file = el("input", { type: "file", accept: ".csv,text/csv", hidden: true, onchange: attempt(async () => {
    const [chosen] = file.files;
    file.value = "";
    if (!chosen) return;
    const { added, changed } = await api("POST", "/admin/products/import", new Blob([await chosen.text()], { type: "text/csv" }));
    notice(`${plural(added, "product")} added, ${changed} changed.`);
    reload();
  }) });
  return [el("div", { className: "title" }, el("h1", {}, "Products"), el("a", { className: "button", href: "/admin/products/new" }, "Add a product")),
    el("div", { className: "tools" }, finder(query, "/admin/products", "Find a product"), download("/admin/products/export", "Export"), el("button", { className: "quiet", onclick: () => file.click() }, "Import"), file),
    table("Products", list.items, [["Product", (p) => el("a", { href: `/admin/products/${p.id}` }, p.name)], ["Category", (p) => p.category], ["Price", (p) => (p.price === null ? "" : `${p.variants > 1 ? "from " : ""}${money(p.price)}`), "number"], ["Variants", (p) => p.variants, "number"], ["Free stock", (p) => p.available ?? 0, "number"], ["", (p) => [p.active ? "" : el("span", { className: "status" }, "Hidden"), p.featured ? el("span", { className: "status" }, "Home page") : ""]]]), more(query, "/admin/products", list)];
}

/** @param {number | null} id */
export async function product(id) {
  const [p, categories, taxes] = await Promise.all([id ? api("GET", `/admin/products/${id}`) : null, api("GET", "/categories"), api("GET", "/tax-rules")]);
  /** @type {{ photo: string, alt: string }[]} */
  let images = p?.images ?? [];
  const photos = el("div", { className: "photo-list" });
  const drawPhotos = () => photos.replaceChildren(...images.map((image, i) => el("div", {}, picture(image.photo), el("input", { value: image.alt, placeholder: "What it shows", "aria-label": `Description of photo ${i + 1}`, maxLength: 200, oninput: (/** @type {any} */ e) => (image.alt = e.target.value) }),
    i ? el("button", { className: "plain", type: "button", onclick: () => { images.unshift(...images.splice(i, 1)); drawPhotos(); } }, "Show first") : el("span", { className: "muted" }, "Main photo"), " ", el("button", { className: "plain", type: "button", onclick: () => { images.splice(i, 1); drawPhotos(); } }, "Remove"))));
  drawPhotos();
  const upload = el("input", { type: "file", accept: "image/jpeg,image/png,image/webp", multiple: true, onchange: attempt(async () => {
    for (const f of upload.files) images.push({ photo: (await api("POST", "/admin/photos", f)).photo, alt: "" });
    upload.value = "";
    drawPhotos();
  }) });

  const locked = !may("prices");
  const variants = el("tbody");
  /** @param {any} [v] */
  const addVariant = (v) => {
    const cell = (/** @type {string} */ label, /** @type {string} */ key, /** @type {any} */ value, /** @type {Record<string, any>} */ props = {}) => el("td", {}, el("input", { "aria-label": label, value, "data-key": key, ...props }));
    const row = el("tr", { "data-id": v?.id ?? "" }, cell("SKU", "sku", v?.sku ?? "", { required: true, maxLength: 60 }), cell("Options", "attributes", v ? Object.entries(v.attributes).map(([k, x]) => `${k}=${x}`).join("; ") : "", { placeholder: "Size=M; Colour=Red" }),
      cell("Price", "price", v ? v.price / 100 : "", { type: "number", min: 10, step: "0.01", required: true, disabled: locked }), cell("Price before the discount", "list_price", v?.list_price ? v.list_price / 100 : "", { type: "number", min: 10, step: "0.01", disabled: locked }),
      v ? el("td", {}, `${v.available} free`) : cell("First stock", "stock", 0, { type: "number", min: 0, step: 1 }), el("td", {}, el("label", { className: "check" }, el("input", { type: "checkbox", checked: v?.active ?? true, "data-key": "active" }), " For sale")), el("td", {}, v ? "" : el("button", { className: "plain", type: "button", onclick: () => row.remove() }, "Remove")));
    variants.append(row);
  };
  if (p) p.variants.forEach(addVariant);
  else addVariant();
  const readVariants = () => [...variants.children].map((/** @type {any} */ row) => {
    const get = (/** @type {string} */ key) => row.querySelector(`[data-key="${key}"]`);
    const pairs = get("attributes").value.split(";").map((/** @type {string} */ x) => x.trim()).filter(Boolean).map((/** @type {string} */ x) => x.split("=").map((y) => y.trim()));
    if (pairs.some((/** @type {string[]} */ x) => x.length !== 2 || !x[0] || !x[1])) throw new Error("Write options like Size=M; Colour=Red.");
    return { ...(row.dataset.id ? { id: Number(row.dataset.id) } : { stock: Number(get("stock").value) }), sku: get("sku").value.trim(), attributes: Object.fromEntries(pairs), price: paise(get("price").value), list_price: paise(get("list_price").value), active: get("active").checked };
  });

  return [el("h1", {}, p ? p.name : "Add a product"), form("Save", async (d) => {
    const body = {
      name: d.name, category_id: Number(d.category_id), description: d.description, hsn: d.hsn, tax_rule_id: Number(d.tax_rule_id), active: "active" in d, featured: "featured" in d, images, variants: readVariants(),
      specifications: d.specifications.split("\n").map((/** @type {string} */ l) => l.trim()).filter(Boolean).map((/** @type {string} */ l) => { const i = l.indexOf(":"); if (i < 1) throw new Error("Write each detail like Material: Cotton."); return { name: l.slice(0, i).trim(), value: l.slice(i + 1).trim() }; }),
    };
    if (p) await api("PUT", `/products/${id}`, { version: p.version, product: body });
    else await api("POST", "/products", body);
    notice(`${d.name} is saved.`);
    go("/admin/products");
  }, line("Name", "name", p?.name, { maxLength: 150 }), el("div", { className: "row" }, field("Category", select("category_id", [["", "Choose"], ...categoryOptions(categories)], p?.category_id, { required: true })), line("HSN code", "hsn", p?.hsn, { inputMode: "numeric", maxLength: 8 }), field("GST", select("tax_rule_id", taxes.map((/** @type {any} */ t) => [t.id, `${t.percent}%`]), p?.tax_rule_id ?? taxes.find((/** @type {any} */ t) => t.percent === 18)?.id))),
  lines("Description", "description", p?.description, { maxLength: 5000 }), lines("Details", "specifications", p?.specifications.map((/** @type {any} */ x) => `${x.name}: ${x.value}`).join("\n"), { required: false }, "One on each line, like Material: Cotton"),
  el("h2", {}, "Photos"), photos, field("Add photos", upload), el("h2", {}, "Variants"), el("p", { className: "muted" }, locked ? "Your role can't change prices." : "Prices include GST."),
  el("div", { className: "scroll" }, el("table", { className: "inputs" }, el("thead", {}, el("tr", {}, ["SKU", "Options", "Price ₹", "Before ₹", "Stock", "", ""].map((h) => el("th", {}, h)))), variants)), locked ? null : el("p", {}, el("button", { className: "quiet", type: "button", onclick: () => addVariant() }, "Add a variant")),
  checkbox("active", "Show in the shop", p?.active ?? true), checkbox("featured", "Show on the home page", p?.featured))];
}

export async function categories() {
  const list = await api("GET", "/categories");
  /** @param {any} [c] */
  const edit = (c) => editor(c ? `Change ${c.name}` : "Add a category", [line("Name", "name", c?.name, { maxLength: 60 }), field("Inside", select("parent_id", [["", "Nothing (a main category)"], ...categoryOptions(list)], c?.parent_id)), whole("Position", "position", c?.position ?? 0)],
    (d) => api(c ? "PUT" : "POST", `/categories${c ? `/${c.id}` : ""}`, { name: d.name, parent_id: Number(d.parent_id) || null, position: Number(d.position) }));
  return [el("div", { className: "title" }, el("h1", {}, "Categories"), el("button", { onclick: () => edit() }, "Add a category")),
    table("Categories", categoryOptions(list), [["Category", ([, name]) => name], ["", ([id]) => [el("button", { className: "plain", onclick: () => edit(list.find((/** @type {any} */ c) => c.id === id)) }, "Change"), " ", el("button", { className: "plain", onclick: attempt(async () => { await api("DELETE", `/categories/${id}`); reload(); }) }, "Remove")]]])];
}

// ---- stock ------------------------------------------------------------------------------------------
/** @param {URLSearchParams} query */
export async function stock(query) {
  const list = await api("GET", `/admin/inventory?${query}`);
  /** @param {any} v */
  const change = (v) => editor(`Stock of ${v.name}`, [el("p", {}, `${options(v.attributes)} ${v.sku}: ${v.on_hand} in stock, ${v.reserved} kept for orders.`), field("Add or take away", input("change", { type: "number", step: 1, value: 0 }), "Use a minus to take away"), line("Why?", "note", "", { placeholder: "New delivery" }), whole("Warn when this few are left", "low_at", v.low_at)],
    (d) => api("POST", `/admin/inventory/${v.id}`, { change: Number(d.change), note: d.note, low_at: Number(d.low_at) }));
  const low = query.get("low") === "1";
  return [el("h1", {}, "Stock"), el("div", { className: "tools" }, finder(query, "/admin/inventory", "Find a product or SKU"), el("a", { className: "button quiet", href: low ? "/admin/inventory" : "/admin/inventory?low=1" }, low ? "Show all" : "Only low stock")),
    table("Stock", list.items, [["Product", (v) => [v.name, v.active ? "" : el("span", { className: "muted" }, " (hidden)"), el("br"), el("span", { className: "muted" }, options(v.attributes))]], ["SKU", (v) => v.sku], ["In stock", (v) => v.on_hand, "number"], ["For orders", (v) => v.reserved, "number"], ["Free", (v) => [v.available, v.available <= v.low_at ? el("span", { className: "status warn" }, "Low") : ""], "number"],
      ["", (v) => [el("button", { className: "plain", onclick: () => change(v) }, "Change"), " ", el("a", { href: `/admin/inventory/${v.id}` }, "History")]]]), more(query, "/admin/inventory", list)];
}
/** @param {number} id @param {URLSearchParams} query */
export async function movements(id, query) {
  const list = await api("GET", `/admin/inventory/${id}/movements?${query}`);
  /** @type {Record<string, string>} */
  const KIND = { received: "Received", adjusted: "Corrected", reserved: "Kept for an order", released: "Let go", sold: "Sold", returned: "Came back" };
  return [el("h1", {}, "Stock history"), table("Stock history", list.items, [["When", (m) => moment(m.at)], ["What", (m) => KIND[m.kind]], ["Change", (m) => (m.quantity > 0 ? `+${m.quantity}` : m.quantity), "number"], ["In stock", (m) => m.on_hand, "number"], ["For orders", (m) => m.reserved, "number"], ["Order", (m) => m.order_number], ["Who", (m) => m.user_name ?? "System"], ["Note", (m) => m.note]]), more(query, `/admin/inventory/${id}`, list)];
}

// ---- coupons ----------------------------------------------------------------------------------------
/** @param {URLSearchParams} query */
export async function coupons(query) {
  const list = await api("GET", `/admin/coupons?${query}`);
  const local = (/** @type {string} */ time) => { const d = new Date(time); return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16); };
  /** @param {any} [c] */
  const edit = (c) => editor(c ? `Change ${c.code}` : "Add a coupon", [line("Code", "code", c?.code, { maxLength: 30 }), el("div", { className: "row two" }, whole("Percent off", "percent", c?.percent, { min: 1, max: 100, required: false }), amount("Or amount off", "amount", c?.amount, false)), el("div", { className: "row two" }, amount("At most", "max_discount", c?.max_discount, false), amount("From products worth", "min_subtotal", c?.min_subtotal ?? 0)),
    el("div", { className: "row two" }, field("Starts", input("starts_at", { type: "datetime-local", value: local(c?.starts_at ?? new Date().toISOString()) })), field("Ends", input("ends_at", { type: "datetime-local", value: local(c?.ends_at ?? new Date(Date.now() + 30 * 86_400_000).toISOString()) }))), el("div", { className: "row two" }, whole("Uses in total", "usage_limit", c?.usage_limit, { min: 1, required: false }), whole("Uses per customer", "per_customer", c?.per_customer ?? 1, { min: 1 })), checkbox("active", "Can be used", c?.active ?? true)],
  (d) => api(c ? "PUT" : "POST", `/admin/coupons${c ? `/${c.id}` : ""}`, { code: d.code, percent: d.percent ? Number(d.percent) : null, amount: paise(d.amount), max_discount: paise(d.max_discount), min_subtotal: paise(d.min_subtotal), starts_at: new Date(d.starts_at).toISOString(), ends_at: new Date(d.ends_at).toISOString(), usage_limit: d.usage_limit ? Number(d.usage_limit) : null, per_customer: Number(d.per_customer), active: "active" in d }));
  return [el("div", { className: "title" }, el("h1", {}, "Coupons"), el("button", { onclick: () => edit() }, "Add a coupon")),
    table("Coupons", list.items, [["Code", (c) => el("b", {}, c.code)], ["Discount", (c) => `${c.percent ? `${c.percent}%` : money(c.amount)}${c.max_discount ? `, up to ${money(c.max_discount)}` : ""}`], ["Valid", (c) => `${date(c.starts_at)} to ${date(c.ends_at)}`], ["Used", (c) => `${c.used}${c.usage_limit ? ` of ${c.usage_limit}` : ""}`, "number"], ["", (c) => (!c.active ? "Off" : Date.parse(c.ends_at) < Date.now() ? "Expired" : "")], ["", (c) => el("button", { className: "plain", onclick: () => edit(c) }, "Change")]]), more(query, "/admin/coupons", list)];
}
