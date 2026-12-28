import { z } from "zod";
import { type Routes, flag, paging, text, toPage } from "../core/http.ts";
import { Problem } from "../core/problem.ts";
import type { Shop } from "../shop.ts";
import { audit } from "./audit.ts";
import type { User } from "./auth.ts";
import { notify } from "./notifications.ts";

type Kind = "received" | "adjusted" | "reserved" | "released" | "sold" | "returned";
interface Move {
  variant: number;
  kind: Kind;
  on_hand?: number; // change, not the new number
  reserved?: number;
  order?: number;
  user?: User;
  note?: string;
}

/** The only place where stock changes. Every change leaves a line in the history. Returns false if there is not enough. */
export async function moveStock(s: Shop, { variant, kind, on_hand = 0, reserved = 0, order, user, note = "" }: Move): Promise<boolean> {
  const after = await s.db.get<{ on_hand: number; reserved: number; low_at: number }>(
    `UPDATE inventory SET on_hand = on_hand + $2, reserved = reserved + $3
     WHERE variant_id = $1 AND on_hand + $2 >= 0 AND reserved + $3 >= 0 AND reserved + $3 <= on_hand + $2
     RETURNING on_hand, reserved, low_at`, variant, on_hand, reserved);
  if (!after) return false;
  await s.db.insert("stock_movements", {
    variant_id: variant, kind, quantity: on_hand || reserved, on_hand: after.on_hand, reserved: after.reserved, order_id: order ?? null, user_id: user?.id ?? null, note,
  });
  const free = after.on_hand - after.reserved;
  const before = free - on_hand + reserved;
  if (free <= after.low_at && before > after.low_at) await alertLow(s, variant, free);
  return true;
}
async function alertLow(s: Shop, variant: number, free: number) {
  const { name, sku } = (await s.db.get<{ name: string; sku: string }>("SELECT p.name, v.sku FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.id = $1", variant))!;
  const staff = await s.db.all<{ id: number }>("SELECT u.id FROM users u JOIN role_permissions r ON r.role_id = u.role_id WHERE r.permission_id = 'inventory' AND u.status = 'active'");
  for (const { id } of staff) await notify(s, id, `Low stock: ${name}`, `${free} left of ${name} (${sku}).`, "/admin/inventory");
}
/** Items must be taken in the same order everywhere, or two orders could wait for each other. */
export const inOrder = <T extends { variant_id: number }>(items: T[]) => [...items].sort((a, b) => a.variant_id - b.variant_id);

export function inventoryRoutes(s: Shop, routes: Routes) {
  routes.in("Inventory");
  routes.get("/admin/inventory", { summary: "Stock of every variant", access: "inventory", query: z.object({ ...paging, q: z.string().trim().max(100).default(""), low: flag }) }, async ({ query }) =>
    toPage(await s.db.all(
      `SELECT v.id, v.sku, v.attributes, p.id AS product_id, p.name, p.active AND v.active AS active, i.on_hand, i.reserved, i.on_hand - i.reserved AS available, i.low_at, count(*) OVER () AS full_count
       FROM inventory i JOIN product_variants v ON v.id = i.variant_id JOIN products p ON p.id = v.product_id
       WHERE ($1 = '' OR strpos(lower(p.name || ' ' || v.sku), lower($1)) > 0) AND (NOT $2::boolean OR (i.on_hand - i.reserved <= i.low_at AND p.active AND v.active))
       ORDER BY p.name, v.position, v.id LIMIT $3 OFFSET $4`, query.q, query.low ?? false, query.per_page, (query.page - 1) * query.per_page), query));
  routes.post("/admin/inventory/:id", {
    summary: "Add or take away stock", access: "inventory",
    body: z.strictObject({ change: z.int().min(-100_000).max(100_000), note: text(200), low_at: z.int().min(0).max(100_000).optional() }),
  }, async ({ user, id, body }) => {
    await s.db.transaction(async () => {
      const stock = await s.db.get<{ on_hand: number; reserved: number }>("SELECT on_hand, reserved FROM inventory WHERE variant_id = $1 FOR UPDATE", id);
      if (!stock) throw new Problem(404, "Variant not found.");
      if (body.low_at !== undefined) await s.db.run("UPDATE inventory SET low_at = $2 WHERE variant_id = $1", id, body.low_at);
      if (body.change && !(await moveStock(s, { variant: id, kind: body.change > 0 ? "received" : "adjusted", on_hand: body.change, user, note: body.note }))) {
        throw new Problem(409, `There are ${stock.on_hand}, and ${stock.reserved} of them belong to orders.`);
      }
      await audit(s, user, "changed stock", "variant", id, body);
    });
    await s.cache.clear("catalogue");
  });
  routes.get("/admin/inventory/:id/movements", { summary: "Every change to the stock of a variant", access: "inventory", query: z.object(paging) }, async ({ id, query }) =>
    toPage(await s.db.all(
      `SELECT m.id, m.kind, m.quantity, m.on_hand, m.reserved, m.note, m.at, o.number AS order_number, u.name AS user_name, count(*) OVER () AS full_count
       FROM stock_movements m LEFT JOIN orders o ON o.id = m.order_id LEFT JOIN users u ON u.id = m.user_id
       WHERE m.variant_id = $1 ORDER BY m.id DESC LIMIT $2 OFFSET $3`, id, query.per_page, (query.page - 1) * query.per_page), query));
}
