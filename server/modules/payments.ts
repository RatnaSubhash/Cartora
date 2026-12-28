import { z } from "zod";
import { sha256 } from "../core/crypto.ts";
import { type Routes, paging, paise, text, toPage } from "../core/http.ts";
import { enqueue } from "../core/jobs.ts";
import { log } from "../core/log.ts";
import { Problem } from "../core/problem.ts";
import { GatewayDown, type GatewayPayment, type GatewayRefund, GatewayRefusal } from "../integrations/gateway.ts";
import type { Shop } from "../shop.ts";
import { audit } from "./audit.ts";
import type { User } from "./auth.ts";
import { notify } from "./notifications.ts";
import { type Order, confirmOrder, lockOrder, nextNumber, orderEvent, releaseOrder, rupees } from "./orders.ts";

/**
 * The one place where a payment changes an order. What it is given always comes from the gateway: a signed notification, or the
 * gateway's own answer. It may be called many times for the same payment, in any order and at the same time.
 */
export async function settle(s: Shop, payment: GatewayPayment): Promise<void> {
  if (payment.status === "authorized") payment = await s.gateway.capture(payment);
  const status = { created: "pending", authorized: "pending", captured: "captured", refunded: "captured", failed: "failed" }[payment.status];
  await s.db.transaction(async () => {
    const order = await s.db.get<Order>("SELECT * FROM orders WHERE gateway_order_id = $1 FOR UPDATE", payment.order_id);
    if (!order) return log.warn("Payment for an unknown order", { payment: payment.id, gateway_order: payment.order_id });
    const before = await s.db.get<{ id: number; status: string }>("SELECT id, status FROM payments WHERE gateway_payment_id = $1", payment.id);
    if (before && (before.status === status || before.status === "captured" || status === "pending")) return; // nothing new
    const captured = status === "captured";
    const row = {
      status, method: payment.method, amount: payment.amount, error: payment.error_description ?? null,
      ...(captured && { captured_at: new Date(), receipt: await nextNumber(s, "RCT") }),
    };
    const id = before?.id ?? (await s.db.insert("payments", { order_id: order.id, gateway_payment_id: payment.id, ...row }));
    if (before) await s.db.update("payments", id, row);
    s.metrics.payments.inc({ status: status! });
    if (status === "failed") await orderEvent(s, order.id, "payment failed", payment.error_description ?? "");
    if (!captured) return;

    if (payment.amount !== order.total || payment.currency !== "INR") {
      log.error("The amount paid is not the amount of the order", { order: order.number, payment: payment.id, amount: payment.amount });
      await requestRefund(s, id, payment.amount, "The amount was not right", `wrong-amount-${id}`);
    } else if (order.status === "pending_payment") await confirmOrder(s, order);
    else {
      // Paid twice, or paid after the order was cancelled or had run out of time. The money goes back by itself.
      await requestRefund(s, id, payment.amount, order.paid_at ? "Paid twice" : "Paid after the order was closed", `extra-${id}`);
      await notify(s, order.user_id, `We are refunding ${rupees(payment.amount)}`, order.paid_at ? `Order ${order.number} was paid twice. The second payment is on its way back to you.` : `Your payment for order ${order.number} arrived after the order was closed. It is on its way back to you.`, `/orders/${order.id}`);
    }
  });
}

// ---- refunds ----------------------------------------------------------------------------------------
/** Writes down the refund. The background worker then sends it, so a gateway that is down only delays it. */
export async function requestRefund(s: Shop, paymentId: number, amount: number, reason: string, key: string, user?: User): Promise<number> {
  return s.db.transaction(async () => {
    const payment = await s.db.get<{ order_id: number; amount: number; status: string }>("SELECT * FROM payments WHERE id = $1 FOR UPDATE", paymentId);
    if (payment?.status !== "captured") throw new Problem(409, "This payment can't be refunded.");
    const earlier = await s.db.get<{ id: number; amount: number; payment_id: number }>("SELECT id, amount, payment_id FROM refunds WHERE idempotency_key = $1", key);
    if (earlier) {
      if (earlier.amount === amount && earlier.payment_id === paymentId) return earlier.id;
      throw new Problem(409, "This refund was already requested with another amount.");
    }
    const { used } = (await s.db.get<{ used: number }>("SELECT coalesce(sum(amount), 0)::bigint AS used FROM refunds WHERE payment_id = $1 AND status <> 'failed'", paymentId))!;
    if (amount > payment.amount - used) throw new Problem(409, `At most ${rupees(payment.amount - used)} can be refunded.`);
    const id = await s.db.insert("refunds", { payment_id: paymentId, order_id: payment.order_id, idempotency_key: key, amount, reason, requested_by: user?.id ?? null });
    await orderEvent(s, payment.order_id, "refund requested", `${rupees(amount)}: ${reason}`, user);
    await enqueue(s, "refund", { id }, { key: `refund-${id}` });
    return id;
  });
}
/** Refunds up to `limit`, or everything that is left. Returns how much. */
export async function refundRest(s: Shop, orderId: number, reason: string, user?: User, limit = Infinity, key = reason): Promise<number> {
  let total = 0;
  const payments = await s.db.all<{ id: number; left: number }>(
    `SELECT p.id, (p.amount - coalesce((SELECT sum(amount) FROM refunds WHERE payment_id = p.id AND status <> 'failed'), 0))::bigint AS left FROM payments p WHERE p.order_id = $1 AND p.status = 'captured' ORDER BY p.id`, orderId);
  for (const p of payments) {
    const amount = Math.min(p.left, limit - total);
    if (amount > 0) await requestRefund(s, p.id, amount, reason, `order-${orderId}-${p.id}-${key}`, user);
    total += Math.max(0, amount);
  }
  return total;
}
async function finishRefund(s: Shop, id: number, result: Pick<GatewayRefund, "id" | "status"> | { status: "failed"; error: string }): Promise<void> {
  await s.db.transaction(async () => {
    const refund = await s.db.get<{ status: string; order_id: number; amount: number; user_id: number; number: string }>(
      "SELECT r.*, o.user_id, o.number FROM refunds r JOIN orders o ON o.id = r.order_id WHERE r.id = $1 FOR UPDATE OF r", id);
    if (!refund || refund.status !== "pending") return;
    if ("id" in result) await s.db.update("refunds", id, { gateway_refund_id: result.id });
    if (result.status === "pending") return;
    await s.db.update("refunds", id, { status: result.status, processed_at: new Date(), error: "error" in result ? result.error : null });
    await orderEvent(s, refund.order_id, result.status === "processed" ? "refunded" : "refund failed", rupees(refund.amount));
    if (result.status === "processed") await notify(s, refund.user_id, `Refund for order ${refund.number}`, `We sent ${rupees(refund.amount)} back to the account you paid from. Banks usually take 5 to 7 working days.`, `/orders/${refund.order_id}`);
    else log.error("Refund failed", { refund: id, order: refund.number, ...result });
  });
}
export async function sendRefund(s: Shop, { id }: { id: number }): Promise<void> {
  const refund = await s.db.get<{ status: string; amount: number; payment: string }>("SELECT r.*, p.gateway_payment_id AS payment FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE r.id = $1", id);
  if (!refund || refund.status !== "pending") return;
  // If an earlier try got no answer, the refund may exist already. Look for it before sending another.
  const receipt = `refund-${id}`;
  let sent = (await s.gateway.refundsFor(refund.payment)).find((r) => r.receipt === receipt && r.status !== "failed");
  try {
    sent ??= await s.gateway.refund(refund.payment, refund.amount, receipt);
  } catch (error) {
    if (!(error instanceof GatewayRefusal)) throw error;
    return finishRefund(s, id, { status: "failed", error: String(error.cause) });
  }
  await finishRefund(s, id, sent);
  if (sent.status === "pending") await enqueue(s, "refund", { id }, { seconds: 3600 });
}

// ---- notifications from the gateway -----------------------------------------------------------------
export async function handleWebhook(s: Shop, { event_id }: { event_id: string }): Promise<void> {
  const event = await s.db.get<{ type: string; payload: any }>("SELECT type, payload FROM payment_webhooks WHERE event_id = $1 AND processed_at IS NULL", event_id);
  if (!event) return;
  const payment = event.payload.payload?.payment?.entity as GatewayPayment | undefined;
  const refund = event.payload.payload?.refund?.entity as GatewayRefund | undefined;
  if (event.type.startsWith("payment.") && payment) await settle(s, payment);
  if (event.type.startsWith("refund.") && refund) {
    const own = Number(/^refund-(\d+)$/.exec(refund.receipt ?? "")?.[1] ?? 0);
    const found = await s.db.get<{ id: number }>("SELECT id FROM refunds WHERE gateway_refund_id = $1 OR id = $2", refund.id, own);
    if (found && refund.status !== "pending") await finishRefund(s, found.id, refund.status === "failed" ? { status: "failed", error: "The bank refused the refund." } : refund);
  }
  await s.db.run("UPDATE payment_webhooks SET processed_at = now() WHERE event_id = $1", event_id);
}

// ---- looking after orders that never got an answer --------------------------------------------------
async function askGateway(s: Shop, order: { gateway_order_id: string | null }) {
  if (order.gateway_order_id) for (const payment of await s.gateway.paymentsFor(order.gateway_order_id)) await settle(s, payment);
}
/** Asks the gateway about orders whose notification may have been lost. */
export async function reconcile(s: Shop): Promise<void> {
  const waiting = await s.db.all<Order>(
    `SELECT * FROM orders WHERE gateway_order_id IS NOT NULL AND placed_at < now() - interval '30 seconds'
     AND (status = 'pending_payment' OR (status IN ('expired', 'cancelled') AND paid_at IS NULL AND placed_at > now() - interval '3 days' AND extract(minute FROM now())::int % 15 = 0)) ORDER BY id LIMIT 200`);
  for (const order of waiting) await askGateway(s, order);
}
/** Ends orders that were not paid in time, so that others can buy the products. */
export async function expireOrders(s: Shop): Promise<number> {
  let count = 0;
  for (const { id, gateway_order_id, late } of await s.db.all<Order & { late: boolean }>("SELECT *, expires_at < now() - interval '30 minutes' AS late FROM orders WHERE status = 'pending_payment' AND expires_at < now() ORDER BY id LIMIT 200")) {
    try {
      await askGateway(s, { gateway_order_id }); // the money may have arrived without us hearing of it
    } catch (error) {
      if (!(error instanceof GatewayDown)) throw error;
      if (!late) continue; // wait for the gateway, but not forever. A payment found later is refunded.
    }
    await s.db.transaction(async () => {
      const order = await lockOrder(s, id);
      if (order?.status !== "pending_payment") return;
      await releaseOrder(s, order, "expired", "Not paid in time");
      await notify(s, order.user_id, `Order ${order.number} was not paid`, "We could no longer keep the products for you. They are back in your bag.", "/cart");
      count++;
    });
  }
  if (count) await s.cache.clear("catalogue");
  return count;
}

export function paymentRoutes(s: Shop, routes: Routes) {
  routes.in("Payments");
  routes.post("/payments/create", { summary: "Start paying for an order. Asking again returns the same payment", access: "customer", body: z.strictObject({ order_id: z.int().positive() }) }, async ({ user, body }) => {
    const find = () => s.db.get<Order>("SELECT * FROM orders WHERE id = $1 AND user_id = $2", body.order_id, user.id);
    let order = await find();
    if (!order) throw new Problem(404, "Order not found.");
    if (order.status !== "pending_payment") throw new Problem(409, order.paid_at ? "This order is already paid." : "This order is closed. Please order again.", order.paid_at ? "already_paid" : "closed");
    if (order.expires_at.getTime() < Date.now()) throw new Problem(409, "This order ran out of time. The products go back to your bag in a moment.", "closed");
    if (!order.gateway_order_id) {
      const { id } = await s.gateway.createOrder(order.total, order.number);
      await s.db.run("UPDATE orders SET gateway_order_id = $2 WHERE id = $1 AND gateway_order_id IS NULL", order.id, id);
      order = (await find())!; // if two tabs did this at once, both use the first
    }
    return { gateway_order_id: order.gateway_order_id, key_id: s.gateway.keyId, simulated: s.gateway.simulated, amount: order.total, currency: "INR", number: order.number, expires_at: order.expires_at, customer: { name: user.name, email: user.email, contact: user.phone ?? order.address.phone } };
  });
  routes.post("/payments/verify", {
    summary: "Hand over the gateway's signed answer after paying", access: "customer",
    body: z.strictObject({ gateway_order_id: z.string().max(100), gateway_payment_id: z.string().max(100), signature: z.string().max(200) }),
  }, async ({ user, body }) => {
    const order = await s.db.get<Order>("SELECT * FROM orders WHERE gateway_order_id = $1 AND user_id = $2", body.gateway_order_id, user.id);
    if (!order) throw new Problem(404, "Order not found.");
    if (!s.gateway.signedPayment(body.gateway_order_id, body.gateway_payment_id, body.signature)) throw new Problem(400, "This payment could not be verified.", "bad_signature");
    try {
      // The signature only proves that the payment exists. Its state and amount come from the gateway.
      const payment = await s.gateway.payment(body.gateway_payment_id);
      if (payment.order_id !== body.gateway_order_id) throw new Problem(400, "This payment could not be verified.", "bad_signature");
      await settle(s, payment);
    } catch (error) {
      if (!(error instanceof GatewayDown)) throw error; // the notification or the next check will confirm the order
    }
    return s.db.get("SELECT id, number, status FROM orders WHERE id = $1", order.id);
  });
  routes.post("/payments/webhook", { summary: "Notifications from Razorpay, checked by their signature", access: "anyone", raw: "signed" }, async ({ req }) => {
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || !s.gateway.signedWebhook(body, req.get("X-Razorpay-Signature") ?? "")) throw new Problem(400, "Wrong signature.", "bad_signature");
    const payload = JSON.parse(body.toString("utf8")) as { event: string };
    const event_id = req.get("X-Razorpay-Event-Id") ?? sha256(body);
    // Only stored here, so the gateway gets its answer quickly. A repeated notification changes nothing.
    await s.db.transaction(async () => {
      const fresh = await s.db.run("INSERT INTO payment_webhooks (event_id, type, payload) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", event_id, payload.event, JSON.stringify(payload));
      if (fresh) await enqueue(s, "webhook", { event_id }, { key: `webhook-${event_id}` });
    });
    return { received: true };
  });
  routes.get("/payments/:id/receipt", { summary: "The receipt of a payment", access: "customer" }, async ({ user, id }) => {
    const receipt = await s.db.get(
      `SELECT p.receipt AS number, p.captured_at, p.method, p.amount, p.gateway_payment_id, o.number AS order_number, o.address->>'recipient' AS customer, i.seller, coalesce((SELECT sum(amount) FROM refunds WHERE payment_id = p.id AND status = 'processed'), 0)::bigint AS refunded
       FROM payments p JOIN orders o ON o.id = p.order_id LEFT JOIN invoices i ON i.order_id = o.id WHERE p.id = $1 AND p.status = 'captured' AND (o.user_id = $2 OR $3::boolean)`, id, user.id, user.staff && user.permissions.includes("orders"));
    if (!receipt) throw new Problem(404, "Receipt not found.");
    return receipt;
  });
  routes.post("/payments/:id/refund", { summary: "Refund a payment, in full or in part", access: "refunds", status: 202, body: z.strictObject({ amount: paise.min(1), reason: text(300), idempotency_key: z.uuid() }) }, async ({ user, id, body }) =>
    s.db.transaction(async () => {
      const refund = await requestRefund(s, id, body.amount, body.reason, body.idempotency_key, user);
      await audit(s, user, "requested", "refund", refund, { payment: id, amount: body.amount, reason: body.reason });
      return { id: refund };
    }));

  routes.in("Payments for staff");
  routes.get("/admin/refunds", { summary: "All refunds", access: "refunds", query: z.object({ ...paging, status: z.enum(["", "pending", "processed", "failed"]).default("") }) }, async ({ query }) =>
    toPage(await s.db.all(
      `SELECT r.id, r.amount, r.reason, r.status, r.error, r.created_at, r.processed_at, o.id AS order_id, o.number AS order_number, u.name AS requested_by, count(*) OVER () AS full_count
       FROM refunds r JOIN orders o ON o.id = r.order_id LEFT JOIN users u ON u.id = r.requested_by WHERE $1 = '' OR r.status = $1 ORDER BY r.id DESC LIMIT $2 OFFSET $3`, query.status, query.per_page, (query.page - 1) * query.per_page), query));
  routes.post("/admin/refunds/:id/retry", { summary: "Try a failed refund again", access: "refunds", status: 202 }, async ({ user, id }) =>
    s.db.transaction(async () => {
      const refund = await s.db.get<{ status: string; amount: number; payment_id: number }>("SELECT * FROM refunds WHERE id = $1", id);
      if (!refund) throw new Problem(404, "Refund not found.");
      const { amount } = (await s.db.get<{ amount: number }>("SELECT amount FROM payments WHERE id = $1 FOR UPDATE", refund.payment_id))!;
      const { used } = (await s.db.get<{ used: number }>("SELECT coalesce(sum(amount), 0)::bigint AS used FROM refunds WHERE payment_id = $1 AND status <> 'failed'", refund.payment_id))!;
      if (refund.amount > amount - used) throw new Problem(409, "Another refund has been made in the meantime.");
      if (!(await s.db.run("UPDATE refunds SET status = 'pending', error = NULL, gateway_refund_id = NULL WHERE id = $1 AND status = 'failed'", id))) throw new Problem(409, "Only a failed refund can be tried again.");
      await enqueue(s, "refund", { id });
      await audit(s, user, "tried again", "refund", id);
    }));
  routes.get("/admin/reconciliation", { summary: "Payments and orders that don't match", access: "refunds" }, async () => ({
    paid_without_order: await s.db.all(
      `SELECT p.gateway_payment_id, p.amount, o.id AS order_id, o.number, o.status FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE p.status = 'captured' AND o.status IN ('pending_payment', 'expired', 'cancelled') AND p.amount > coalesce((SELECT sum(amount) FROM refunds WHERE payment_id = p.id AND status <> 'failed'), 0) ORDER BY p.id DESC LIMIT 100`),
    order_without_payment: await s.db.all(
      `SELECT o.id AS order_id, o.number, o.status, o.total FROM orders o WHERE o.paid_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.status = 'captured' AND p.amount = o.total) ORDER BY o.id DESC LIMIT 100`),
    failed_refunds: await s.db.all("SELECT r.id, r.amount, r.error, o.id AS order_id, o.number FROM refunds r JOIN orders o ON o.id = r.order_id WHERE r.status = 'failed' ORDER BY r.id DESC LIMIT 100"),
    waiting_notifications: (await s.db.get<{ n: number }>("SELECT count(*) AS n FROM payment_webhooks WHERE processed_at IS NULL AND received_at < now() - interval '5 minutes'"))!.n,
  }));
}
