import { randomBytes } from "node:crypto";
import express from "express";
import { hmac } from "../core/crypto.ts";
import type { GatewayPayment, GatewayRefund } from "./gateway.ts";

export const SIMULATOR_KEYS = { keyId: "simulated_key", keySecret: "simulated_secret", webhookSecret: "simulated_webhook_secret" };
const newId = (kind: string) => `${kind}_${randomBytes(8).toString("hex")}`;

/**
 * Behaves like Razorpay's test mode for the parts this shop uses, including signatures and notifications. No money is involved.
 * The switches let tests cause the failures that a real gateway causes only rarely.
 */
export class Simulator {
  readonly orders = new Map<string, { id: string; amount: number; receipt: string }>();
  readonly payments = new Map<string, GatewayPayment>();
  readonly refunds = new Map<string, GatewayRefund>();
  down = false;
  refuseRefunds = false;
  dropRefundAnswer = false; // the refund happens, but the answer is lost
  webhooks: "send" | "hold" = "send";
  readonly held: (() => Promise<Response>)[] = [];
  notify = ""; // the shop's webhook address
  onError: (error: unknown) => void = () => {};

  /** What the customer does on the payment page. */
  async pay(orderId: string, method: string, outcome: "success" | "failure" | "pending") {
    const order = this.orders.get(orderId);
    if (!order) throw new Error("Unknown order");
    const payment: GatewayPayment = {
      id: newId("pay"), order_id: order.id, amount: order.amount, currency: "INR", method,
      status: outcome === "success" ? "captured" : outcome === "failure" ? "failed" : "created",
      error_description: outcome === "failure" ? "The bank declined the payment." : null,
    };
    this.payments.set(payment.id, payment);
    if (outcome !== "pending") await this.send(`payment.${payment.status}`, { payment: { entity: payment } });
    return this.signed(payment);
  }
  /** A bank that takes its time: a pending payment succeeds later. */
  async settle(id: string) {
    const payment = this.payments.get(id)!;
    payment.status = "captured";
    await this.send("payment.captured", { payment: { entity: payment } });
  }
  private signed(payment: GatewayPayment) {
    return {
      status: payment.status, error: payment.error_description, gateway_order_id: payment.order_id, gateway_payment_id: payment.id,
      ...(payment.status === "failed" ? {} : { signature: hmac(SIMULATOR_KEYS.keySecret, `${payment.order_id}|${payment.id}`) }),
    };
  }
  async send(event: string, payload: object) {
    const body = JSON.stringify({ entity: "event", event, payload });
    const headers = { "Content-Type": "application/json", "X-Razorpay-Signature": hmac(SIMULATOR_KEYS.webhookSecret, body), "X-Razorpay-Event-Id": newId("evt") };
    const deliver = () => fetch(this.notify, { method: "POST", headers, body });
    if (this.webhooks === "hold") this.held.push(deliver);
    else await deliver().catch(this.onError);
  }

  router() {
    const app = express.Router();
    const refuse = (res: express.Response, status: number, description: string) => void res.status(status).json({ error: { code: "BAD_REQUEST_ERROR", description } });
    app.use(express.json(), (req, res, go) => {
      if (this.down) return refuse(res, 503, "Down for a test");
      const wanted = `Basic ${Buffer.from(`${SIMULATOR_KEYS.keyId}:${SIMULATOR_KEYS.keySecret}`).toString("base64")}`;
      if (req.get("Authorization") !== wanted) return refuse(res, 401, "Authentication failed");
      go();
    });
    app.post("/orders", (req, res) => {
      const order = { id: newId("order"), amount: req.body.amount, receipt: req.body.receipt };
      this.orders.set(order.id, order);
      res.json(order);
    });
    app.get("/orders/:id/payments", (req, res) => void res.json({ items: [...this.payments.values()].filter((p) => p.order_id === req.params.id) }));
    app.param("payment", (_req, res, go, id: string) => (this.payments.has(id) ? go() : refuse(res, 400, "The id provided does not exist")));
    app.get("/payments/:payment", (req, res) => void res.json(this.payments.get(req.params.payment)));
    app.post("/payments/:payment/capture", (req, res) => {
      const payment = this.payments.get(req.params.payment)!;
      payment.status = "captured";
      res.json(payment);
    });
    app.get("/payments/:payment/refunds", (req, res) => void res.json({ items: [...this.refunds.values()].filter((r) => r.payment_id === req.params.payment) }));
    app.post("/payments/:payment/refund", (req, res) => {
      const payment = this.payments.get(req.params.payment)!;
      const done = [...this.refunds.values()].filter((r) => r.payment_id === payment.id).reduce((sum, r) => sum + r.amount, 0);
      if (this.refuseRefunds) return refuse(res, 400, "Your account does not have enough balance to carry out the refund operation.");
      if (payment.status !== "captured" || done + req.body.amount > payment.amount) return refuse(res, 400, "The refund amount is greater than the amount left.");
      const refund: GatewayRefund = { id: newId("rfnd"), payment_id: payment.id, amount: req.body.amount, receipt: req.body.receipt, status: "processed" };
      this.refunds.set(refund.id, refund);
      if (this.dropRefundAnswer) return void req.socket.destroy();
      res.json(refund);
    });
    return app;
  }
}
