import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { totp } from "../server/core/crypto.ts";
import { PASSWORD, open } from "./helpers.ts";

const w = await open();
const { db } = w;

test("an account needs a confirmed email address or mobile number", async () => {
  for (const [contact, stored] of [["New@Example.org", "new@example.org"], ["098765 43210", "+919876543210"]] as const) {
    const c = w.client();
    const { status, data } = await c.post("/auth/register", { contact, name: "New", password: PASSWORD });
    assert.equal(status, 202);
    assert.equal((await c.post("/auth/login", { contact, password: PASSWORD })).status, 401, "nothing exists yet");
    const code = await w.codeFor(stored);
    const user = await c.post("/auth/verify-email", { request: data.request, code });
    assert.deepEqual([user.status, user.data.role, user.data.staff], [200, "customer", false]);
    assert.equal((await c.get("/auth/session")).data.user.name, "New");
    assert.equal((await c.post("/auth/verify-email", { request: data.request, code })).status, 400, "a code works once");
  }
  for (const contact of ["nobody", "12345", "+1 202 555 0100"]) assert.equal((await w.client().post("/auth/register", { contact, name: "x", password: PASSWORD })).status, 400);
});

test("answers never say whether an address has an account", async () => {
  const known = await w.person();
  const c = w.client();
  for (const path of ["/auth/register", "/auth/forgot-password"]) {
    const answers = await Promise.all([known.email, `${randomUUID()}@example.org`].map((contact) => c.post(path, path.includes("register") ? { contact, name: "x", password: PASSWORD } : { contact })));
    assert.deepEqual(answers.map((a) => [a.status, Object.keys(a.data)]), [[202, ["request"]], [202, ["request"]]]);
  }
  const wrong = await Promise.all([known.email, "unknown@example.org"].map((contact) => c.post("/auth/login", { contact, password: "wrong password" })));
  assert.deepEqual(wrong[0]!.data, wrong[1]!.data);
});

test("five wrong guesses end a code, and too many wrong passwords pause an address", async () => {
  const asha = await w.person();
  const c = w.client();
  const { request } = (await c.post("/auth/forgot-password", { contact: asha.email })).data;
  const code = await w.codeFor(asha.email);
  const wrong = code === "000000" ? "111111" : "000000";
  const guesses = await Promise.all(Array.from({ length: 5 }, () => c.post("/auth/reset-password", { request, code: wrong, password: "another password" })));
  assert.ok(guesses.every((g) => g.status === 400));
  assert.match((await c.post("/auth/reset-password", { request, code, password: "another password" })).error!, /no longer works/);
  for (let i = 0; i < 10; i++) await c.post("/auth/login", { contact: asha.email, password: "wrong" });
  assert.equal((await c.post("/auth/login", { contact: asha.email, password: PASSWORD })).status, 429);
  assert.equal((await asha.get("/users/profile")).status, 200, "who is signed in stays signed in");
  assert.ok((await asha.get("/users/activity")).data.filter((e: any) => e.event === "failed").length >= 10);
});

test("a reset signs out everywhere", async () => {
  const asha = await w.person();
  const c = w.client();
  const { request } = (await c.post("/auth/forgot-password", { contact: asha.email })).data;
  assert.equal((await c.post("/auth/reset-password", { request, code: await w.codeFor(asha.email), password: "another password" })).status, 204);
  assert.equal((await asha.get("/users/profile")).status, 401);
  assert.equal((await c.post("/auth/login", { contact: asha.email, password: "another password" })).status, 200);
});

test("two-step sign-in, and staff can't work without it", async () => {
  const shop = await open({ staffTwoStep: true });
  const boss = await shop.person("super_administrator");
  assert.equal((await boss.get("/admin/dashboard")).code, "two_step_needed");
  const { secret, uri } = (await boss.post("/users/two-step", { password: PASSWORD })).data;
  assert.match(uri, /^otpauth:\/\/totp\/Cartora:/);
  assert.notEqual((await shop.db.get<{ totp_secret: string }>("SELECT totp_secret FROM users WHERE id = $1", boss.id))!.totp_secret, secret, "stored encrypted");
  const now = Math.floor(Date.now() / 30_000);
  assert.equal((await boss.post("/users/two-step/confirm", { code: totp(secret, now - 1) })).status, 204);
  assert.equal((await boss.get("/admin/dashboard")).status, 200);
  const c = shop.client();
  assert.equal((await c.post("/auth/login", { contact: boss.email, password: PASSWORD })).code, "code_needed");
  assert.equal((await c.post("/auth/login", { contact: boss.email, password: PASSWORD, code: totp(secret, now - 1) })).status, 401, "already used");
  assert.equal((await c.post("/auth/login", { contact: boss.email, password: PASSWORD, code: totp(secret, now) })).status, 200);
  assert.equal((await c.get("/admin/dashboard")).status, 200);
  assert.equal((await boss.post("/users/two-step/off", { code: totp(secret, now + 1) })).status, 403);
});

test("a new address must be confirmed, and can't be taken from someone else", async () => {
  const [asha, imran] = [await w.person(), await w.person()];
  const { request } = (await asha.post("/users/contact", { contact: "9123456789" })).data;
  const code = await w.codeFor("+919123456789");
  assert.equal((await imran.post("/users/contact/verify", { request, code })).status, 400);
  const again = (await asha.post("/users/contact", { contact: "9123456789" })).data.request;
  assert.equal((await asha.post("/users/contact/verify", { request: again, code: await w.codeFor("+919123456789") })).status, 204);
  assert.equal((await asha.get("/users/profile")).data.phone, "+919123456789");
  await imran.post("/users/contact", { contact: "9123456789" });
  await w.work();
  assert.match(w.messages[0]!.subject, /already in use/);
});

test("people only reach what is theirs", async () => {
  const [asha, imran] = [await w.person(), await w.person()];
  const { variant } = await w.product();
  const id = await w.bought(asha, variant);
  await asha.post("/cart/items", { items: [{ variant_id: variant, quantity: 1 }] });
  const line = (await asha.get("/cart")).data.items[0].id;
  const ticket = (await asha.post("/support/tickets", { subject: "Hello", text: "?" })).data.id;
  const payment = (await asha.get(`/orders/${id}`)).data.payments[0].id;
  const address = { recipient: "Me", phone: "9000000000", line1: "x", city: "x", state: "Kerala", pin: "682001" };
  const tries = [
    imran.get(`/orders/${id}`), imran.get(`/orders/${id}/invoice`), imran.post(`/orders/${id}/cancel`, { reason: "x" }), imran.post(`/orders/${id}/again`), imran.get(`/payments/${payment}/receipt`),
    imran.put(`/cart/items/${line}`, { quantity: 9 }), imran.put(`/users/addresses/${asha.address}`, address), imran.delete(`/users/addresses/${asha.address}`),
    imran.get(`/support/tickets/${ticket}`), imran.post(`/support/tickets/${ticket}/messages`, { text: "x" }), imran.post("/support/tickets", { subject: "x", text: "x", order_id: id }),
    imran.post(`/orders/${id}/return`, { reason: "x", items: [{ item: 1, quantity: 1 }] }), imran.post("/payments/create", { order_id: id }),
  ];
  assert.deepEqual((await Promise.all(tries)).map((r) => r.status), tries.map(() => 404));
  await imran.delete(`/cart/items/${line}`);
  assert.equal((await asha.get("/cart")).data.items.length, 1);
});

test("every staff address refuses visitors, customers and the wrong roles", async () => {
  const { allRoutes } = await import("../server/app.ts");
  const roles = Object.fromEntries<Awaited<ReturnType<typeof w.person>>>(await Promise.all(["customer", "administrator", "inventory_manager", "order_manager", "support"].map(async (r) => [r, await w.person(r)] as const)));
  const granted = new Set((await db.all("SELECT role_id, permission_id FROM role_permissions")).map((p) => `${p.role_id}/${p.permission_id}`));
  let checked = 0;
  for (const route of allRoutes(w.s)) {
    const path = `/api${route.path.replace(/:\w+/g, "999999")}`;
    if (route.access === "anyone") continue;
    const visitor = await w.client().call(route.method.toUpperCase(), path);
    assert.equal(visitor.status, 401, `${route.method} ${path}`);
    if (route.access === "customer") continue;
    for (const [role, person] of Object.entries(roles)) {
      const allowed = route.access === "any_staff" ? role !== "customer" : granted.has(`${role}/${route.access}`);
      if (allowed) continue;
      assert.equal((await person.call(route.method.toUpperCase(), path)).status, 403, `${role}: ${route.method} ${path}`);
      checked++;
    }
  }
  assert.ok(checked > 100);
});

test("roles are given only by those who may, and take effect at once", async () => {
  const [boss, admin, asha] = [await w.person("super_administrator"), await w.person("administrator"), await w.person()];
  assert.equal((await admin.put(`/admin/customers/${asha.id}/role`, { role: "administrator" })).status, 403);
  assert.equal((await boss.put(`/admin/customers/${boss.id}/role`, { role: "customer" })).status, 409);
  assert.equal((await boss.put(`/admin/customers/${asha.id}/role`, { role: "support" })).status, 204);
  assert.equal((await asha.get("/users/profile")).status, 401, "has to sign in again");
  assert.equal((await admin.put(`/admin/customers/${asha.id}/status`, { status: "suspended", reason: "x" })).status, 403, "staff are not theirs to suspend");
  assert.equal((await boss.put(`/admin/customers/${asha.id}/status`, { status: "suspended", reason: "Left" })).status, 204);
  assert.equal((await asha.post("/auth/login", { contact: asha.email, password: PASSWORD })).code, "suspended");
  const log = (await boss.get("/admin/audit?entity=customer")).data.items;
  assert.deepEqual(log.slice(0, 2).map((l: any) => l.action), ["suspended", "changed role"]);
  await assert.rejects(db.run("DELETE FROM audit_logs"), /can only be added to/);
  assert.equal((await boss.put("/admin/roles/support", { permissions: ["support", "orders", "nonsense"] })).status, 204);
  assert.deepEqual((await boss.get("/admin/roles")).data.find((r: any) => r.id === "support").permissions, ["orders", "support"]);
});

test("deleting an account removes the person but keeps the invoices", async () => {
  const [asha, staff] = [await w.person(), await w.person("order_manager")];
  const { variant } = await w.product();
  const open_order = await w.bought(asha, variant);
  assert.equal((await asha.post("/users/delete", { password: PASSWORD })).status, 409);
  await asha.post(`/orders/${open_order}/cancel`, { reason: "x" });
  await w.work();
  const id = await w.delivered(asha, variant, staff);
  assert.equal((await asha.post("/users/delete", { password: "wrong password" })).status, 400);
  assert.equal((await asha.post("/users/delete", { password: PASSWORD })).status, 204);
  assert.equal((await asha.post("/auth/login", { contact: asha.email, password: PASSWORD })).status, 401);
  const row = (await db.get("SELECT * FROM users WHERE id = $1", asha.id))!;
  assert.deepEqual([row.email, row.phone, row.name], [null, null, "Deleted customer"]);
  assert.equal((await staff.get(`/orders/${id}/invoice`)).status, 200);
  assert.equal((await db.all("SELECT 1 FROM addresses WHERE user_id = $1", asha.id)).length, 0);
});

test("other websites, oversized and strange input are refused", async () => {
  const asha = await w.person();
  assert.equal((await asha.call("POST", "/api/auth/logout", undefined, { "X-Requested-With": "" })).status, 403);
  for (const q of ["' OR 1=1 --", "%", "\\", '"', "<script>", "a:*", "🙂"]) assert.equal((await asha.get(`/products?q=${encodeURIComponent(q)}`)).status, 200);
  for (const query of ["sort=price;drop", "page=0", "per_page=1000", "attribute=x", "category=1%20OR%201", "min=-1"]) assert.equal((await asha.get(`/products?${query}`)).status, 400, query);
  for (const body of [{ contact: { $gt: "" }, password: "x" }, { contact: ["a"], password: "x" }, { contact: "a@b.co", password: "x", admin: true }]) assert.equal((await asha.post("/auth/login", body)).status, 400);
  assert.equal((await asha.put("/users/profile", { name: "x", role: "administrator" })).status, 400);
  assert.equal((await asha.post("/support/tickets", { subject: "x", text: "x".repeat(300_000) })).status, 413);
  assert.equal((await asha.get("/orders/99999999999999999999")).status, 400);
  const page = await asha.call("GET", "/product/1");
  assert.match(page.headers.get("content-security-policy")!, /default-src 'self'; frame-ancestors 'none'/);
  assert.equal((await asha.call("GET", "/photos/..%2F..%2Fpackage.json")).status, 404);
  assert.equal((await asha.post("/demo/sign-in", { email: "owner@example.org" })).status, 404, "demo shortcuts don't exist in a real shop");
  assert.equal((await asha.call("GET", "/metrics")).status, 404);
});

test("one visitor can't flood the shop", async () => {
  const shop = await open({ perMinute: 30 });
  const c = shop.client();
  const logins = await Promise.all(Array.from({ length: 6 }, (_, i) => c.post("/auth/login", { contact: `a${i}@example.org`, password: "x" })));
  assert.ok(logins.filter((r) => r.status === 429).length >= 3);
  const many = await Promise.all(Array.from({ length: 40 }, () => c.get("/categories")));
  assert.ok(many.some((r) => r.status === 429));
});
