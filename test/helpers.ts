import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import express from "express";
import { HANDLERS, createApp } from "../server/app.ts";
import { Vault, hashPassword } from "../server/core/crypto.ts";
import { connect, temporary } from "../server/core/db.ts";
import { workOnce } from "../server/core/jobs.ts";
import { createMetrics, silence } from "../server/core/log.ts";
import { folderStorage } from "../server/core/storage.ts";
import { Cache, memoryStore } from "../server/core/store.ts";
import { simulatedCourier } from "../server/integrations/courier.ts";
import { Gateway } from "../server/integrations/gateway.ts";
import type { Message } from "../server/integrations/messages.ts";
import { SIMULATOR_KEYS, Simulator } from "../server/integrations/simulator.ts";
import { Settings } from "../server/modules/settings.ts";
import type { Shop } from "../server/shop.ts";

export const PASSWORD = "correct horse battery";
const HASH = await hashPassword(PASSWORD);

/** With TEST_DATABASE_URL the tests use a new database on a real server, otherwise PostgreSQL inside this program. */
async function database() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return temporary();
  const name = `test_${randomUUID().replaceAll("-", "")}`;
  const server = connect(url, 1);
  await server.run(`CREATE DATABASE ${name}`);
  await server.close();
  after(async () => {
    const server = connect(url, 1);
    await server.run(`DROP DATABASE ${name} WITH (FORCE)`);
    await server.close();
  });
  return connect(Object.assign(new URL(url), { pathname: `/${name}` }).href, 10);
}

/** A complete shop with its own database and a simulated gateway. Nothing runs in the background: call `work()`. */
export async function open(change: Partial<Shop> = {}) {
  silence();
  const folder = mkdtempSync(join(tmpdir(), "cartora-test-"));
  const db = await database();
  await db.migrate();
  const store = memoryStore();
  const simulator = new Simulator();
  const gatewayServer = express().use("/v1", simulator.router()).listen(0, "127.0.0.1");
  await new Promise((done) => gatewayServer.once("listening", done));
  const messages: Message[] = [];
  const s: Shop = {
    db, store, cache: new Cache(store), storage: folderStorage(folder), vault: new Vault("test"), courier: simulatedCourier,
    gateway: new Gateway({ ...SIMULATOR_KEYS, url: `http://127.0.0.1:${(gatewayServer.address() as AddressInfo).port}/v1` }),
    send: async (m) => void messages.unshift(m), metrics: createMetrics(), staffTwoStep: false, https: false, proxies: 0, perMinute: 1_000_000, metricsToken: "metrics", ...change,
  };
  const server = createApp(s).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  simulator.notify = `${base}/api/payments/webhook`;
  simulator.onError = (e) => {
    throw e;
  };
  after(async () => {
    for (const x of [server, gatewayServer]) {
      x.closeAllConnections();
      await new Promise((done) => x.close(done));
    }
    await store.close();
    await db.close();
    rmSync(folder, { recursive: true, force: true });
  });

  /** A browser with its own cookie. */
  function client() {
    let cookie = "";
    async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
      const raw = body instanceof Uint8Array || typeof body === "string";
      const response = await fetch(base + path, {
        method, headers: { "X-Requested-With": "cartora", cookie, "Content-Type": typeof body === "string" ? "text/csv" : raw ? "image/png" : "application/json", ...headers },
        body: raw ? (body as Uint8Array<ArrayBuffer> | string) : body ? JSON.stringify(body) : null,
      });
      const set = response.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0]!;
      const data = response.headers.get("content-type")?.includes("json") ? await response.json() : await response.text();
      return { status: response.status, data: data as any, headers: response.headers, error: (data as any)?.error?.message as string | undefined, code: (data as any)?.error?.code as string | undefined };
    }
    return {
      call,
      get: (path: string) => call("GET", `/api${path}`),
      post: (path: string, body?: unknown) => call("POST", `/api${path}`, body),
      put: (path: string, body?: unknown) => call("PUT", `/api${path}`, body),
      delete: (path: string) => call("DELETE", `/api${path}`),
    };
  }

  let people = 0;
  async function person(role = "customer") {
    const email = `person${++people}@example.org`;
    const id = await db.insert("users", { email, name: `Person ${people}`, password_hash: HASH, role_id: role });
    const c = client();
    const { status } = await c.post("/auth/login", { contact: email, password: PASSWORD });
    if (status !== 200) throw new Error(`sign-in gave ${status}`);
    const address = await db.insert("addresses", { user_id: id, recipient: "Someone", phone: "+919000000000", line1: "12 Example Street", city: "Bengaluru", state: "Karnataka", pin: "560001" });
    return { ...c, id, email, address };
  }
  type Person = Awaited<ReturnType<typeof person>>;

  let products = 0;
  /** Returns the id of the product and of its variants. */
  async function product({ price = 100_000, stock = 5, gst = 18, list_price = null as number | null, variants = [{}] as Record<string, string>[], ...change } = {}) {
    const n = ++products;
    const category = (await db.get<{ id: number }>("SELECT id FROM categories LIMIT 1"))?.id ?? (await db.insert("categories", { name: "Things" }));
    const tax = (await db.get<{ id: number }>("SELECT id FROM tax_rules WHERE percent = $1", gst))!.id;
    const id = await db.insert("products", { name: `Thing ${n}`, category_id: category, description: "A thing.", hsn: "9102", tax_rule_id: tax, active: true, ...change });
    await db.insert("product_images", { product_id: id, photo: "ring.webp", position: 0 });
    const ids: number[] = [];
    for (const [i, attributes] of variants.entries()) {
      const v = await db.insert("product_variants", { product_id: id, sku: `T${n}-${i}`, attributes, price, list_price, position: i });
      await db.insert("inventory", { variant_id: v, on_hand: stock, low_at: 0 });
      ids.push(v);
    }
    await s.cache.clear("catalogue");
    return { id, variant: ids[0]!, variants: ids };
  }
  const stock = (variant: number) => db.get<{ on_hand: number; reserved: number }>("SELECT on_hand, reserved FROM inventory WHERE variant_id = $1", variant);
  const rules = (change: object) =>
    db.run("INSERT INTO settings (settings) VALUES ($1) ON CONFLICT (id) DO UPDATE SET settings = $1", JSON.stringify(Settings.parse({ shipping_fee: 0, ...change })));
  await rules({});

  const orderInput = async (who: Person) => ({ idempotency_key: randomUUID(), address_id: who.address, total: (await who.get("/cart")).data.total });
  /** Puts a product in the bag and orders it. Returns the id of the order. */
  async function order(who: Person, variant: number, quantity = 1): Promise<number> {
    await who.post("/cart/items", { items: [{ variant_id: variant, quantity }] });
    const placed = await who.post("/orders", await orderInput(who));
    if (placed.status !== 201) throw new Error(`order gave ${placed.status}: ${placed.error}`);
    return placed.data.id;
  }
  const start = async (who: Person, id: number) => (await who.post("/payments/create", { order_id: id })).data.gateway_order_id as string;
  async function work() {
    while (await workOnce(s, HANDLERS));
  }
  /** Orders and pays. */
  async function bought(who: Person, variant: number, quantity = 1): Promise<number> {
    const id = await order(who, variant, quantity);
    await simulator.pay(await start(who, id), "upi", "success");
    await work();
    return id;
  }
  async function delivered(who: Person, variant: number, staff: Person, quantity = 1): Promise<number> {
    const id = await bought(who, variant, quantity);
    await staff.post(`/admin/orders/${id}/ship`, {});
    const [shipment] = (await staff.get(`/admin/orders/${id}`)).data.shipments;
    await staff.put(`/admin/shipments/${shipment.id}`, { status: "delivered" });
    await work();
    return id;
  }
  const status = async (id: number) => (await db.get<{ status: string }>("SELECT status FROM orders WHERE id = $1", id))!.status;
  const codeFor = async (address: string) => {
    await work();
    return messages.find((m) => m.to === address && /\d{6}/.test(m.text))!.text.match(/\d{6}/)![0];
  };
  return { s, db, base, simulator, messages, client, person, product, stock, rules, orderInput, order, start, work, bought, delivered, status, codeFor };
}
