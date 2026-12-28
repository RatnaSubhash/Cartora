import { z } from "zod";
import { type Routes, pin, text } from "../core/http.ts";
import { Problem } from "../core/problem.ts";
import type { Shop } from "../shop.ts";
import { audit } from "./audit.ts";
import type { User } from "./auth.ts";
import { moveStock } from "./inventory.ts";
import { notify } from "./notifications.ts";
import { type Address, type Order, canReturn, lockOrder, orderEvent, orderItems, rupees } from "./orders.ts";
import { refundRest } from "./payments.ts";
import { deliversTo, settings } from "./settings.ts";

const parcel = z.strictObject({ provider: text(60).optional(), tracking_id: text(60).optional() });
type Parcel = z.output<typeof parcel>;

/** A tracking number: typed in by staff, or booked with the courier. */
async function book(s: Shop, given: Parcel, reference: string, to: Address): Promise<{ provider: string; tracking_id: string }> {
  if (given.provider && given.tracking_id) return { provider: given.provider, tracking_id: given.tracking_id };
  if (!s.courier) throw new Problem(400, "Enter the courier and the tracking number.");
  return { provider: s.courier.name, tracking_id: await s.courier.book({ reference, to }) };
}
async function addShipment(s: Shop, order: number, direction: "out" | "return", booked: { provider: string; tracking_id: string }) {
  if (await s.db.get("SELECT 1 FROM shipments WHERE tracking_id = $1 OR (order_id = $2 AND direction = $3)", booked.tracking_id, order, direction)) throw new Problem(409, "This parcel is already booked.");
  const id = await s.db.insert("shipments", { order_id: order, direction, ...booked });
  await s.db.insert("shipment_events", { shipment_id: id, status: "booked" });
}

export const LABELS: Record<string, string> = { in_transit: "on its way", out_for_delivery: "out for delivery", delivered: "delivered", failed: "could not be delivered" };
const NEXT: Record<string, string[]> = { booked: ["in_transit", "delivered", "failed"], in_transit: ["out_for_delivery", "delivered", "failed"], out_for_delivery: ["delivered", "failed"], failed: ["in_transit", "out_for_delivery", "delivered"], delivered: [] };

export function shippingRoutes(s: Shop, routes: Routes) {
  routes.in("Delivery");
  routes.get("/delivery/:pin", { summary: "Whether we deliver to a PIN code, and for how much", access: "anyone" }, async ({ params }) => {
    const rules = await settings(s);
    return { delivers: deliversTo(pin.parse(params.pin), rules), shipping_fee: rules.shipping_fee, free_shipping_from: rules.free_shipping_from, return_days: rules.return_days };
  });
  routes.post("/admin/orders/:id/ship", { summary: "Hand an order to the courier", access: "orders", body: parcel, status: 201 }, async ({ user, id, body }) => {
    const before = await s.db.get<Order>("SELECT * FROM orders WHERE id = $1", id);
    if (!before || !["confirmed", "packed"].includes(before.status)) throw new Problem(409, "Only a paid order that has not been sent can be shipped.");
    const booked = await book(s, body, before.number, before.address);
    await s.db.transaction(async () => {
      const order = await lockOrder(s, id);
      if (!order || !["confirmed", "packed"].includes(order.status)) throw new Problem(409, "This order changed in the meantime.");
      await addShipment(s, id, "out", booked);
      await s.db.run("UPDATE orders SET status = 'shipped' WHERE id = $1", id);
      await orderEvent(s, id, "shipped", `${booked.provider}, ${booked.tracking_id}`, user);
      await audit(s, user, "shipped", "order", id, booked);
      await notify(s, order.user_id, `Order ${order.number} is on its way`, `${booked.provider} is bringing it. Tracking number: ${booked.tracking_id}`, `/orders/${id}`);
    });
  });
  routes.put("/admin/shipments/:id", { summary: "Update where a parcel is", access: "orders", body: z.strictObject({ status: z.enum(["in_transit", "out_for_delivery", "delivered", "failed"]), note: z.string().trim().max(200).default("") }) }, async ({ user, id, body }) =>
    s.db.transaction(async () => {
      const shipment = await s.db.get<{ order_id: number; direction: string; status: string }>("SELECT * FROM shipments WHERE id = $1 FOR UPDATE", id);
      if (!shipment) throw new Problem(404, "Parcel not found.");
      if (!NEXT[shipment.status]!.includes(body.status)) throw new Problem(409, "That can't follow the current state of the parcel.");
      await s.db.update("shipments", id, { status: body.status });
      await s.db.insert("shipment_events", { shipment_id: id, status: body.status, note: body.note });
      await audit(s, user, "updated", "shipment", id, body);
      if (shipment.direction === "return") return;
      const order = (await lockOrder(s, shipment.order_id))!;
      if (body.status === "delivered") {
        await s.db.run("UPDATE orders SET status = 'delivered', delivered_at = now() WHERE id = $1", order.id);
        await orderEvent(s, order.id, "delivered", body.note, user);
      }
      await notify(s, order.user_id, `Order ${order.number} is ${LABELS[body.status]}`, body.note || (body.status === "delivered" ? "We hope you like it. You can now review what you bought." : "Follow it on your order page."), `/orders/${order.id}`);
    }));

  routes.in("Returns");
  routes.post("/orders/:id/return", {
    summary: "Ask to send products back", access: "customer", status: 201,
    body: z.strictObject({ reason: text(500), items: z.array(z.strictObject({ item: z.int().positive(), quantity: z.int().min(1) })).min(1).max(50) }),
  }, async ({ user, id, body }) =>
    s.db.transaction(async () => {
      const order = await lockOrder(s, id);
      if (!order || order.user_id !== user.id) throw new Problem(404, "Order not found.");
      const rules = await settings(s);
      if (!canReturn(order, rules)) throw new Problem(409, `Products can be returned within ${rules.return_days} days after delivery.`);
      if (await s.db.get("SELECT 1 FROM returns WHERE order_id = $1", id)) throw new Problem(409, "You already asked for a return of this order.");
      const items = await orderItems(s, id);
      const known = new Map(items.map((i) => [i.id, i.quantity]));
      if (new Set(body.items.map((i) => i.item)).size !== body.items.length || body.items.some((i) => i.quantity > (known.get(i.item) ?? 0))) throw new Problem(400, "Choose products from this order.");
      await s.db.insert("returns", { order_id: id, reason: body.reason, items: body.items });
      await orderEvent(s, id, "return requested", body.reason, user);
    }));
  const decide = async (user: User, id: number, from: string, to: string, work: (order: Order, items: { item: number; quantity: number }[]) => Promise<void>, note = "") =>
    s.db.transaction(async () => {
      const found = await s.db.get<{ order_id: number }>("SELECT order_id FROM returns WHERE id = $1", id);
      if (!found) throw new Problem(404, "Return not found.");
      const order = (await lockOrder(s, found.order_id))!;
      const { status, items } = (await s.db.get<{ status: string; items: { item: number; quantity: number }[] }>("SELECT status, items FROM returns WHERE id = $1", id))!;
      if (status !== from) throw new Problem(409, "This return is already further along.");
      await s.db.update("returns", id, { status: to, note });
      await orderEvent(s, order.id, `return ${to}`, note, user);
      await audit(s, user, to, "return", id, { note });
      await work(order, items);
    });
  routes.post("/admin/returns/:id/approve", { summary: "Accept a return and book its parcel", access: "orders", body: parcel }, async ({ user, id, body }) => {
    const order = await s.db.get<Order>("SELECT o.* FROM orders o JOIN returns r ON r.order_id = o.id WHERE r.id = $1 AND r.status = 'requested'", id);
    if (!order) throw new Problem(409, "This return is already further along.");
    const booked = await book(s, body, `${order.number}-R`, order.address);
    await decide(user, id, "requested", "approved", async () => {
      await addShipment(s, order.id, "return", booked);
      await notify(s, order.user_id, `Your return for order ${order.number}`, `${booked.provider} will pick up the parcel. Tracking number: ${booked.tracking_id}`, `/orders/${order.id}`);
    });
  });
  routes.post("/admin/returns/:id/reject", { summary: "Refuse a return", access: "orders", body: z.strictObject({ note: text(300) }) }, ({ user, id, body }) =>
    decide(user, id, "requested", "rejected", (order) => notify(s, order.user_id, `Your return for order ${order.number}`, `We can't accept this return. ${body.note}`, `/orders/${order.id}`), body.note));
  routes.post("/admin/returns/:id/receive", { summary: "The products came back: refund them", access: "refunds", body: z.strictObject({ restock: z.boolean(), note: z.string().trim().max(300).default("") }) }, async ({ user, id, body }) => {
    await decide(user, id, "approved", "received", async (order, back) => {
      const items = new Map((await orderItems(s, order.id)).map((i) => [i.id, i]));
      let amount = 0;
      for (const { item, quantity } of back) {
        const i = items.get(item)!;
        amount += Math.floor((i.total * quantity) / i.quantity); // what was really paid, after the discount
        if (body.restock) await moveStock(s, { variant: i.variant_id, kind: "returned", on_hand: quantity, order: order.id, user, note: "Returned" });
      }
      await s.db.run("UPDATE shipments SET status = 'delivered' WHERE order_id = $1 AND direction = 'return'", order.id);
      const refund = await refundRest(s, order.id, "Products returned", user, amount, `return-${id}`);
      await notify(s, order.user_id, `We received your return for order ${order.number}`, `We are refunding ${rupees(refund)}.`, `/orders/${order.id}`);
    }, body.note);
    await s.cache.clear("catalogue");
  });
}
