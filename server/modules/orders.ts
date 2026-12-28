import { z } from "zod";
import { type Routes, paging, paise, text, toPage } from "../core/http.ts";
import { Problem } from "../core/problem.ts";
import type { Shop } from "../shop.ts";
import { audit } from "./audit.ts";
import type { User } from "./auth.ts";
import { MOST, addToCart, cartLines, openCart, usableCoupon } from "./cart.ts";
import { companyDetails } from "./content.ts";
import { inOrder, moveStock } from "./inventory.ts";
import { notify } from "./notifications.ts";
import { refundRest } from "./payments.ts";
import { bill } from "./pricing.ts";
import { type Settings, deliversTo, settings } from "./settings.ts";
import { splitTax } from "./tax.ts";

export type Status = "pending_payment" | "confirmed" | "packed" | "shipped" | "delivered" | "cancelled" | "expired";
export interface Address {
  recipient: string; phone: string; line1: string; line2: string; city: string; state: string; pin: string;
}
export interface Order {
  id: number; number: string; user_id: number; status: Status; subtotal: number; discount: number; shipping: number; tax: number; total: number;
  address: Address; gateway_order_id: string | null; placed_at: Date; expires_at: Date; paid_at: Date | null; delivered_at: Date | null; fingerprint: string;
}
export interface Item {
  id: number; order_id: number; variant_id: number; name: string; options: string; sku: string; hsn: string; tax_percent: number;
  price: number; quantity: number; discount: number; tax: number; total: number;
}
export const rupees = (amount: number) => `₹${(amount / 100).toLocaleString("en-IN", { minimumFractionDigits: amount % 100 ? 2 : 0 })}`;
export const lockOrder = (s: Shop, id: number) => s.db.get<Order>("SELECT * FROM orders WHERE id = $1 FOR UPDATE", id);
export const orderItems = (s: Shop, id: number) => s.db.all<Item>("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", id);
export const orderEvent = (s: Shop, order: number, event: string, note = "", user?: User) =>
  s.db.insert("order_events", { order_id: order, event, note, user_id: user?.id ?? null });

/** Consecutive numbers without gaps: a number is only used if the whole transaction succeeds. At most 16 characters, as GST invoices require. */
export async function nextNumber(s: Shop, kind: "INV" | "RCT"): Promise<string> {
  const { year } = (await s.db.get<{ year: string }>("SELECT to_char(now() - interval '3 months', 'YY') || to_char(now() + interval '9 months', 'YY') AS year"))!;
  const { value } = (await s.db.get<{ value: number }>("INSERT INTO counters VALUES ($1, 1) ON CONFLICT (name) DO UPDATE SET value = counters.value + 1 RETURNING value", `${kind}/${year}`))!;
  return `${kind}/${year}/${String(value).padStart(6, "0")}`;
}

// ---- placing ----------------------------------------------------------------------------------------
export const OrderInput = z.strictObject({
  idempotency_key: z.uuid().describe("Chosen by the browser for one checkout. A repeat returns the same order"),
  address_id: z.int().positive(), total: paise.describe("The total the customer saw. If it is out of date, nothing is ordered"),
});
/** Turns the bag into an order and keeps the stock for it while the customer pays. All of it happens, or none. */
export async function placeOrder(s: Shop, user: User, input: z.output<typeof OrderInput>): Promise<{ id: number; number: string; repeated: boolean }> {
  const placed = await s.db.transaction(async () => {
    const cart = await openCart(s, user.id); // locks the bag, so two clicks come one after the other
    const fingerprint = `${input.address_id}:${input.total}`;
    const earlier = await s.db.get<Order>("SELECT * FROM orders WHERE user_id = $1 AND idempotency_key = $2", user.id, input.idempotency_key);
    if (earlier) {
      if (earlier.fingerprint === fingerprint) return { id: earlier.id, number: earlier.number, repeated: true };
      throw new Problem(409, `Your earlier try did go through as order ${earlier.number}.`, "already_ordered");
    }
    const rules = await settings(s);
    const lines = await cartLines(s, user.id);
    if (!lines.length) throw new Problem(409, "Your bag is empty.");
    const address = await s.db.get<Address & { id: number }>("SELECT recipient, phone, line1, line2, city, state, pin FROM addresses WHERE id = $1 AND user_id = $2", input.address_id, user.id);
    if (!address) throw new Problem(400, "Choose a delivery address.");
    if (!deliversTo(address.pin, rules)) throw new Problem(409, `We don't deliver to PIN code ${address.pin} yet.`, "no_delivery");

    const { coupon_id } = (await s.db.get<{ coupon_id: number | null }>("SELECT coupon_id FROM carts WHERE id = $1", cart))!;
    const subtotal = lines.reduce((sum, l) => sum + l.price * l.quantity, 0);
    const coupon = coupon_id ? await usableCoupon(s, { id: coupon_id }, user.id, subtotal, true) : undefined; // locked, so the last use can't be taken twice
    const { number } = (await s.db.get<{ number: string }>("SELECT 'CT-' || nextval('order_numbers') AS number"))!;
    const { items, ...totals } = bill(lines, coupon, rules);
    const unavailable = lines.find((l) => !l.for_sale);
    if (unavailable) throw new Problem(409, `“${unavailable.name}” is no longer for sale. Remove it and try again.`, "unavailable");
    if (totals.total !== input.total) throw new Problem(409, "A price changed since you opened this page. Check the new total and order again.", "price_changed");

    const id = await s.db.insert("orders", {
      number, user_id: user.id, idempotency_key: input.idempotency_key, fingerprint, ...totals, coupon_id, address,
      expires_at: new Date(Date.now() + rules.reservation_minutes * 60_000),
    });
    for (const i of inOrder(items)) {
      if (!(await moveStock(s, { variant: i.variant_id, kind: "reserved", reserved: i.quantity, order: id, user }))) {
        const left = Math.max(0, i.available);
        throw new Problem(409, left && left < i.quantity ? `Only ${left} of “${i.name}” left.` : `“${i.name}” has just sold out.`, "unavailable");
      }
    }
    for (const i of items) {
      await s.db.insert("order_items", {
        order_id: id, variant_id: i.variant_id, name: i.name, options: i.options, sku: i.sku, hsn: i.hsn, category: i.category, tax_percent: i.tax_percent,
        price: i.price, quantity: i.quantity, discount: i.discount, tax: i.tax, total: i.total,
      });
    }
    await s.db.run("DELETE FROM cart_items WHERE cart_id = $1", cart);
    await s.db.run("UPDATE carts SET coupon_id = NULL WHERE id = $1", cart);
    await orderEvent(s, id, "placed", "", user);
    return { id, number, repeated: false };
  });
  if (!placed.repeated) await s.cache.clear("catalogue");
  return placed;
}

/** Called once the gateway confirmed the payment, with the order locked. */
export async function confirmOrder(s: Shop, order: Order): Promise<void> {
  for (const i of inOrder(await orderItems(s, order.id))) {
    if (!(await moveStock(s, { variant: i.variant_id, kind: "sold", on_hand: -i.quantity, reserved: -i.quantity, order: order.id }))) throw new Error(`Reserved stock is missing for order ${order.number}`);
  }
  await s.db.run("UPDATE orders SET status = 'confirmed', paid_at = now() WHERE id = $1", order.id);
  await s.db.insert("invoices", { number: await nextNumber(s, "INV"), order_id: order.id, seller: await companyDetails(s) });
  await orderEvent(s, order.id, "confirmed", "Payment received");
  await notify(s, order.user_id, `Order ${order.number} is confirmed`, `Thank you. We received your payment of ${rupees(order.total)} and are preparing your order.`, `/orders/${order.id}`);
}

/** Lets go of the stock of an unpaid order and puts the products back in the bag. */
export async function releaseOrder(s: Shop, order: Order, status: "cancelled" | "expired", note: string, user?: User): Promise<void> {
  const items = await orderItems(s, order.id);
  await addToCart(s, order.user_id, items.map(({ variant_id, quantity }) => ({ variant_id, quantity }))).catch((e) => {
    if (!(e instanceof Problem)) throw e; // a full bag is no reason to keep the stock
  });
  for (const i of inOrder(items)) await moveStock(s, { variant: i.variant_id, kind: "released", reserved: -i.quantity, order: order.id, ...(user && { user }) });
  await s.db.run("UPDATE orders SET status = $2 WHERE id = $1", order.id, status);
  await orderEvent(s, order.id, status, note, user);
}

const mayCancel = (order: Order, rules: Settings, staff: boolean) =>
  order.status === "pending_payment" || order.status === "confirmed" || (order.status === "packed" && (staff || rules.cancel_after_packing));
export async function cancelOrder(s: Shop, user: User, id: number, reason: string, staff: boolean): Promise<void> {
  await s.db.transaction(async () => {
    const order = await lockOrder(s, id);
    if (!order || (!staff && order.user_id !== user.id)) throw new Problem(404, "Order not found.");
    if (!mayCancel(order, await settings(s), staff)) {
      throw new Problem(409, { shipped: "This order is already on its way. You can return it after it arrives.", delivered: "This order was delivered. You can return it instead.", packed: "This order is already packed. Please contact us." }[order.status as string] ?? "This order is already closed.");
    }
    if (order.status === "pending_payment") await releaseOrder(s, order, "cancelled", reason, user);
    else {
      for (const i of inOrder(await orderItems(s, id))) await moveStock(s, { variant: i.variant_id, kind: "returned", on_hand: i.quantity, order: id, user, note: "Order cancelled" });
      await s.db.run("UPDATE orders SET status = 'cancelled' WHERE id = $1", id);
      await orderEvent(s, id, "cancelled", reason, user);
      const refund = await refundRest(s, id, "Order cancelled", user);
      await notify(s, order.user_id, `Order ${order.number} is cancelled`, refund ? `We are refunding ${rupees(refund)} to the account you paid from.` : "Nothing had been paid.", `/orders/${id}`);
    }
    if (staff) await audit(s, user, "cancelled", "order", id, { reason });
  });
  await s.cache.clear("catalogue");
}

// ---- reading ----------------------------------------------------------------------------------------
async function orderDetails(s: Shop, id: number, user: User, staff: boolean) {
  const order = await s.db.get<Order & { customer: string; email: string | null; phone: string | null; coupon: string | null; invoice: string | null }>(
    `SELECT o.*, u.name AS customer, u.email, u.phone, c.code AS coupon, i.number AS invoice FROM orders o JOIN users u ON u.id = o.user_id
     LEFT JOIN coupons c ON c.id = o.coupon_id LEFT JOIN invoices i ON i.order_id = o.id WHERE o.id = $1`, id);
  if (!order || (!staff && order.user_id !== user.id)) throw new Problem(404, "Order not found.");
  const rules = await settings(s);
  const parts = {
    items: await s.db.all(`SELECT i.id, i.variant_id, v.product_id, i.name, i.options, i.sku, i.price, i.quantity, i.discount, i.total,
      (SELECT photo FROM product_images WHERE product_id = v.product_id ORDER BY position LIMIT 1) AS photo FROM order_items i JOIN product_variants v ON v.id = i.variant_id WHERE i.order_id = $1 ORDER BY i.id`, id),
    events: await s.db.all(`SELECT e.event, e.note, e.at, CASE WHEN $2::boolean THEN u.name END AS user_name FROM order_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.order_id = $1 ORDER BY e.id`, id, staff),
    payments: await s.db.all("SELECT id, gateway_payment_id, status, method, amount, error, receipt, created_at FROM payments WHERE order_id = $1 ORDER BY id", id),
    refunds: await s.db.all(`SELECT id, amount, reason, status, created_at, processed_at, CASE WHEN $2::boolean THEN error END AS error FROM refunds WHERE order_id = $1 ORDER BY id`, id, staff),
    shipments: await s.db.all(`SELECT x.id, x.direction, x.provider, x.tracking_id, x.status, x.created_at,
      (SELECT jsonb_agg(jsonb_build_object('status', status, 'note', note, 'at', at) ORDER BY id) FROM shipment_events WHERE shipment_id = x.id) AS events FROM shipments x WHERE x.order_id = $1 ORDER BY x.id`, id),
    return: (await s.db.get("SELECT id, reason, items, status, note, created_at FROM returns WHERE order_id = $1", id)) ?? null,
  };
  const { fingerprint: _, gateway_order_id: __, ...shown } = order;
  return {
    ...shown, ...parts,
    can_cancel: mayCancel(order, rules, staff),
    can_return: canReturn(order, rules) && !parts.return,
  };
}
export const canReturn = (order: Order, rules: Settings) =>
  order.status === "delivered" && order.delivered_at !== null && Date.now() < order.delivered_at.getTime() + rules.return_days * 86_400_000;

/** Everything a GST invoice has to show. The seller and the products are as they were on the day of the order. */
async function invoice(s: Shop, id: number, user: User, staff: boolean) {
  const order = await s.db.get<Order & { invoice: string; issued_at: Date; seller: any }>(
    "SELECT o.*, i.number AS invoice, i.issued_at, i.seller FROM orders o JOIN invoices i ON i.order_id = o.id WHERE o.id = $1", id);
  if (!order || (!staff && order.user_id !== user.id)) throw new Problem(404, "There is no invoice for this order.");
  const shippingPercent = (await settings(s)).shipping_tax_percent;
  const goodsTax = (await orderItems(s, id)).map((i) => ({ ...i, taxable: i.total - i.tax, ...splitTax(i.tax, order.seller.state, order.address.state) }));
  const shippingTax = order.tax - goodsTax.reduce((sum, i) => sum + i.tax, 0);
  return {
    number: order.invoice, issued_at: order.issued_at, order_number: order.number, placed_at: order.placed_at, seller: order.seller, buyer: order.address, items: goodsTax,
    shipping: { total: order.shipping, percent: order.shipping ? Math.round((shippingTax * 1000) / Math.max(1, order.shipping - shippingTax)) / 10 || shippingPercent : 0, taxable: order.shipping - shippingTax, tax: shippingTax, ...splitTax(shippingTax, order.seller.state, order.address.state) },
    subtotal: order.subtotal, discount: order.discount, tax: order.tax, total: order.total,
  };
}

const isStaff = (user: User) => user.staff && user.permissions.includes("orders");
export function orderRoutes(s: Shop, routes: Routes) {
  const reason = z.strictObject({ reason: text(300) });
  routes.in("Orders");
  routes.post("/orders", { summary: "Order what is in your bag. Stock is kept for you while you pay", access: "customer", body: OrderInput, status: 201 }, async ({ user, body }) => placeOrder(s, user, body));
  routes.get("/orders", { summary: "Your orders", access: "customer", query: z.object(paging) }, async ({ user, query }) =>
    toPage(await s.db.all(
      `SELECT o.id, o.number, o.status, o.total, o.placed_at, o.expires_at, count(*) OVER () AS full_count,
         (SELECT jsonb_agg(jsonb_build_object('name', i.name, 'options', i.options, 'quantity', i.quantity, 'photo', (SELECT photo FROM product_images p JOIN product_variants v ON v.product_id = p.product_id WHERE v.id = i.variant_id ORDER BY p.position LIMIT 1)) ORDER BY i.id) FROM order_items i WHERE i.order_id = o.id) AS items
       FROM orders o WHERE o.user_id = $1 ORDER BY o.id DESC LIMIT $2 OFFSET $3`, user.id, query.per_page, (query.page - 1) * query.per_page), query));
  routes.get("/orders/:id", { summary: "One order with its history, payments and delivery", access: "customer" }, ({ user, id }) => orderDetails(s, id, user, false));
  routes.post("/orders/:id/cancel", { summary: "Cancel an order. A payment is refunded", access: "customer", body: reason }, ({ user, id, body }) => cancelOrder(s, user, id, body.reason, false));
  routes.get("/orders/:id/invoice", { summary: "The GST invoice", access: "customer" }, ({ user, id }) => invoice(s, id, user, isStaff(user)));
  routes.post("/orders/:id/again", { summary: "Put the products of an order in the bag again", access: "customer" }, async ({ user, id }) => {
    const items = await s.db.all<{ variant_id: number; quantity: number }>("SELECT i.variant_id, least(i.quantity, $3::int) AS quantity FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.id = $1 AND o.user_id = $2", id, user.id, MOST);
    if (!items.length) throw new Problem(404, "Order not found.");
    await addToCart(s, user.id, items);
  });

  routes.in("Orders for staff");
  const day = z.iso.date().optional();
  routes.get("/admin/orders", {
    summary: "Everyone's orders", access: "orders",
    query: z.object({ ...paging, status: z.string().max(20).default(""), q: z.string().trim().max(100).default(""), from: day, to: day }),
  }, async ({ query }) =>
    toPage(await s.db.all(
      `SELECT o.id, o.number, o.status, o.total, o.placed_at, u.name AS customer, o.address->>'city' AS city, r.status AS return_status, count(*) OVER () AS full_count, (SELECT sum(quantity)::int FROM order_items WHERE order_id = o.id) AS pieces
       FROM orders o JOIN users u ON u.id = o.user_id LEFT JOIN returns r ON r.order_id = o.id
       WHERE ($1 = '' OR o.status = $1 OR ($1 = 'returns' AND r.status IN ('requested', 'approved'))) AND ($2 = '' OR o.number = upper($2) OR strpos(lower(concat_ws(' ', u.name, u.email, u.phone)), lower($2)) > 0)
         AND ($3::date IS NULL OR o.placed_at >= $3::date) AND ($4::date IS NULL OR o.placed_at < $4::date + 1)
       ORDER BY o.id DESC LIMIT $5 OFFSET $6`, query.status, query.q, query.from ?? null, query.to ?? null, query.per_page, (query.page - 1) * query.per_page), query));
  routes.get("/admin/orders/:id", { summary: "One order", access: "orders" }, ({ user, id }) => orderDetails(s, id, user, true));
  routes.post("/admin/orders/:id/pack", { summary: "Mark as packed", access: "orders" }, async ({ user, id }) =>
    s.db.transaction(async () => {
      const order = await lockOrder(s, id);
      if (order?.status !== "confirmed") throw new Problem(409, "Only a confirmed order can be packed.");
      await s.db.run("UPDATE orders SET status = 'packed' WHERE id = $1", id);
      await orderEvent(s, id, "packed", "", user);
      await audit(s, user, "packed", "order", id);
    }));
  routes.post("/admin/orders/:id/cancel", { summary: "Cancel an order and refund it", access: "orders", body: reason }, ({ user, id, body }) => cancelOrder(s, user, id, body.reason, true));
}
