import { z } from "zod";
import { fromCsv, toCsv } from "../core/csv.ts";
import { type Routes, flag, paging, paise, text, toPage } from "../core/http.ts";
import { Problem } from "../core/problem.ts";
import { PHOTO_NAME, savePhoto } from "../core/storage.ts";
import type { Shop } from "../shop.ts";
import { audit } from "./audit.ts";
import type { User } from "./auth.ts";
import { moveStock } from "./inventory.ts";

const attributes = z.record(z.string().trim().min(1).max(30), z.string().trim().min(1).max(60)).refine((a) => Object.keys(a).length <= 5, "Use up to five options.");
const price = paise.min(1000, "Prices start at ₹10.");
const variant = z.strictObject({
  id: z.int().positive().optional(), sku: text(60), attributes, price, list_price: price.nullable(), active: z.boolean().default(true),
  stock: z.int().min(0).max(100_000).optional(), // for a new variant only
}).refine((v) => v.list_price === null || v.list_price > v.price, { path: ["list_price"], message: "The price before the discount must be higher than the price." });
export const ProductInput = z.strictObject({
  name: text(150), category_id: z.int().positive(), description: text(5000),
  specifications: z.array(z.strictObject({ name: text(60), value: text(300) })).max(40).default([]),
  hsn: z.string().trim().regex(/^\d{4}(\d{2}){0,2}$/, "An HSN code has 4, 6 or 8 digits."), tax_rule_id: z.int().positive(),
  active: z.boolean(), featured: z.boolean().default(false),
  images: z.array(z.strictObject({ photo: z.string().regex(PHOTO_NAME), alt: z.string().trim().max(200).default("") })).max(12).default([]),
  variants: z.array(variant).min(1, "Add at least one variant.").max(100),
}).refine((p) => !p.active || p.images.length > 0, { path: ["images"], message: "Add a photo before selling this." })
  .refine((p) => new Set(p.variants.map((v) => JSON.stringify(Object.entries(v.attributes).sort()))).size === p.variants.length, { path: ["variants"], message: "Two variants have the same options." });
type ProductInput = z.output<typeof ProductInput>;

export async function saveProduct(s: Shop, user: User | undefined, input: ProductInput, existing?: { id: number; version: number }): Promise<number> {
  return s.db.transaction(async () => {
    const { images, variants, ...fields } = input;
    if (!(await s.db.get("SELECT 1 FROM categories WHERE id = $1", input.category_id))) throw new Problem(400, "Choose a category.");
    if (!(await s.db.get("SELECT 1 FROM tax_rules WHERE id = $1", input.tax_rule_id))) throw new Problem(400, "Choose a tax rate.");
    let id: number;
    if (existing) {
      id = existing.id;
      const now = await s.db.get<{ version: number }>("SELECT version FROM products WHERE id = $1 FOR UPDATE", id);
      if (!now) throw new Problem(404, "Product not found.");
      if (now.version !== existing.version) throw new Problem(409, "Someone else changed this product in the meantime. Open it again.");
      await s.db.update("products", id, { ...fields, version: now.version + 1 });
    } else id = await s.db.insert("products", fields);

    await s.db.run("DELETE FROM product_images WHERE product_id = $1", id);
    for (const [position, image] of images.entries()) await s.db.insert("product_images", { product_id: id, ...image, position });

    const old = new Map((await s.db.all("SELECT id, price, list_price FROM product_variants WHERE product_id = $1", id)).map((v) => [v.id as number, v]));
    const prices: object[] = [];
    // Variants are never deleted, because orders point to them.
    await s.db.run("UPDATE product_variants SET active = false WHERE product_id = $1", id);
    for (const [position, { id: variantId, stock, ...v }] of variants.entries()) {
      const before = variantId === undefined ? undefined : old.get(variantId);
      if (variantId !== undefined && !before) throw new Problem(400, "This variant belongs to another product.");
      if (!before || before.price !== v.price || before.list_price !== v.list_price) {
        if (user && !user.permissions.includes("prices")) throw new Problem(403, "Your role doesn't allow changing prices.");
        prices.push({ sku: v.sku, from: before?.price ?? null, to: v.price });
      }
      const other = await s.db.get("SELECT 1 FROM product_variants WHERE sku = $1 AND id IS DISTINCT FROM $2", v.sku, variantId ?? null);
      if (other) throw new Problem(409, `The SKU ${v.sku} is already used.`);
      if (before) await s.db.update("product_variants", variantId!, { ...v, position });
      else {
        const added = await s.db.insert("product_variants", { product_id: id, ...v, position });
        await s.db.insert("inventory", { variant_id: added });
        if (stock) await moveStock(s, { variant: added, kind: "received", on_hand: stock, ...(user && { user }), note: "First stock" });
      }
    }
    await audit(s, user, existing ? "changed" : "added", "product", id, { name: input.name, active: input.active, ...(prices.length && { prices }) });
    return id;
  });
}

/** A category and everything below it. */
const FAMILY = "(WITH RECURSIVE family AS (SELECT id FROM categories WHERE id = $1 UNION SELECT c.id FROM categories c JOIN family f ON c.parent_id = f.id) SELECT id FROM family)";
const many = z.preprocess((v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]), z.array(z.string().max(100).regex(/^[^:]+:.+$/)).max(20));
const ListQuery = z.object({
  ...paging, q: z.string().trim().max(100).default(""), category: z.coerce.number().int().positive().optional(),
  min: z.coerce.number().int().min(0).optional(), max: z.coerce.number().int().min(0).optional(),
  attribute: many.describe("Such as Size:M. Repeat for more; several values of one option mean any of them"),
  in_stock: flag, sale: flag, new: flag, featured: flag, sort: z.enum(["featured", "low", "high", "rating", "newest"]).default("featured"),
});
const SORT = { featured: "featured DESC, id DESC", low: "price, id", high: "price DESC, id", rating: "stars DESC NULLS LAST, reviews DESC, id", newest: "created_at DESC, id DESC" };

async function listProducts(s: Shop, query: z.output<typeof ListQuery>) {
  const wanted = new Map<string, string[]>();
  for (const a of query.attribute) {
    const [name, value] = [a.slice(0, a.indexOf(":")), a.slice(a.indexOf(":") + 1)];
    wanted.set(name, [...(wanted.get(name) ?? []), value]);
  }
  const values: unknown[] = [];
  const v = (value: unknown) => `$${values.push(value)}`;
  const where = ["p.active", "p.variants > 0"];
  if (query.category) where.push(`p.category_id IN ${FAMILY.replace("$1", v(query.category))}`);
  if (query.q) {
    // Whole words by meaning ("watches" finds "watch"), and parts of names while typing.
    const q = v(query.q);
    where.push(`(p.search @@ websearch_to_tsquery('english', ${q}) OR strpos(lower(p.name), lower(${q})) > 0 OR strpos(lower(c.name), lower(${q})) > 0
      OR EXISTS (SELECT 1 FROM product_variants x WHERE x.product_id = p.id AND x.active AND lower(x.sku) = lower(${q})))`);
  }
  if (query.in_stock) where.push("EXISTS (SELECT 1 FROM product_variants x JOIN inventory n ON n.variant_id = x.id WHERE x.product_id = p.id AND x.active AND n.on_hand > n.reserved)");
  if (query.sale) where.push("p.list_price IS NOT NULL");
  if (query.new) where.push("p.created_at > now() - interval '30 days'");
  if (query.featured) where.push("p.featured");
  const variant = ["x.product_id = p.id", "x.active"];
  if (query.min !== undefined) variant.push(`x.price >= ${v(query.min)}`);
  if (query.max !== undefined) variant.push(`x.price <= ${v(query.max)}`);
  for (const [name, options] of wanted) variant.push(`(${options.map((o) => `x.attributes @> ${v(JSON.stringify({ [name]: o }))}::jsonb`).join(" OR ")})`);
  if (variant.length > 2) where.push(`EXISTS (SELECT 1 FROM product_variants x WHERE ${variant.join(" AND ")})`);
  // Stock and photos are only looked up for the products on this page.
  const rows = await s.db.all(
    `WITH matching AS MATERIALIZED (SELECT p.id, p.price, p.featured, p.created_at, p.stars, p.reviews FROM products p JOIN categories c ON c.id = p.category_id WHERE ${where.join(" AND ")}),
       shown AS (SELECT id, (SELECT count(*) FROM matching) AS full_count, row_number() OVER (ORDER BY ${SORT[query.sort]}) AS place FROM matching ORDER BY place LIMIT ${v(query.per_page)} OFFSET ${v((query.page - 1) * query.per_page)})
     SELECT p.id, p.name, p.category_id, c.name AS category, p.created_at, p.price, p.list_price, p.variants, p.stars, p.reviews, i.photo, coalesce(i.alt, '') AS alt, shown.full_count,
       (SELECT sum(n.on_hand - n.reserved)::int FROM product_variants x JOIN inventory n ON n.variant_id = x.id WHERE x.product_id = p.id AND x.active) AS available
     FROM shown JOIN products p ON p.id = shown.id JOIN categories c ON c.id = p.category_id
     LEFT JOIN LATERAL (SELECT photo, alt FROM product_images WHERE product_id = p.id ORDER BY position LIMIT 1) i ON true
     ORDER BY shown.place`, ...values);
  return toPage(rows, query);
}

export const listCategories = (s: Shop) => s.cache.remember("catalogue", "categories", 300, () =>
  s.db.all(`SELECT c.id, c.parent_id, c.name, c.position,
      (SELECT i.photo FROM products p JOIN product_images i ON i.product_id = p.id WHERE p.active AND p.category_id IN ${FAMILY.replace("$1", "c.id")} ORDER BY p.featured DESC, p.id, i.position LIMIT 1) AS photo
    FROM categories c ORDER BY c.position, c.name`));

/** Includes hidden parts only for staff. */
async function productDetails(s: Shop, id: number, everything = false) {
  const product = await s.db.get(
    `SELECT p.id, p.name, p.category_id, c.name AS category, p.description, p.specifications, p.hsn, p.tax_rule_id, t.percent AS tax_percent, p.active, p.featured, p.version, p.created_at, p.stars, p.reviews
     FROM products p JOIN categories c ON c.id = p.category_id JOIN tax_rules t ON t.id = p.tax_rule_id WHERE p.id = $1 AND (p.active OR $2::boolean)`, id, everything);
  if (!product) throw new Problem(404, "This product is not for sale.");
  const [images, variants] = [
    await s.db.all("SELECT photo, alt FROM product_images WHERE product_id = $1 ORDER BY position", id),
    await s.db.all(
      `SELECT v.id, v.sku, v.attributes, v.price, v.list_price, v.active, n.on_hand - n.reserved AS available FROM product_variants v JOIN inventory n ON n.variant_id = v.id
       WHERE v.product_id = $1 AND (v.active OR $2::boolean) ORDER BY v.position, v.id`, id, everything),
  ];
  return { ...product, images, variants };
}

// ---- files for spreadsheets -------------------------------------------------------------------------
const COLUMNS = ["product", "category", "description", "hsn", "gst_percent", "active", "featured", "photos", "sku", "options", "price", "list_price", "stock"];
async function exportProducts(s: Shop): Promise<string> {
  const rows = await s.db.all(
    `WITH RECURSIVE path AS (SELECT id, name FROM categories WHERE parent_id IS NULL UNION ALL SELECT c.id, path.name || ' > ' || c.name FROM categories c JOIN path ON c.parent_id = path.id)
     SELECT p.name AS product, path.name AS category, p.description, p.hsn, t.percent AS gst_percent, p.active, p.featured,
       (SELECT string_agg(photo, '; ' ORDER BY position) FROM product_images WHERE product_id = p.id) AS photos, v.sku, v.attributes, v.price, v.list_price, n.on_hand AS stock
     FROM products p JOIN path ON path.id = p.category_id JOIN tax_rules t ON t.id = p.tax_rule_id JOIN product_variants v ON v.product_id = p.id JOIN inventory n ON n.variant_id = v.id
     WHERE v.active ORDER BY p.id, v.position, v.id`);
  return toCsv(COLUMNS, rows.map((r) => ({
    ...r, active: r.active ? "yes" : "no", featured: r.featured ? "yes" : "no", price: r.price / 100, list_price: r.list_price === null ? "" : r.list_price / 100,
    options: Object.entries(r.attributes).map(([k, v]) => `${k}=${v}`).join("; "),
  })));
}
/** All or nothing. Lines with the same product name are variants of one product. Known SKUs are changed; their stock is left alone. */
async function importProducts(s: Shop, user: User, file: string) {
  const lines = fromCsv(file).map((line, i) => ({ line, row: i + 2 }));
  if (!lines.length) throw new Problem(400, "The file has no products.");
  if (lines.length > 5000) throw new Problem(400, "Import up to 5,000 lines at a time.");
  const missing = COLUMNS.filter((c) => !(c in lines[0]!.line));
  if (missing.length) throw new Problem(400, `The file has no column “${missing[0]}”.`);
  const split = (value: string) => value.split(";").map((x) => x.trim()).filter(Boolean);
  const paiseOf = (value: string) => (value === "" ? null : Math.round(Number(value) * 100));
  const problems: string[] = [];
  const count = { added: 0, changed: 0 };
  await s.db.transaction(async () => {
    const taxes = new Map((await s.db.all("SELECT id, percent FROM tax_rules")).map((t) => [Number(t.percent), t.id as number]));
    for (const group of Map.groupBy(lines, ({ line }) => line.product!).values()) {
      const { line: first, row } = group[0]!;
      try {
        let category: number | null = null;
        for (const name of first.category!.split(">").map((x) => x.trim()).filter(Boolean)) {
          category = (await s.db.get<{ id: number }>("SELECT id FROM categories WHERE name = $1 AND parent_id IS NOT DISTINCT FROM $2::bigint", name, category))?.id
            ?? (await s.db.insert("categories", { name, parent_id: category }));
        }
        const known = await s.db.all("SELECT v.id, v.sku, v.product_id, p.version, p.specifications FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.sku IN (SELECT jsonb_array_elements_text($1::jsonb))", JSON.stringify(group.map((g) => g.line.sku)));
        if (new Set(known.map((k) => k.product_id)).size > 1) throw new Problem(400, "these SKUs belong to different products.");
        const input = ProductInput.parse({
          name: first.product, category_id: category ?? 0, description: first.description, hsn: first.hsn, tax_rule_id: taxes.get(Number(first.gst_percent)) ?? 0,
          active: first.active === "yes", featured: first.featured === "yes", images: split(first.photos!).map((photo) => ({ photo })), specifications: known[0]?.specifications ?? [],
          variants: group.map(({ line }) => ({
            id: known.find((k) => k.sku === line.sku)?.id, sku: line.sku, price: paiseOf(line.price!), list_price: paiseOf(line.list_price!), stock: Number(line.stock || 0),
            attributes: Object.fromEntries(split(line.options!).map((o) => o.split("=").map((x) => x.trim()))),
          })),
        });
        await saveProduct(s, user, input, known[0] && { id: known[0].product_id, version: known[0].version });
        count[known.length ? "changed" : "added"]++;
      } catch (error) {
        if (error instanceof Problem) problems.push(`Line ${row}: ${error.message}`);
        else if (error instanceof z.ZodError) problems.push(`Line ${row}: ${error.issues[0]!.path.join(" ")}: ${error.issues[0]!.message}`);
        else throw error;
        if (error instanceof Problem && error.status === 403) throw error;
      }
    }
    if (problems.length) throw new Problem(400, `Nothing was imported. ${problems.slice(0, 5).join(" ")}${problems.length > 5 ? ` And ${problems.length - 5} more.` : ""}`);
  });
  return count;
}

export function catalogueRoutes(s: Shop, routes: Routes) {
  const changed = () => s.cache.clear("catalogue");
  routes.in("Products");
  routes.get("/products", { summary: "Browse, search, filter and sort", access: "anyone", query: ListQuery }, async ({ query }) =>
    s.cache.remember("catalogue", JSON.stringify(query), 30, () => listProducts(s, query)));
  routes.get("/products/filters", { summary: "Options and prices to filter by", access: "anyone", query: z.object({ category: z.coerce.number().int().positive().optional() }) }, async ({ query }) =>
    s.cache.remember("catalogue", `filters:${query.category ?? ""}`, 300, async () => ({
      options: await s.db.all(
        `SELECT a.key AS name, jsonb_agg(DISTINCT a.value) AS values FROM product_variants v JOIN products p ON p.id = v.product_id, jsonb_each_text(v.attributes) a
         WHERE v.active AND p.active AND ($1::bigint IS NULL OR p.category_id IN ${FAMILY.replace("$1", "$1::bigint")}) GROUP BY a.key ORDER BY a.key`, query.category ?? null),
    })));
  routes.get("/products/:id", { summary: "One product with its photos and variants", access: "anyone" }, async ({ id }) => productDetails(s, id));
  routes.post("/products", { summary: "Add a product", access: "products", body: ProductInput, status: 201 }, async ({ user, body }) => {
    const id = await saveProduct(s, user, body);
    await changed();
    return { id };
  });
  routes.put("/products/:id", { summary: "Change a product", access: "products", body: z.strictObject({ version: z.int(), product: ProductInput }) }, async ({ user, id, body }) => {
    await saveProduct(s, user, body.product, { id, version: body.version });
    await changed();
  });
  routes.delete("/products/:id", { summary: "Take a product out of the shop. Old orders keep it", access: "products" }, async ({ user, id }) => {
    await s.db.transaction(async () => {
      if (!(await s.db.run("UPDATE products SET active = false, version = version + 1 WHERE id = $1", id))) throw new Problem(404, "Product not found.");
      await audit(s, user, "took out of the shop", "product", id);
    });
    await changed();
  });
  routes.get("/admin/products", { summary: "All products, hidden ones too", access: "products", query: z.object({ ...paging, q: z.string().trim().max(100).default("") }) }, async ({ query }) =>
    toPage(await s.db.all(
      `SELECT p.id, p.name, c.name AS category, p.active, p.featured, count(*) OVER () AS full_count,
         (SELECT min(price) FROM product_variants WHERE product_id = p.id AND active) AS price, (SELECT count(*)::int FROM product_variants WHERE product_id = p.id AND active) AS variants,
         (SELECT sum(on_hand - reserved)::int FROM inventory n JOIN product_variants v ON v.id = n.variant_id WHERE v.product_id = p.id AND v.active) AS available
       FROM products p JOIN categories c ON c.id = p.category_id WHERE $1 = '' OR strpos(lower(p.name), lower($1)) > 0 ORDER BY p.id DESC LIMIT $2 OFFSET $3`,
      query.q, query.per_page, (query.page - 1) * query.per_page), query));
  routes.get("/admin/products/export", { summary: "All products as a spreadsheet", access: "products" }, async ({ res }) =>
    void res.attachment("products.csv").type("text/csv").send(await exportProducts(s)));
  routes.post("/admin/products/import", { summary: "Add and change products from a spreadsheet", access: "products", raw: "csv" }, async ({ user, body }) => {
    const count = await importProducts(s, user, String(body));
    await changed();
    return count;
  });
  routes.get("/admin/products/:id", { summary: "One product with everything, for editing", access: "products" }, async ({ id }) => productDetails(s, id, true));
  routes.post("/admin/photos", { summary: "Upload a photo", access: "products", raw: "image", status: 201 }, async ({ body }) => ({ photo: await savePhoto(s.storage, body) }));

  routes.in("Categories and taxes");
  const category = z.strictObject({ name: text(60), parent_id: z.int().positive().nullable(), position: z.int().min(0).max(10_000).default(0) });
  routes.get("/categories", { summary: "Categories and subcategories", access: "anyone" }, async () => listCategories(s));
  const saveCategory = async (user: User, body: z.output<typeof category>, id?: number) => {
    const saved = await s.db.transaction(async () => {
      if (body.parent_id !== null && !(await s.db.get("SELECT 1 FROM categories WHERE id = $1", body.parent_id))) throw new Problem(400, "There is no such category.");
      if (id && body.parent_id !== null && (await s.db.get(`SELECT 1 FROM categories WHERE id = $2 AND id IN ${FAMILY}`, id, body.parent_id))) throw new Problem(409, "A category can't be inside itself.");
      if (await s.db.get("SELECT 1 FROM categories WHERE name = $1 AND parent_id IS NOT DISTINCT FROM $2::bigint AND id IS DISTINCT FROM $3::bigint", body.name, body.parent_id, id ?? null)) throw new Problem(409, "This category already exists.");
      if (id && !(await s.db.update("categories", id, body))) throw new Problem(404, "Category not found.");
      const saved = id ?? (await s.db.insert("categories", body));
      await audit(s, user, id ? "changed" : "added", "category", saved, body);
      return saved;
    });
    await changed();
    return { id: saved };
  };
  routes.post("/categories", { summary: "Add a category", access: "products", body: category, status: 201 }, ({ user, body }) => saveCategory(user, body));
  routes.put("/categories/:id", { summary: "Change a category", access: "products", body: category }, ({ user, body, id }) => saveCategory(user, body, id));
  routes.delete("/categories/:id", { summary: "Remove an empty category", access: "products" }, async ({ user, id }) => {
    await s.db.transaction(async () => {
      if (await s.db.get("SELECT 1 FROM products WHERE category_id = $1 UNION ALL SELECT 1 FROM categories WHERE parent_id = $1", id)) throw new Problem(409, "This category still has products or subcategories.");
      if (!(await s.db.run("DELETE FROM categories WHERE id = $1", id))) throw new Problem(404, "Category not found.");
      await audit(s, user, "removed", "category", id);
    });
    await changed();
  });
  routes.get("/tax-rules", { summary: "GST rates", access: "any_staff" }, async () => s.db.all("SELECT id, name, percent FROM tax_rules ORDER BY percent"));
  routes.post("/tax-rules", { summary: "Add a GST rate", access: "prices", status: 201, body: z.strictObject({ name: text(60), percent: z.number().min(0).max(100) }) }, async ({ user, body }) =>
    s.db.transaction(async () => {
      if (await s.db.get("SELECT 1 FROM tax_rules WHERE name = $1", body.name)) throw new Problem(409, "This rate already exists.");
      const id = await s.db.insert("tax_rules", body);
      await audit(s, user, "added", "tax rule", id, body);
      return { id };
    }));
}
