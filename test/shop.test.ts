import assert from "node:assert/strict";
import { test } from "node:test";
import { moveStock } from "../server/modules/inventory.ts";
import { open } from "./helpers.ts";

const w = await open();
const { db } = w;
const boss = await w.person("super_administrator");
const PNG = new Uint8Array(Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
const root = (await boss.post("/categories", { name: "Clothing", parent_id: null })).data.id;
const shirts = (await boss.post("/categories", { name: "Shirts", parent_id: root })).data.id;
const gst = (await boss.get("/tax-rules")).data.find((t: any) => t.percent === 5).id;
const shirt = (change: object = {}) => ({
  name: "Linen shirt", category_id: shirts, description: "A light shirt for warm days.", specifications: [{ name: "Material", value: "Linen" }], hsn: "6205", tax_rule_id: gst, active: true, featured: false,
  images: [{ photo: "tshirt.webp", alt: "A shirt" }],
  variants: [{ sku: "SH-S", attributes: { Size: "S", Colour: "Blue" }, price: 200_000, list_price: 250_000, stock: 2 }, { sku: "SH-M", attributes: { Size: "M", Colour: "Blue" }, price: 220_000, list_price: null, stock: 0 }], ...change,
});
let id = 0;

test("add a product with variants, find it, and see it in the shop", async () => {
  const { photo } = (await boss.post("/admin/photos", PNG)).data ?? {};
  assert.match(photo, /^[0-9a-f]{32}\.png$/);
  assert.equal((await boss.call("GET", `/photos/${photo}`)).headers.get("content-type"), "image/png");
  assert.equal((await boss.post("/admin/photos", new Uint8Array(Buffer.from("<svg onload=alert(1)>")))).status, 415);
  const added = await boss.post("/products", shirt({ images: [{ photo, alt: "Front" }, { photo: "tshirt.webp" }] }));
  assert.equal(added.status, 201);
  id = added.data.id;
  const visitor = w.client();
  const find = async (query: string) => (await visitor.get(`/products?${query}`)).data.items.map((p: any) => p.id);
  for (const query of ["q=shirts", "q=lin", "q=sh-m", `category=${root}`, `category=${shirts}`, "attribute=Size:S&attribute=Size:L", "attribute=Size:M&attribute=Colour:Blue", "sale=1", "in_stock=1", "min=210000&max=230000", "new=1"]) assert.deepEqual(await find(query), [id], query);
  for (const query of ["q=trousers", "attribute=Size:XL", "max=100000", "attribute=Size:S&min=210000"]) assert.deepEqual(await find(query), [], query);
  const { data } = await visitor.get(`/products/${id}`);
  assert.deepEqual([data.images.length, data.variants.map((v: any) => v.available), data.tax_percent], [2, [2, 0], 5]);
  assert.deepEqual((await visitor.get("/products/filters")).data.options, [{ name: "Colour", values: ["Blue"] }, { name: "Size", values: ["M", "S"] }]);
});

test("products are checked, and two people can't overwrite each other", async () => {
  for (const change of [{ variants: [] }, { images: [] }, { hsn: "12" }, { category_id: 999 }, { variants: [{ sku: "A", attributes: {}, price: 5000, list_price: 4000 }] }, { variants: [{ sku: "A", attributes: {}, price: 0, list_price: null }] }]) assert.equal((await boss.post("/products", shirt(change))).status, 400, JSON.stringify(change));
  assert.match((await boss.post("/products", shirt())).error!, /SKU SH-S is already used/);
  const { data } = await boss.get(`/admin/products/${id}`);
  const variants = data.variants.map(({ available: _, ...v }: any) => v);
  const save = (product: object) => boss.put(`/products/${id}`, { version: data.version, product });
  assert.equal((await save(shirt({ name: "Blue linen shirt", variants }))).status, 204);
  assert.equal((await save(shirt({ name: "Other", variants }))).status, 409);
  assert.equal((await w.client().get(`/products/${id}`)).data.name, "Blue linen shirt");
});

test("only those who may set prices can change them", async () => {
  const keeper = await w.person("inventory_manager");
  const { data } = await keeper.get(`/admin/products/${id}`);
  const variants = data.variants.map(({ available: _, ...v }: any) => v);
  assert.equal((await keeper.put(`/products/${id}`, { version: data.version, product: shirt({ name: "Shirt", variants: variants.map((v: any) => ({ ...v, price: v.price - 1000 })) }) })).status, 403);
  assert.equal((await keeper.put(`/products/${id}`, { version: data.version, product: shirt({ name: "Shirt", variants }) })).status, 204);
  assert.equal((await keeper.post("/admin/coupons", {})).status, 403);
});

test("export, change in a spreadsheet, import again", async () => {
  const { data: file } = await boss.get("/admin/products/export");
  assert.match(file, /Clothing > Shirts/);
  const changed = `${(file as string).replace("2000,2500,2", "1900,2500,2")}Wool scarf,Clothing > Scarves,"Warm, soft",6214,5,no,no,,SC-1,Colour=Grey,900,,7\r\n`;
  assert.deepEqual((await boss.call("POST", "/api/admin/products/import", changed)).data, { added: 1, changed: 1 });
  const { data } = await boss.get(`/admin/products/${id}`);
  assert.deepEqual(data.variants.map((v: any) => v.price), [190_000, 220_000]);
  assert.equal(data.specifications.length, 1, "what the file doesn't contain stays");
  assert.equal((await boss.get("/admin/inventory?q=SC-1")).data.items[0].on_hand, 7);
  const broken = await boss.call("POST", "/api/admin/products/import", changed.replace("SC-1", "SC-2").replace("Wool scarf", "Silk scarf").replace("1900,2500", "abc,2500"));
  assert.match(broken.error!, /Nothing was imported. Line 2/);
  assert.equal((await boss.get("/admin/products?q=silk")).data.total, 0);
});

test("stock: every change is recorded, and never below what orders hold", async () => {
  const { variant } = await w.product({ stock: 5 });
  const asha = await w.person();
  await w.order(asha, variant, 3);
  assert.match((await boss.post(`/admin/inventory/${variant}`, { change: -3, note: "Broken" })).error!, /3 of them belong to orders/);
  assert.equal((await boss.post(`/admin/inventory/${variant}`, { change: -1, note: "Broken", low_at: 1 })).status, 204);
  await w.work();
  assert.ok(w.messages.some((m) => m.to === boss.email && /Low stock/.test(m.subject)));
  assert.deepEqual((await boss.get(`/admin/inventory/${variant}/movements`)).data.items.map((m: any) => [m.kind, m.quantity, m.on_hand, m.reserved]), [["adjusted", -1, 4, 3], ["reserved", 3, 5, 3]]);
  await assert.rejects(db.run("UPDATE inventory SET on_hand = 2 WHERE variant_id = $1", variant), "the database refuses it too");
  assert.equal(await moveStock(w.s, { variant, kind: "sold", on_hand: -9 }), false);
});

test("a visitor's bag is priced by the shop and joins the account later", async () => {
  const { variant } = await w.product({ price: 50_000, stock: 2 });
  await w.rules({ shipping_fee: 9_900 });
  const quote = (await w.client().post("/cart/quote", { items: [{ variant_id: variant, quantity: 5 }, { variant_id: 999_999, quantity: 1 }] })).data;
  assert.deepEqual([quote.items[0].quantity, quote.subtotal, quote.shipping, quote.total], [2, 100_000, 9_900, 109_900]);
  await w.rules({});
  const asha = await w.person();
  await asha.post("/cart/items", { items: [{ variant_id: variant, quantity: 1 }] });
  await asha.post("/cart/items", { items: [{ variant_id: variant, quantity: 1 }] });
  assert.equal((await asha.get("/cart")).data.items[0].quantity, 2);
  await asha.put(`/wishlist/${id}`);
  assert.equal((await asha.get("/wishlist")).data[0].id, id);
});

test("reviews: only after delivery, once, and checked first", async () => {
  const [asha, staff] = [await w.person(), await w.person("administrator")];
  const p = await w.product();
  const write = (stars: number) => asha.put(`/products/${p.id}/review`, { stars, text: "<b>Good</b>" });
  assert.equal((await write(5)).status, 403);
  await w.delivered(asha, p.variant, staff);
  assert.equal((await write(5)).data.status, "waiting");
  assert.equal((await write(4)).status, 200);
  const shown = async () => (await w.client().get(`/products/${p.id}/reviews`)).data;
  assert.equal((await shown()).total, 0);
  const { items } = (await staff.get("/admin/reviews?status=waiting")).data;
  assert.equal((await staff.put(`/admin/reviews/${items[0].id}`, { status: "published" })).status, 204);
  assert.deepEqual((await shown()).items.map((r: any) => [r.stars, r.text, r.name]), [[4, "<b>Good</b>", "Person"]]);
  assert.equal((await w.client().get(`/products/${p.id}`)).data.stars, 4);
});

test("questions from customers and visitors get answers", async () => {
  const [asha, staff] = [await w.person(), await w.person("support")];
  const ticket = (await asha.post("/support/tickets", { subject: "Size?", text: "Is it small?" })).data.id;
  await w.client().post("/support/tickets", { subject: "Shop hours", text: "When?", name: "Visitor", contact: "visitor@example.org" });
  assert.equal((await w.client().post("/support/tickets", { subject: "x", text: "x" })).status, 400);
  const { items } = (await staff.get("/admin/tickets?open=1")).data;
  for (const t of items) assert.equal((await staff.post(`/admin/tickets/${t.id}/answer`, { text: `About ${t.subject}` })).status, 201);
  await w.work();
  assert.ok(w.messages.some((m) => m.to === "visitor@example.org" && m.text === "About Shop hours"));
  assert.equal((await asha.get(`/support/tickets/${ticket}`)).data.messages[1].name, "Cartora");
  assert.equal((await asha.get("/auth/session")).data.unread, 1);
  await asha.post(`/support/tickets/${ticket}/messages`, { text: "Thanks" });
  assert.equal((await staff.get("/admin/tickets?open=1")).data.total, 1);
});

test("pages, news and company details", async () => {
  const visitor = w.client();
  await visitor.get("/company");
  const page = { kind: "page", slug: "privacy", title: "Privacy", body: "Text", published: false };
  const { id: pageId } = (await boss.post("/admin/content", page)).data;
  assert.equal((await visitor.get("/content/page/privacy")).status, 404);
  await boss.put(`/admin/content/${pageId}`, { ...page, published: true });
  assert.equal((await visitor.get("/content/page/privacy")).data.title, "Privacy");
  const company = { name: "Shop", legal_name: "Shop Ltd", about: "x", address: "x", state: "Kerala", email: "a@example.org", phone: "1" };
  assert.equal((await boss.put("/admin/company", { ...company, gstin: "wrong" })).status, 400);
  assert.equal((await boss.put("/admin/company", { ...company, gstin: "29ABCDE1234F1Z5" })).status, 204);
  const { data } = await visitor.get("/company");
  assert.deepEqual([data.name, data.pages], ["Shop", [{ slug: "privacy", title: "Privacy" }]]);
});

test("coupons and rules stay within the limits", async () => {
  const coupon = { code: "half", percent: 60, amount: null, starts_at: "2026-01-01T00:00:00Z", ends_at: "2027-01-01T00:00:00Z" };
  assert.match((await boss.post("/admin/coupons", coupon)).error!, /up to 50%/);
  assert.equal((await boss.post("/admin/coupons", { ...coupon, percent: 50 })).status, 201);
  assert.equal((await boss.post("/admin/coupons", { ...coupon, percent: 50 })).status, 409);
  assert.equal((await boss.post("/admin/coupons", { ...coupon, code: "both", percent: 5, amount: 500 })).status, 400);
  const { data } = await boss.get("/admin/settings");
  assert.equal((await boss.put("/admin/settings", { ...data, max_discount_percent: 95 })).status, 400);
  assert.equal((await boss.put("/admin/settings", { ...data, return_days: 10 })).status, 204);
  assert.deepEqual((await boss.get("/admin/audit?entity=settings")).data.items[0].details, { return_days: 10 });
});

test("reports agree with the orders", async () => {
  const asha = await w.person();
  const { variant } = await w.product({ price: 118_000 });
  const cancelled = await w.bought(asha, variant);
  await w.bought(asha, variant, 2);
  await asha.post(`/orders/${cancelled}/cancel`, { reason: "x" });
  await w.work();
  const sales = (await boss.get("/admin/reports/sales")).data;
  const sum = (key: string) => sales.rows.reduce((n: number, r: any) => n + r[key], 0);
  const truth = (await db.get("SELECT sum(total)::bigint AS sales, sum(tax)::bigint AS tax, count(*) AS n FROM orders WHERE paid_at IS NOT NULL"))!;
  assert.deepEqual([sales.rows.length, sum("sales"), sum("tax"), sum("orders")], [30, truth.sales, truth.tax, truth.n]);
  assert.equal(sum("refunds"), 118_000);
  const { data: board } = await boss.get("/admin/dashboard");
  assert.deepEqual([board.sales, board.refunds, board.orders], [truth.sales, 118_000, truth.n]);
  for (const { id } of (await boss.get("/admin/reports")).data) {
    assert.equal((await boss.get(`/admin/reports/${id}`)).status, 200, id);
    assert.match((await boss.get(`/admin/reports/${id}?format=csv`)).headers.get("content-disposition")!, /\.csv/);
  }
  assert.equal((await boss.get("/admin/reports/sales?from=2026-02-01&to=2026-01-01")).status, 400);
  assert.equal((await boss.get("/admin/reports/constructor")).status, 404);
  const keeper = await w.person("order_manager");
  assert.equal((await keeper.get("/admin/dashboard")).data.sales, undefined, "amounts need the reports permission");
});

test("the documentation covers every address, and monitoring works", async () => {
  const { data } = await w.client().get("/openapi.json");
  assert.equal(data.openapi, "3.1.0");
  assert.ok(data.paths["/orders/{id}/cancel"].post.requestBody);
  for (const path of ["/auth/register", "/auth/login", "/auth/logout", "/auth/forgot-password", "/auth/reset-password", "/auth/verify-email", "/products", "/products/{id}", "/cart", "/cart/items", "/cart/items/{id}", "/orders", "/orders/{id}", "/payments/create", "/payments/verify", "/payments/webhook", "/payments/{id}/refund", "/users/profile", "/users/addresses", "/users/addresses/{id}", "/admin/dashboard", "/admin/orders", "/admin/customers", "/admin/inventory", "/admin/reports/{report}"]) assert.ok(data.paths[path], path);
  assert.equal((await w.client().call("GET", "/api/v1/categories")).headers.get("api-version"), "1");
  const metrics = await w.client().call("GET", "/metrics", undefined, { Authorization: "Bearer metrics" });
  assert.match(metrics.data, /http_request_seconds_count\{method="GET",route="\/products"/);
  assert.equal((await w.client().call("GET", "/readyz")).status, 200);
});
