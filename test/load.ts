// Measures how fast the shop answers while many people use it (NFR-01, NFR-02, NFR-03).
//   LOAD_DATABASE_URL=postgres://... npm run load             the usual test
//   LOAD_DATABASE_URL=postgres://... npm run load -- 300 30   300 visitors for 30 seconds
// It makes a new database on that server, fills it, starts the real program, and removes the database afterwards.
// Orders are placed up to the payment, which belongs to the gateway.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { sha256 } from "../server/core/crypto.ts";
import { connect } from "../server/core/db.ts";

const [visitors = 100, seconds = 20] = process.argv.slice(2).map(Number);
const PRODUCTS = 10_000;
const CUSTOMERS = 5_000;
const ORDERS = 50_000;
const url = process.env.LOAD_DATABASE_URL;
if (!url) {
  console.error("Set LOAD_DATABASE_URL to a PostgreSQL server where a database may be created.");
  process.exit(1);
}

const name = `load_${randomUUID().replaceAll("-", "")}`;
const server = connect(url, 1);
await server.run(`CREATE DATABASE ${name}`);
const address = Object.assign(new URL(url), { pathname: `/${name}` }).href;
const db = connect(address, 2);
const port = 3900 + Math.floor(Math.random() * 90);
let shop: ReturnType<typeof spawn> | undefined;
let missed = false;

try {
  await db.migrate();
  const tokens = Array.from({ length: visitors }, () => randomBytes(32).toString("base64url"));
  await db.run("INSERT INTO categories (name) SELECT 'Category ' || n FROM generate_series(1, 30) n");
  await db.run("INSERT INTO categories (name, parent_id) SELECT 'Part ' || n, 1 + n % 30 FROM generate_series(1, 120) n");
  await db.run(
    `INSERT INTO products (name, category_id, description, hsn, tax_rule_id, active, featured, created_at)
     SELECT (ARRAY['Linen','Cotton','Leather','Silk','Wool','Silver'])[1 + n % 6] || ' ' || (ARRAY['shirt','watch','bag','ring','coat','scarf','lamp'])[1 + n % 7] || ' ' || n,
       31 + n % 120, 'A well-made product for every day, number ' || n || '.', '6204', (SELECT min(id) FROM tax_rules), true, n % 400 = 0, now() - make_interval(hours => n)
     FROM generate_series(1, $1::int) n`, PRODUCTS);
  await db.run("INSERT INTO product_images (product_id, photo, position) SELECT id, 'ring.webp', p FROM products, generate_series(0, 2) p");
  await db.run(
    `INSERT INTO product_variants (product_id, sku, attributes, price, position)
     SELECT id, id || '-' || size, jsonb_build_object('Size', size), 50000 + (id * 7919) % 5000000, position FROM products, unnest(ARRAY['S','M','L']) WITH ORDINALITY x (size, position)`);
  await db.run("INSERT INTO inventory (variant_id, on_hand) SELECT id, 1000 FROM product_variants");
  await db.run("INSERT INTO users (email, name, password_hash) SELECT 'load' || n || '@example.org', 'Load ' || n, 'none' FROM generate_series(1, $1::int) n", CUSTOMERS);
  await db.run("INSERT INTO addresses (user_id, recipient, phone, line1, city, state, pin) SELECT id, name, '+919000000000', '12 Example Street', 'Bengaluru', 'Karnataka', '560001' FROM users");
  await db.run("INSERT INTO reviews (product_id, user_id, stars, text, status) SELECT 1 + (id * 13) % 2000, id, 1 + id % 5, 'Good.', 'published' FROM users");
  await db.run(
    `INSERT INTO orders (number, user_id, idempotency_key, fingerprint, status, subtotal, discount, shipping, tax, total, address, placed_at, expires_at, paid_at)
     SELECT 'OLD-' || n, 1 + n % $2::int, gen_random_uuid(), '', 'delivered', 100000, 0, 0, 0, 100000, '{}', t, t, t FROM (SELECT n, now() - make_interval(mins => n * 10) AS t FROM generate_series(1, $1::int) n) x`, ORDERS, CUSTOMERS);
  await db.run("INSERT INTO sessions (token_hash, user_id, expires_at) SELECT h, n, now() + interval '1 hour' FROM unnest($1::text[]) WITH ORDINALITY x (h, n)", tokens.map(sha256));
  await db.run("ANALYZE");

  const program = spawn(process.execPath, ["server/main.ts"], {
    cwd: `${import.meta.dirname}/..`, stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, DATABASE_URL: address, PORT: String(port), HOST: "127.0.0.1", APP_SECRET: randomBytes(32).toString("hex"), REQUESTS_PER_MINUTE: "100000000", RAZORPAY_KEY_ID: "none", RAZORPAY_KEY_SECRET: "none", RAZORPAY_WEBHOOK_SECRET: "none" },
  });
  shop = program;
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; !(await fetch(`${base}/readyz`).then((r) => r.ok, () => false)); i++) {
    if (i > 100 || program.exitCode !== null) throw new Error("The shop did not start.");
    await new Promise((done) => setTimeout(done, 100));
  }

  const times = new Map<string, number[]>();
  const failures = new Map<string, number>();
  const any = (most: number) => 1 + Math.floor(Math.random() * most);
  const until = Date.now() + seconds * 1000;

  async function visit(token: string, user: number) {
    async function call(what: string, method: string, path: string, body?: object): Promise<any> {
      const started = performance.now();
      const response = await fetch(base + path, { method, headers: { cookie: `session=${token}`, "X-Requested-With": "cartora", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : null });
      const data = JSON.parse((await response.text()) || "{}");
      if (!times.has(what)) times.set(what, []);
      times.get(what)!.push(performance.now() - started);
      if (!response.ok) failures.set(`${what}: ${response.status} ${data.error?.message}`, (failures.get(`${what}: ${response.status} ${data.error?.message}`) ?? 0) + 1);
      return data;
    }
    const list = (query: string) => call("product list", "GET", `/api/products?${query}`);
    const actions: [number, () => Promise<unknown>][] = [
      [20, () => list("")],
      [15, () => list(`category=${any(150)}&page=1`)],
      [8, () => list(`sort=low&page=${any(20)}`)],
      [7, () => list(`attribute=Size:M&min=100000&max=2000000&sort=rating`)],
      [10, () => call("search", "GET", `/api/products?q=${["leather bag", "silk", "watch", "lin", "silver ring"][any(5) - 1]}`)],
      [25, () => call("product", "GET", `/api/products/${any(PRODUCTS)}`)],
      [8, () => call("add to bag", "POST", "/api/cart/items", { items: [{ variant_id: any(PRODUCTS * 3), quantity: 1 }] })],
      [4, () => call("own orders", "GET", "/api/orders")],
      [3, async () => {
        await call("add to bag", "POST", "/api/cart/items", { items: [{ variant_id: any(PRODUCTS * 3), quantity: 1 }] });
        const { total } = await call("bag", "GET", "/api/cart");
        const order = await call("place order", "POST", "/api/orders", { idempotency_key: randomUUID(), address_id: user, total });
        if (order.id) await call("cancel order", "POST", `/api/orders/${order.id}/cancel`, { reason: "Load test" });
      }],
    ];
    await new Promise((done) => setTimeout(done, Math.random() * 1000));
    while (Date.now() < until) {
      let roll = Math.random() * 100;
      await actions.find(([share]) => (roll -= share) < 0)![1]();
      await new Promise((done) => setTimeout(done, 500 + Math.random() * 1000)); // reading
    }
  }
  await Promise.all(tokens.map((token, i) => visit(token, i + 1)));

  const at = (sorted: number[], part: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))]!);
  const sorted = (list: number[]) => list.toSorted((a, b) => a - b);
  const all = sorted([...times.values()].flat());
  const rows = [...times].map(([what, list]) => [what, sorted(list)] as const).sort(([a], [b]) => a.localeCompare(b));
  console.log(`${visitors} visitors for ${seconds} s, ${PRODUCTS} products, ${PRODUCTS * 3} variants, ${ORDERS} orders: ${all.length} requests, ${Math.round(all.length / seconds)} a second`);
  console.table(Object.fromEntries([...rows, ["everything", all] as const].map(([what, list]) => [what, { requests: list.length, "half under ms": at(list, 0.5), "95% under ms": at(list, 0.95), "99% under ms": at(list, 0.99) }])));
  for (const [what, n] of failures) console.log(`failed ${n}×  ${what}`);
  const lists = rows.find(([what]) => what === "product list")![1];
  const targets: [string, boolean][] = [["95% of requests within 500 ms", at(all, 0.95) <= 500], ["95% of product lists within 2.5 s", at(lists, 0.95) <= 2500], ["no failed requests", failures.size === 0]];
  for (const [target, met] of targets) console.log(`${met ? "met   " : "MISSED"} ${target}`);
  missed = targets.some(([, met]) => !met);
} finally {
  if (shop && shop.exitCode === null) {
    const gone = new Promise((done) => shop!.once("exit", done));
    shop.kill();
    await gone;
  }
  await db.close();
  await server.run(`DROP DATABASE ${name} WITH (FORCE)`);
  await server.close();
}
process.exit(missed ? 1 : 0);
