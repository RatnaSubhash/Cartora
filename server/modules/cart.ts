import { z } from "zod";
import { type Routes, paging, paise, text, toPage } from "../core/http.ts";
import { Problem } from "../core/problem.ts";
import type { Shop } from "../shop.ts";
import { audit } from "./audit.ts";
import type { User } from "./auth.ts";
import { type Discount, bill } from "./pricing.ts";
import { settings } from "./settings.ts";

export const MOST = 10; // pieces of one variant in a bag
export interface CartLine {
  id: number; // of the bag's line; 0 for visitors
  variant_id: number;
  product_id: number;
  name: string;
  attributes: Record<string, string>;
  options: string;
  sku: string;
  hsn: string;
  category: string;
  photo: string | null;
  price: number;
  tax_percent: number;
  quantity: number;
  available: number;
  for_sale: boolean;
}
export const describe = (attributes: Record<string, string>) => Object.entries(attributes).map(([k, v]) => `${k}: ${v}`).join(", ");

const LINE = `v.id AS variant_id, p.id AS product_id, p.name, v.attributes, v.sku, p.hsn, c.name AS category, v.price, t.percent AS tax_percent,
  n.on_hand - n.reserved AS available, p.active AND v.active AS for_sale, (SELECT photo FROM product_images WHERE product_id = p.id ORDER BY position LIMIT 1) AS photo
  FROM product_variants v JOIN products p ON p.id = v.product_id JOIN categories c ON c.id = p.category_id JOIN tax_rules t ON t.id = p.tax_rule_id JOIN inventory n ON n.variant_id = v.id`;
export async function cartLines(s: Shop, userId: number): Promise<CartLine[]> {
  const rows = await s.db.all<CartLine>(
    `SELECT ci.id, ci.quantity, x.* FROM cart_items ci JOIN carts k ON k.id = ci.cart_id JOIN LATERAL (SELECT ${LINE} WHERE v.id = ci.variant_id) x ON true WHERE k.user_id = $1 ORDER BY ci.id`, userId);
  return rows.map((r) => ({ ...r, options: describe(r.attributes) }));
}
async function visitorLines(s: Shop, items: { variant_id: number; quantity: number }[]): Promise<CartLine[]> {
  const rows = await s.db.all<CartLine>(`SELECT 0 AS id, ${LINE} WHERE v.id IN (SELECT jsonb_array_elements_text($1::jsonb)::bigint)`, JSON.stringify(items.map((i) => i.variant_id)));
  return items.flatMap((i) => rows.filter((r) => r.variant_id === i.variant_id).map((r) => ({ ...r, quantity: i.quantity, options: describe(r.attributes) })));
}

// ---- coupons ----------------------------------------------------------------------------------------
export interface Coupon extends Discount {
  id: number;
  code: string;
}
/** Says why a coupon can't be used, instead of silently ignoring it. */
export async function usableCoupon(s: Shop, where: { id: number } | { code: string }, userId: number, subtotal: number, lock = false): Promise<Coupon> {
  const [column, value] = Object.entries(where)[0]!;
  const c = await s.db.get<Coupon & { active: boolean; early: boolean; late: boolean; min_subtotal: number; usage_limit: number | null; per_customer: number }>(
    `SELECT *, starts_at > now() AS early, ends_at <= now() AS late FROM coupons WHERE ${column} = $1 ${lock ? "FOR UPDATE" : ""}`, value);
  if (!c || !c.active || c.early) throw new Problem(400, "This coupon doesn't exist.", "coupon");
  if (c.late) throw new Problem(400, "This coupon has expired.", "coupon");
  if (subtotal < c.min_subtotal) throw new Problem(400, `This coupon works from ₹${(c.min_subtotal / 100).toLocaleString("en-IN")}.`, "coupon");
  const used = (await s.db.get<{ all_uses: number; mine: number }>(
    "SELECT count(*) AS all_uses, count(*) FILTER (WHERE user_id = $2) AS mine FROM orders WHERE coupon_id = $1 AND status NOT IN ('cancelled', 'expired')", c.id, userId))!;
  if (c.usage_limit !== null && used.all_uses >= c.usage_limit) throw new Problem(400, "This coupon has been used up.", "coupon");
  if (used.mine >= c.per_customer) throw new Problem(400, "You have already used this coupon.", "coupon");
  return c;
}

// ---- the bag ----------------------------------------------------------------------------------------
export function price(lines: CartLine[], coupon: Coupon | undefined, rules: Awaited<ReturnType<typeof settings>>) {
  const { items, ...totals } = bill(lines, coupon, rules);
  return { items, ...totals, free_shipping_from: rules.free_shipping_from };
}
/** What the customer sees: only what can really be bought counts towards the total. */
async function showCart(s: Shop, all: CartLine[], user?: User) {
  const rules = await settings(s);
  const lines = all.filter((l) => l.for_sale && l.available > 0).map((l) => ({ ...l, wanted: l.quantity, quantity: Math.min(l.quantity, l.available, MOST) }));
  let coupon: Coupon | undefined;
  let problem: string | undefined;
  if (user) {
    const saved = await s.db.get<{ coupon_id: number | null }>("SELECT coupon_id FROM carts WHERE user_id = $1", user.id);
    if (saved?.coupon_id) {
      try {
        coupon = await usableCoupon(s, { id: saved.coupon_id }, user.id, lines.reduce((sum, l) => sum + l.price * l.quantity, 0));
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        problem = error.message;
      }
    }
  }
  return {
    ...price(lines, coupon, rules), coupon: coupon?.code ?? null, coupon_problem: problem ?? null,
    unavailable: all.filter((l) => !l.for_sale || l.available <= 0).map(({ id, variant_id, name, options }) => ({ id, variant_id, name, options })),
  };
}
export async function openCart(s: Shop, userId: number): Promise<number> {
  await s.db.run("INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", userId);
  return (await s.db.get<{ id: number }>("SELECT id FROM carts WHERE user_id = $1 FOR UPDATE", userId))!.id;
}
export async function addToCart(s: Shop, userId: number, items: { variant_id: number; quantity: number }[]): Promise<void> {
  await s.db.transaction(async () => {
    const cart = await openCart(s, userId);
    for (const { variant_id, quantity } of items) {
      const [line] = await visitorLines(s, [{ variant_id, quantity }]);
      if (!line?.for_sale) continue;
      await s.db.run(
        `INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ($1, $2, $3) ON CONFLICT (cart_id, variant_id) DO UPDATE SET quantity = least(cart_items.quantity + $3, ${MOST})`, cart, variant_id, quantity);
    }
    const { n } = (await s.db.get<{ n: number }>("SELECT count(*) AS n FROM cart_items WHERE cart_id = $1", cart))!;
    if (n > 50) throw new Problem(409, "A bag holds up to 50 different products.");
  });
}

export function cartRoutes(s: Shop, routes: Routes) {
  const item = z.strictObject({ variant_id: z.int().positive(), quantity: z.int().min(1).max(MOST) });
  const items = z.array(item).max(50).refine((list) => new Set(list.map((i) => i.variant_id)).size === list.length, "List each product once.");
  const show = async (user: User) => showCart(s, await cartLines(s, user.id), user);

  routes.in("Bag");
  routes.get("/cart", { summary: "Your bag, with the current prices", access: "customer" }, ({ user }) => show(user));
  routes.post("/cart/quote", { summary: "Price a visitor's bag, which is kept in the browser", access: "anyone", body: z.strictObject({ items }) }, async ({ body }) => showCart(s, await visitorLines(s, body.items)));
  routes.post("/cart/items", { summary: "Add products", access: "customer", body: z.strictObject({ items: items.min(1) }) }, async ({ user, body }) => {
    await addToCart(s, user.id, body.items);
    return show(user);
  });
  routes.put("/cart/items/:id", { summary: "Change how many", access: "customer", body: z.strictObject({ quantity: z.int().min(1).max(MOST) }) }, async ({ user, id, body }) => {
    if (!(await s.db.run("UPDATE cart_items SET quantity = $3 WHERE id = $1 AND cart_id = (SELECT id FROM carts WHERE user_id = $2)", id, user.id, body.quantity))) throw new Problem(404, "This is no longer in your bag.");
    return show(user);
  });
  routes.delete("/cart/items/:id", { summary: "Remove a product", access: "customer" }, async ({ user, id }) => {
    await s.db.run("DELETE FROM cart_items WHERE id = $1 AND cart_id = (SELECT id FROM carts WHERE user_id = $2)", id, user.id);
    return show(user);
  });
  routes.put("/cart/coupon", { summary: "Use a coupon", access: "customer", strict: true, body: z.strictObject({ code: text(40).toUpperCase() }) }, async ({ user, body }) => {
    const lines = await cartLines(s, user.id);
    const coupon = await usableCoupon(s, { code: body.code }, user.id, lines.reduce((sum, l) => sum + l.price * l.quantity, 0));
    await s.db.run("UPDATE carts SET coupon_id = $2 WHERE user_id = $1", user.id, coupon.id);
    return show(user);
  });
  routes.delete("/cart/coupon", { summary: "Remove the coupon", access: "customer" }, async ({ user }) => {
    await s.db.run("UPDATE carts SET coupon_id = NULL WHERE user_id = $1", user.id);
    return show(user);
  });

  routes.in("Wishlist");
  routes.get("/wishlist", { summary: "Your wishlist", access: "customer" }, async ({ user }) =>
    s.db.all(
      `SELECT p.id, p.name, p.active, c.name AS category, (SELECT photo FROM product_images WHERE product_id = p.id ORDER BY position LIMIT 1) AS photo, x.price, x.list_price, coalesce(x.available, 0) AS available
       FROM wishlist_items w JOIN products p ON p.id = w.product_id JOIN categories c ON c.id = p.category_id
       LEFT JOIN LATERAL (SELECT min(v.price) AS price, (array_agg(v.list_price ORDER BY v.price))[1] AS list_price, sum(n.on_hand - n.reserved)::int AS available FROM product_variants v JOIN inventory n ON n.variant_id = v.id WHERE v.product_id = p.id AND v.active) x ON true
       WHERE w.user_id = $1 ORDER BY w.added_at DESC`, user.id));
  routes.put("/wishlist/:id", { summary: "Add a product to your wishlist", access: "customer" }, async ({ user, id }) => {
    if (!(await s.db.get("SELECT 1 FROM products WHERE id = $1 AND active", id))) throw new Problem(404, "This product is not for sale.");
    await s.db.run("INSERT INTO wishlist_items (user_id, product_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", user.id, id);
  });
  routes.delete("/wishlist/:id", { summary: "Remove it", access: "customer" }, async ({ user, id }) => void (await s.db.run("DELETE FROM wishlist_items WHERE user_id = $1 AND product_id = $2", user.id, id)));

  routes.in("Coupons");
  const coupon = z.strictObject({
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{3,30}$/, "Use 3 to 30 letters, digits and dashes."), percent: z.int().min(1).max(100).nullable(), amount: paise.min(100).nullable(),
    max_discount: paise.min(100).nullable().default(null), min_subtotal: paise.default(0), starts_at: z.iso.datetime({ offset: true }), ends_at: z.iso.datetime({ offset: true }),
    usage_limit: z.int().min(1).nullable().default(null), per_customer: z.int().min(1).max(1000).default(1), active: z.boolean().default(true),
  }).refine((c) => (c.percent === null) !== (c.amount === null), "Give either a percentage or an amount.").refine((c) => Date.parse(c.ends_at) > Date.parse(c.starts_at), "The coupon must end after it starts.");
  const save = (user: User, body: z.output<typeof coupon>, id?: number) => s.db.transaction(async () => {
    const { max_discount_percent } = await settings(s);
    if ((body.percent ?? 0) > max_discount_percent) throw new Problem(400, `Discounts can be up to ${max_discount_percent}%.`);
    if (await s.db.get("SELECT 1 FROM coupons WHERE code = $1 AND id IS DISTINCT FROM $2::bigint", body.code, id ?? null)) throw new Problem(409, "This code already exists.");
    if (id && !(await s.db.update("coupons", id, body))) throw new Problem(404, "Coupon not found.");
    const saved = id ?? (await s.db.insert("coupons", body));
    await audit(s, user, id ? "changed" : "added", "coupon", saved, body);
    return { id: saved };
  });
  routes.get("/admin/coupons", { summary: "All coupons and how often they were used", access: "prices", query: z.object(paging) }, async ({ query }) =>
    toPage(await s.db.all(
      `SELECT c.*, count(*) OVER () AS full_count, (SELECT count(*) FROM orders WHERE coupon_id = c.id AND status NOT IN ('cancelled', 'expired')) AS used
       FROM coupons c ORDER BY c.id DESC LIMIT $1 OFFSET $2`, query.per_page, (query.page - 1) * query.per_page), query));
  routes.post("/admin/coupons", { summary: "Add a coupon", access: "prices", body: coupon, status: 201 }, ({ user, body }) => save(user, body));
  routes.put("/admin/coupons/:id", { summary: "Change a coupon", access: "prices", body: coupon }, ({ user, body, id }) => save(user, body, id));
}
