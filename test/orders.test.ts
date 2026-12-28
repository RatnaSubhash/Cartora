import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { hmac } from "../server/core/crypto.ts";
import { expireOrders, reconcile } from "../server/modules/payments.ts";
import { open } from "./helpers.ts";

const w = await open();
const { db, simulator } = w;
const staff = await w.person("order_manager");
const count = async (sql: string, ...values: unknown[]) => (await db.get<{ n: number }>(`SELECT count(*) AS n FROM ${sql}`, ...values))!.n;

test("from the bag to a paid order with invoice, message and stock", async () => {
  const asha = await w.person();
  const { variant } = await w.product({ price: 118_000 });
  const id = await w.order(asha, variant, 2);
  assert.equal(await w.status(id), "pending_payment");
  assert.deepEqual(await w.stock(variant), { on_hand: 5, reserved: 2 }, "kept for the customer while paying");
  assert.equal((await asha.get("/cart")).data.items.length, 0);
  assert.equal((await asha.get(`/orders/${id}/invoice`)).status, 404, "no invoice before the payment");

  const answer = await simulator.pay(await w.start(asha, id), "upi", "success");
  await w.work();
  assert.equal(await w.status(id), "confirmed");
  assert.deepEqual(await w.stock(variant), { on_hand: 3, reserved: 0 });
  const { data: order } = await asha.get(`/orders/${id}`);
  assert.deepEqual(order.payments.map((p: any) => [p.status, p.amount, p.gateway_payment_id]), [["captured", 236_000, answer.gateway_payment_id]]);
  const { data: invoice } = await asha.get(`/orders/${id}/invoice`);
  assert.match(invoice.number, /^INV\/\d{4}\/\d{6}$/);
  assert.ok(invoice.number.length <= 16);
  assert.deepEqual([invoice.total, invoice.tax, invoice.items[0].cgst, invoice.items[0].igst], [236_000, 36_000, 18_000, 0]);
  assert.match((await asha.get(`/payments/${order.payments[0].id}/receipt`)).data.number, /^RCT\//);
  assert.ok(w.messages.some((m) => m.to === asha.email && /is confirmed/.test(m.subject)));
});

test("the last pieces go to exactly as many buyers", async () => {
  const { variant } = await w.product({ stock: 3 });
  const buyers = await Promise.all(Array.from({ length: 8 }, () => w.person()));
  await Promise.all(buyers.map((b) => b.post("/cart/items", { items: [{ variant_id: variant, quantity: 1 }] })));
  const inputs = await Promise.all(buyers.map((b) => w.orderInput(b)));
  const results = await Promise.all(buyers.map((b, i) => b.post("/orders", inputs[i])));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 201, 201, 409, 409, 409, 409, 409]);
  assert.match(results.find((r) => r.status === 409)!.error!, /sold out/);
  assert.deepEqual(await w.stock(variant), { on_hand: 3, reserved: 3 });
});

test("orders with the same products in another order don't block each other", async () => {
  const [a, b] = [await w.product({ stock: 50 }), await w.product({ stock: 50 })];
  const buyers = await Promise.all(Array.from({ length: 8 }, () => w.person()));
  const inputs = await Promise.all(buyers.map(async (buyer, i) => {
    const items = [a, b].map((p) => ({ variant_id: p.variant, quantity: 1 }));
    await buyer.post("/cart/items", { items: i % 2 ? items : items.reverse() });
    return w.orderInput(buyer);
  }));
  const results = await Promise.all(buyers.map((buyer, i) => buyer.post("/orders", inputs[i])));
  assert.ok(results.every((r) => r.status === 201));
  assert.equal((await w.stock(a.variant))!.reserved, 8);
});

test("a double click or a retry places one order", async () => {
  const asha = await w.person();
  const { variant } = await w.product();
  await asha.post("/cart/items", { items: [{ variant_id: variant, quantity: 1 }] });
  const input = await w.orderInput(asha);
  const [one, two] = await Promise.all([asha.post("/orders", input), asha.post("/orders", input)]);
  assert.equal(one.data.id, two.data.id);
  assert.equal((await asha.post("/orders", input)).data.repeated, true);
  assert.equal((await w.stock(variant))!.reserved, 1);
  const other = await asha.post("/orders", { ...input, total: input.total + 1 });
  assert.deepEqual([other.status, other.code], [409, "already_ordered"]);
});

test("nothing is ordered if a price changed, a product sold out or the address is wrong", async () => {
  const asha = await w.person();
  const [a, b] = [await w.product(), await w.product({ stock: 1 })];
  await asha.post("/cart/items", { items: [a, b].map((p) => ({ variant_id: p.variant, quantity: 1 })) });
  const input = await w.orderInput(asha);
  await db.run("UPDATE product_variants SET price = price + 1000 WHERE id = $1", a.variant);
  assert.equal((await asha.post("/orders", input)).code, "price_changed");
  await w.order(await w.person(), b.variant);
  assert.match((await asha.post("/orders", { ...input, total: input.total + 1000 })).error!, /sold out/);
  assert.equal((await w.stock(a.variant))!.reserved, 0, "the other product is not kept either");
  const stranger = await w.person();
  assert.equal((await asha.post("/orders", { ...input, address_id: stranger.address })).status, 400);
  assert.equal((await asha.get("/cart")).data.unavailable.length, 1);
  await db.run("UPDATE products SET active = false WHERE id = $1", a.id);
  assert.equal((await asha.post("/orders", input)).status, 409);
  await w.rules({ delivery_pins: ["11"] });
  assert.equal((await asha.post("/orders", input)).code, "no_delivery");
  await w.rules({});
  assert.equal(await count("orders WHERE user_id = $1", asha.id), 0);
});

test("the browser can't confirm a payment by itself", async () => {
  const asha = await w.person();
  const { variant } = await w.product();
  const id = await w.order(asha, variant);
  const gateway_order_id = await w.start(asha, id);
  assert.equal((await asha.post("/payments/verify", { gateway_order_id, gateway_payment_id: "pay_1", signature: hmac("guess", `${gateway_order_id}|pay_1`) })).code, "bad_signature");
  // a genuine signature for another, cheaper order
  const cheap = await w.order(asha, (await w.product({ price: 1000 })).variant);
  const paid = await simulator.pay(await w.start(asha, cheap), "upi", "success");
  assert.equal((await asha.post("/payments/verify", { gateway_order_id, gateway_payment_id: paid.gateway_payment_id, signature: paid.signature })).code, "bad_signature");
  // a payment that is only pending
  const pending = await simulator.pay(gateway_order_id, "netbanking", "pending");
  const answer = await asha.post("/payments/verify", { gateway_order_id, gateway_payment_id: pending.gateway_payment_id, signature: pending.signature });
  assert.deepEqual([answer.status, answer.data.status], [200, "pending_payment"]);
  assert.equal((await (await w.person()).post("/payments/verify", { gateway_order_id, gateway_payment_id: "x", signature: "x" })).status, 404);
  await assert.rejects(db.run("UPDATE orders SET status = 'confirmed' WHERE id = $1", id), "the database refuses it too");
  // the bank finally agrees
  await simulator.settle(pending.gateway_payment_id);
  await w.work();
  assert.equal(await w.status(id), "confirmed");
});

test("notifications: forged, repeated, late, and at the same time as the browser", async () => {
  const asha = await w.person();
  const { variant } = await w.product();
  const id = await w.order(asha, variant);
  const gateway_order_id = await w.start(asha, id);
  const payload = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_forged", order_id: gateway_order_id, status: "captured", amount: 100_000, currency: "INR", method: "upi" } } } });
  const send = (signature: string, event = "evt_1") => fetch(`${w.base}/api/payments/webhook`, { method: "POST", body: payload, headers: { "X-Razorpay-Signature": signature, "X-Razorpay-Event-Id": event } });
  assert.equal((await send(hmac("guess", payload))).status, 400);
  await w.work();
  assert.equal(await w.status(id), "pending_payment");

  simulator.webhooks = "hold";
  const paid = await simulator.pay(gateway_order_id, "card", "success");
  const [deliver] = simulator.held.splice(0);
  simulator.webhooks = "send";
  const verify = () => asha.post("/payments/verify", { gateway_order_id, gateway_payment_id: paid.gateway_payment_id, signature: paid.signature });
  await Promise.all([verify(), verify(), deliver!(), deliver!()]);
  await Promise.all([w.work(), w.work(), verify()]);
  assert.equal(await w.status(id), "confirmed");
  assert.equal(await count("payments WHERE order_id = $1", id), 1);
  assert.equal(await count("invoices WHERE order_id = $1", id), 1);
  assert.equal(await count("refunds WHERE order_id = $1", id), 0);
  assert.deepEqual(await w.stock(variant), { on_hand: 4, reserved: 0 });
  assert.equal(w.messages.filter((m) => m.to === asha.email && /confirmed/.test(m.subject)).length, 1);
});

test("a lost notification is found by asking the gateway", async () => {
  const asha = await w.person();
  const id = await w.order(asha, (await w.product()).variant);
  simulator.webhooks = "hold";
  await simulator.pay(await w.start(asha, id), "upi", "success");
  simulator.held.length = 0;
  simulator.webhooks = "send";
  await db.run("UPDATE orders SET placed_at = now() - interval '2 minutes' WHERE id = $1", id);
  await reconcile(w.s);
  assert.equal(await w.status(id), "confirmed");
});

test("a failed payment can be tried again for the same order", async () => {
  const asha = await w.person();
  const id = await w.order(asha, (await w.product()).variant);
  const gateway = await w.start(asha, id);
  await simulator.pay(gateway, "card", "failure");
  await w.work();
  assert.equal(await w.status(id), "pending_payment");
  assert.equal(await w.start(asha, id), gateway);
  await simulator.pay(gateway, "upi", "success");
  await w.work();
  assert.equal(await w.status(id), "confirmed");
  assert.deepEqual((await asha.get(`/orders/${id}`)).data.payments.map((p: any) => p.status), ["failed", "captured"]);
  assert.equal((await asha.post("/payments/create", { order_id: id })).code, "already_paid");
});

test("paying twice sends the second payment back", async () => {
  const asha = await w.person();
  const { variant } = await w.product();
  const id = await w.order(asha, variant);
  const gateway = await w.start(asha, id);
  await Promise.all([simulator.pay(gateway, "upi", "success"), simulator.pay(gateway, "card", "success")]);
  await Promise.all([w.work(), w.work()]);
  await w.work();
  const { data } = await asha.get(`/orders/${id}`);
  assert.equal(data.status, "confirmed");
  assert.deepEqual(data.refunds.map((r: any) => [r.status, r.amount]), [["processed", 100_000]]);
  assert.equal((await w.stock(variant))!.on_hand, 4);
});

test("an unpaid order runs out, and a payment after that is sent back", async () => {
  const asha = await w.person();
  const { variant } = await w.product({ stock: 1 });
  const id = await w.order(asha, variant);
  const gateway = await w.start(asha, id);
  await db.run("UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1", id);
  assert.equal((await asha.post("/payments/create", { order_id: id })).code, "closed");
  await Promise.all([expireOrders(w.s), expireOrders(w.s)]);
  assert.equal(await w.status(id), "expired");
  assert.deepEqual(await w.stock(variant), { on_hand: 1, reserved: 0 });
  assert.equal((await asha.get("/cart")).data.items.length, 1, "back in the bag");
  await simulator.pay(gateway, "upi", "success");
  await w.work();
  const { data } = await asha.get(`/orders/${id}`);
  assert.deepEqual([data.status, data.refunds[0].status, data.refunds[0].amount], ["expired", "processed", 100_000]);
});

test("money that arrived just before the time ran out still counts", async () => {
  const asha = await w.person();
  const id = await w.order(asha, (await w.product()).variant);
  simulator.webhooks = "hold";
  await simulator.pay(await w.start(asha, id), "upi", "success");
  simulator.webhooks = "send";
  await db.run("UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1", id);
  simulator.down = true;
  await expireOrders(w.s);
  assert.equal(await w.status(id), "pending_payment", "waits while the gateway can't be asked");
  simulator.down = false;
  await expireOrders(w.s);
  assert.equal(await w.status(id), "confirmed");
  for (const deliver of simulator.held.splice(0)) await deliver();
  await w.work();
  assert.equal(await count("refunds WHERE order_id = $1", id), 0);
});

test("while the gateway is down the shop goes on, and nothing is lost", async () => {
  const asha = await w.person();
  const { variant } = await w.product();
  const id = await w.order(asha, variant);
  simulator.down = true;
  const refused = await asha.post("/payments/create", { order_id: id });
  assert.deepEqual([refused.status, refused.code], [503, "gateway_down"]);
  assert.equal((await asha.get("/products")).status, 200);
  simulator.down = false;
  const gateway = await w.start(asha, id);
  const paid = await simulator.pay(gateway, "upi", "success");
  simulator.down = true;
  assert.equal((await asha.post("/payments/verify", { gateway_order_id: gateway, gateway_payment_id: paid.gateway_payment_id, signature: paid.signature })).status, 200);
  await w.work(); // the signed notification is enough
  assert.equal(await w.status(id), "confirmed");
  // cancelling still works; the refund waits
  assert.equal((await asha.post(`/orders/${id}/cancel`, { reason: "Changed my mind" })).status, 204);
  await w.work();
  assert.equal((await asha.get(`/orders/${id}`)).data.refunds[0].status, "pending");
  simulator.down = false;
  await db.run("UPDATE jobs SET run_at = now()");
  await w.work();
  assert.equal((await asha.get(`/orders/${id}`)).data.refunds[0].status, "processed");
  assert.deepEqual(await w.stock(variant), { on_hand: 5, reserved: 0 });
});

test("a refund whose answer got lost is not sent twice", async () => {
  const asha = await w.person();
  const id = await w.bought(asha, (await w.product()).variant);
  await asha.post(`/orders/${id}/cancel`, { reason: "No longer needed" });
  simulator.dropRefundAnswer = true;
  await w.work();
  simulator.dropRefundAnswer = false;
  await db.run("UPDATE jobs SET run_at = now()");
  await w.work();
  const { data } = await asha.get(`/orders/${id}`);
  assert.equal(data.refunds[0].status, "processed");
  assert.equal([...simulator.refunds.values()].filter((r) => r.payment_id === data.payments[0].gateway_payment_id).length, 1);
});

test("staff refunds: never more than was paid, repeated safely, retried after a refusal", async () => {
  const asha = await w.person();
  const id = await w.bought(asha, (await w.product()).variant);
  const payment = (await staff.get(`/admin/orders/${id}`)).data.payments[0].id;
  const refund = (amount: number, idempotency_key = randomUUID()) => staff.post(`/payments/${payment}/refund`, { amount, reason: "Scratched", idempotency_key });
  assert.equal((await refund(100_001)).status, 409);
  const key = randomUUID();
  const [one, two] = await Promise.all([refund(30_000, key), refund(30_000, key)]);
  assert.deepEqual([one.status, one.data.id], [202, two.data.id]);
  assert.deepEqual((await Promise.all([refund(50_000), refund(50_000)])).map((r) => r.status).sort(), [202, 409]);
  simulator.refuseRefunds = true;
  await w.work();
  const { items } = (await staff.get("/admin/refunds?status=failed")).data;
  assert.equal(items.filter((r: any) => r.order_id === id).length, 2);
  assert.ok((await staff.get("/admin/reconciliation")).data.failed_refunds.length >= 2);
  simulator.refuseRefunds = false;
  for (const r of items) assert.equal((await staff.post(`/admin/refunds/${r.id}/retry`)).status, 202);
  await w.work();
  assert.deepEqual((await staff.get(`/admin/orders/${id}`)).data.refunds.map((r: any) => r.status), ["processed", "processed"]);
  assert.equal((await asha.post(`/payments/${payment}/refund`, { amount: 1, reason: "x", idempotency_key: randomUUID() })).status, 403);
});

test("cancelling gives stock and money back once, and not after sending", async () => {
  const asha = await w.person();
  const { variant } = await w.product();
  const id = await w.bought(asha, variant, 2);
  const results = await Promise.all([1, 2, 3].map(() => asha.post(`/orders/${id}/cancel`, { reason: "Too late" })));
  assert.deepEqual(results.map((r) => r.status).sort(), [204, 409, 409]);
  await w.work();
  assert.deepEqual(await w.stock(variant), { on_hand: 5, reserved: 0 });
  assert.deepEqual((await asha.get(`/orders/${id}`)).data.refunds.map((r: any) => r.amount), [200_000]);
  const sent = await w.bought(asha, variant);
  await staff.post(`/admin/orders/${sent}/ship`, {});
  assert.equal((await asha.post(`/orders/${sent}/cancel`, { reason: "x" })).status, 409);
  const unpaid = await w.order(asha, variant);
  assert.equal((await asha.post(`/orders/${unpaid}/cancel`, { reason: "x" })).status, 204);
  assert.equal((await asha.get("/cart")).data.items.length, 1);
});

test("delivery and return, with the discount taken into account", async () => {
  const asha = await w.person();
  const { variant } = await w.product({ price: 100_000 });
  await db.insert("coupons", { code: "TEN", percent: 10, starts_at: new Date(0), ends_at: new Date(Date.now() + 1e9) });
  await asha.post("/cart/items", { items: [{ variant_id: variant, quantity: 2 }] });
  assert.equal((await asha.put("/cart/coupon", { code: "ten" })).data.total, 180_000);
  const { data: { id } } = await asha.post("/orders", await w.orderInput(asha));
  await simulator.pay(await w.start(asha, id), "upi", "success");
  await w.work();
  assert.equal((await staff.post(`/admin/orders/${id}/pack`)).status, 204);
  const [x, y] = await Promise.all([1, 2].map(() => staff.post(`/admin/orders/${id}/ship`, {})));
  assert.deepEqual([x!.status, y!.status].sort(), [201, 409]);
  const track = (await asha.get(`/orders/${id}`)).data.shipments[0];
  assert.match(track.tracking_id, /^SIM/);
  assert.equal((await staff.put(`/admin/shipments/${track.id}`, { status: "out_for_delivery" })).status, 409, "not picked up yet");
  for (const status of ["in_transit", "out_for_delivery", "delivered"]) assert.equal((await staff.put(`/admin/shipments/${track.id}`, { status })).status, 204);
  assert.equal((await staff.put(`/admin/shipments/${track.id}`, { status: "failed" })).status, 409);

  const { items } = (await asha.get(`/orders/${id}`)).data;
  assert.equal((await asha.post(`/orders/${id}/return`, { reason: "Broken", items: [{ item: items[0].id, quantity: 3 }] })).status, 400);
  assert.equal((await asha.post(`/orders/${id}/return`, { reason: "Broken", items: [{ item: items[0].id, quantity: 1 }] })).status, 201);
  const back = (await staff.get(`/admin/orders/${id}`)).data.return;
  assert.equal((await staff.post(`/admin/returns/${back.id}/receive`, { restock: true })).status, 409, "not approved yet");
  assert.equal((await staff.post(`/admin/returns/${back.id}/approve`, {})).status, 204);
  const results = await Promise.all([1, 2].map(() => staff.post(`/admin/returns/${back.id}/receive`, { restock: true })));
  assert.deepEqual(results.map((r) => r.status).sort(), [204, 409]);
  await w.work();
  const { data: order } = await asha.get(`/orders/${id}`);
  assert.deepEqual(order.refunds.map((r: any) => [r.amount, r.status]), [[90_000, "processed"]]);
  assert.deepEqual(await w.stock(variant), { on_hand: 4, reserved: 0 });
  const late = await w.delivered(asha, variant, staff);
  await db.run("UPDATE orders SET delivered_at = now() - interval '8 days' WHERE id = $1", late);
  const item = (await asha.get(`/orders/${late}`)).data.items[0].id;
  assert.match((await asha.post(`/orders/${late}/return`, { reason: "x", items: [{ item, quantity: 1 }] })).error!, /within 7 days/);
});

test("coupons: time, minimum, number of uses", async () => {
  const { variant } = await w.product();
  const coupon = (change: object) => db.insert("coupons", { code: `C${randomUUID().slice(0, 8).toUpperCase()}`, amount: 1000, starts_at: new Date(0), ends_at: new Date(Date.now() + 1e9), ...change });
  const people = await Promise.all(Array.from({ length: 4 }, () => w.person()));
  const id = await coupon({ usage_limit: 1 });
  await db.run("UPDATE inventory SET on_hand = 50 WHERE variant_id = $1", variant);
  const inputs: object[] = [];
  for (const p of people) {
    await p.post("/cart/items", { items: [{ variant_id: variant, quantity: 1 }] });
    await db.run("UPDATE carts SET coupon_id = $2 WHERE user_id = $1", p.id, id);
    inputs.push(await w.orderInput(p));
  }
  const results = await Promise.all(people.map((p, i) => p.post("/orders", inputs[i])));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 400, 400, 400], "the last use goes to one buyer");
  const asha = await w.person();
  await asha.post("/cart/items", { items: [{ variant_id: variant, quantity: 1 }] });
  for (const [change, message] of [[{ ends_at: new Date(1000) }, /expired/], [{ starts_at: new Date(Date.now() + 1e8) }, /doesn't exist/], [{ min_subtotal: 200_000 }, /works from ₹2,000/], [{ active: false }, /doesn't exist/]] as const) {
    const { code } = (await db.get<{ code: string }>("SELECT code FROM coupons WHERE id = $1", await coupon(change)))!;
    assert.match((await asha.put("/cart/coupon", { code })).error!, message);
  }
});

test("invoice numbers have no gaps, even when payments arrive together", async () => {
  const { variant } = await w.product({ stock: 50 });
  const people = await Promise.all(Array.from({ length: 6 }, () => w.person()));
  const ids = await Promise.all(people.map((p) => w.order(p, variant)));
  const gateways = await Promise.all(people.map((p, i) => w.start(p, ids[i]!)));
  await Promise.all(gateways.map((g) => simulator.pay(g, "upi", "success")));
  await Promise.all([w.work(), w.work(), w.work()]);
  const numbers = (await db.all<{ number: string }>("SELECT number FROM invoices ORDER BY number")).map((i) => Number(i.number.slice(-6)));
  assert.deepEqual(numbers, numbers.map((_, i) => i + 1));
  assert.equal(numbers.length, await count("orders WHERE paid_at IS NOT NULL"));
});

test("in the end everything adds up", async () => {
  await w.work();
  const wrong = await db.all(
    `SELECT i.variant_id FROM inventory i WHERE i.reserved <> coalesce((SELECT sum(x.quantity) FROM order_items x JOIN orders o ON o.id = x.order_id WHERE x.variant_id = i.variant_id AND o.status = 'pending_payment'), 0)`);
  assert.deepEqual(wrong, [], "stock is kept only for orders that wait for payment");
  const { data } = await staff.get("/admin/reconciliation");
  assert.deepEqual([data.paid_without_order, data.order_without_payment, data.failed_refunds], [[], [], []]);
  assert.equal(await count("jobs WHERE failed_at IS NOT NULL"), 0);
});
