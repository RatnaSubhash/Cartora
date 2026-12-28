import { hmac, same } from "../core/crypto.ts";
import { Problem } from "../core/problem.ts";

export interface GatewayPayment {
  id: string;
  order_id: string;
  status: "created" | "authorized" | "captured" | "refunded" | "failed";
  method: string;
  amount: number;
  currency: string;
  error_description?: string | null;
}
export interface GatewayRefund {
  id: string;
  payment_id: string;
  amount: number;
  receipt: string | null;
  status: "pending" | "processed" | "failed";
}

/** Razorpay's REST API. The simulator answers the same requests, so the demo and the tests run this code too. */
export class Gateway {
  readonly keyId: string;
  readonly simulated: boolean;
  private readonly keySecret: string;
  private readonly webhookSecret: string;
  private readonly url: string;

  constructor(options: { keyId: string; keySecret: string; webhookSecret: string; url?: string }) {
    this.keyId = options.keyId;
    this.keySecret = options.keySecret;
    this.webhookSecret = options.webhookSecret;
    this.url = options.url ?? "https://api.razorpay.com/v1";
    this.simulated = options.url !== undefined;
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: object): Promise<T> {
    // Reading can be repeated freely. Anything that changes something is repeated only by callers that check first.
    for (let attempt = 1; ; attempt++) {
      let problem: string;
      try {
        const answer = await fetch(this.url + path, {
          method,
          headers: { Authorization: `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`).toString("base64")}`, "Content-Type": "application/json" },
          ...(body && { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(10_000),
        });
        if (answer.ok) return (await answer.json()) as T;
        const { error } = (await answer.json().catch(() => ({}))) as { error?: { description?: string } };
        problem = error?.description ?? `status ${answer.status}`;
        if (answer.status < 500 && answer.status !== 429) throw new GatewayRefusal(problem);
      } catch (error) {
        if (error instanceof GatewayRefusal) throw error;
        problem = String(error);
      }
      if (method === "POST" || attempt === 3) throw new GatewayDown(problem);
      await new Promise((done) => setTimeout(done, 150 * attempt));
    }
  }

  createOrder(amount: number, receipt: string): Promise<{ id: string }> {
    return this.call("POST", "/orders", { amount, currency: "INR", receipt, payment_capture: 1 });
  }
  payment(id: string): Promise<GatewayPayment> {
    return this.call("GET", `/payments/${encodeURIComponent(id)}`);
  }
  async paymentsFor(gatewayOrder: string): Promise<GatewayPayment[]> {
    return (await this.call<{ items: GatewayPayment[] }>("GET", `/orders/${encodeURIComponent(gatewayOrder)}/payments`)).items;
  }
  capture(payment: GatewayPayment): Promise<GatewayPayment> {
    return this.call("POST", `/payments/${encodeURIComponent(payment.id)}/capture`, { amount: payment.amount, currency: "INR" });
  }
  async refundsFor(payment: string): Promise<GatewayRefund[]> {
    return (await this.call<{ items: GatewayRefund[] }>("GET", `/payments/${encodeURIComponent(payment)}/refunds`)).items;
  }
  refund(payment: string, amount: number, receipt: string): Promise<GatewayRefund> {
    return this.call("POST", `/payments/${encodeURIComponent(payment)}/refund`, { amount, receipt });
  }

  /** Proves that the browser's message about a payment came from the gateway. */
  signedPayment(gatewayOrder: string, payment: string, signature: string): boolean {
    return same(hmac(this.keySecret, `${gatewayOrder}|${payment}`), signature);
  }
  signedWebhook(body: Buffer, signature: string): boolean {
    return same(hmac(this.webhookSecret, body), signature);
  }
}

export class GatewayDown extends Problem {
  constructor(detail: string) {
    super(503, "The payment service is not answering. No second payment will be taken. Please try again in a moment.", "gateway_down");
    this.cause = detail;
  }
}
/** The gateway understood the request and said no. Trying again would not help. */
export class GatewayRefusal extends Problem {
  constructor(detail: string) {
    super(502, "The payment service didn't accept this. Nothing was charged. Please contact us if it happens again.", "gateway_refused");
    this.cause = detail;
  }
}
