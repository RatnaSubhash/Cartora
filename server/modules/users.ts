import { z } from "zod";
import { checkPassword, hashPassword, newTotpSecret } from "../core/crypto.ts";
import { type Routes, contact, flag, paging, phone, pin, text, toPage } from "../core/http.ts";
import { Problem } from "../core/problem.ts";
import type { Shop } from "../shop.ts";
import { audit } from "./audit.ts";
import { type User, byContact, code, codeText, endSessions, password, record, secondStep, sendCode, sessionToken, takeCode } from "./auth.ts";
import { STATES } from "./tax.ts";

const address = z.strictObject({
  recipient: text(80), phone, line1: text(120), line2: z.string().trim().max(120).default(""), city: text(60), state: z.enum(STATES, "Choose a state."), pin,
  is_default: z.boolean().default(false),
});
const ADDRESS = "id, recipient, phone, line1, line2, city, state, pin, is_default";

async function confirmPassword(s: Shop, user: User, given: string) {
  const { password_hash } = (await s.db.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = $1", user.id))!;
  if (!(await checkPassword(given, password_hash))) throw new Problem(400, "The password is not right.", "wrong_password");
}

export function userRoutes(s: Shop, routes: Routes) {
  routes.in("Your account");
  routes.get("/users/profile", { summary: "Your profile", access: "customer" }, async ({ user }) => user);
  routes.put("/users/profile", { summary: "Change your name", access: "customer", body: z.strictObject({ name: text(80) }) }, async ({ user, body }) => {
    await s.db.update("users", user.id, { name: body.name });
    return { ...user, name: body.name };
  });
  routes.post("/users/contact", { summary: "Add or change your email address or mobile number. Sends a code to it", access: "customer", strict: true, status: 202, body: z.strictObject({ contact }) }, async ({ user, body }) => {
    const taken = await byContact(s, body.contact);
    return {
      request: await sendCode(s, "contact", body.contact, user.id, {}, (digits) =>
        taken ? { subject: "This address is already in use", text: "Someone tried to add this address to another Cartora account. Nothing was changed." } : codeText(digits)),
    };
  });
  routes.post("/users/contact/verify", { summary: "Confirm the code for a new address", access: "customer", strict: true, body: z.strictObject({ request: z.uuid(), code }) }, async ({ user, body, req }) => {
    const { address, user_id } = await takeCode(s, "contact", body.request, body.code);
    if (user_id !== user.id || (await byContact(s, address))) throw new Problem(400, "This code no longer works. Ask for a new one.");
    await s.db.update("users", user.id, { [address.includes("@") ? "email" : "phone"]: address });
    await record(s, req, "address changed", user.id, address);
  });
  routes.put("/users/password", { summary: "Change your password. Signs out your other devices", access: "customer", strict: true, body: z.strictObject({ current: z.string().max(200), password }) }, async ({ user, body, req }) => {
    await confirmPassword(s, user, body.current);
    await s.db.update("users", user.id, { password_hash: await hashPassword(body.password) });
    await endSessions(s, user.id, sessionToken(s, req));
    await record(s, req, "password changed", user.id);
  });
  routes.get("/users/activity", { summary: "Recent sign-ins and changes to your account", access: "customer" }, async ({ user }) =>
    s.db.all("SELECT event, ip, agent, at FROM auth_events WHERE user_id = $1 ORDER BY id DESC LIMIT 30", user.id));

  routes.post("/users/two-step", { summary: "Start using an authenticator app", access: "customer", strict: true, body: z.strictObject({ password: z.string().max(200) }) }, async ({ user, body }) => {
    await confirmPassword(s, user, body.password);
    if (user.totp_enabled) throw new Problem(409, "Two-step sign-in is already on.");
    const secret = newTotpSecret();
    await s.db.update("users", user.id, { totp_secret: s.vault.lock(secret), totp_last_step: 0 });
    return { secret, uri: `otpauth://totp/Cartora:${encodeURIComponent(user.email ?? user.phone!)}?secret=${secret}&issuer=Cartora` };
  });
  routes.post("/users/two-step/confirm", { summary: "Turn it on with a first code", access: "customer", strict: true, body: z.strictObject({ code }) }, async ({ user, body, req }) => {
    if (!(await secondStep(s, user.id, body.code))) throw new Problem(400, "That code is not right. Check the time on your phone.");
    await s.db.update("users", user.id, { totp_enabled: true });
    await s.db.run("UPDATE sessions SET two_step = true WHERE user_id = $1", user.id);
    await record(s, req, "two-step sign-in on", user.id);
  });
  routes.post("/users/two-step/off", { summary: "Turn it off", access: "customer", strict: true, body: z.strictObject({ code }) }, async ({ user, body, req }) => {
    if (user.staff && s.staffTwoStep) throw new Problem(403, "Staff accounts need two-step sign-in.");
    if (!(await secondStep(s, user.id, body.code))) throw new Problem(400, "That code is not right.");
    await s.db.update("users", user.id, { totp_enabled: false, totp_secret: null });
    await record(s, req, "two-step sign-in off", user.id);
  });

  routes.post("/users/delete", { summary: "Delete your account", access: "customer", strict: true, body: z.strictObject({ password: z.string().max(200) }) }, async ({ user, body }) => {
    if (user.staff) throw new Problem(409, "Ask an administrator to remove your staff role first.");
    await confirmPassword(s, user, body.password);
    await s.db.transaction(async () => {
      const open = await s.db.get(
        `SELECT 1 FROM orders o WHERE user_id = $1 AND (status IN ('pending_payment', 'confirmed', 'packed', 'shipped')
           OR EXISTS (SELECT 1 FROM refunds r WHERE r.order_id = o.id AND r.status = 'pending')
           OR EXISTS (SELECT 1 FROM returns r WHERE r.order_id = o.id AND r.status IN ('requested', 'approved')))`, user.id);
      if (open) throw new Problem(409, "You still have an open order, return or refund. You can delete the account once it is finished.");
      for (const table of ["sessions", "addresses", "wishlist_items", "notifications"]) await s.db.run(`DELETE FROM ${table} WHERE user_id = $1`, user.id);
      await s.db.run("DELETE FROM cart_items WHERE cart_id IN (SELECT id FROM carts WHERE user_id = $1)", user.id);
      await s.db.run("DELETE FROM carts WHERE user_id = $1", user.id);
      await s.db.run("DELETE FROM codes WHERE user_id = $1 OR address IN ($2, $3)", user.id, user.email, user.phone);
      await s.db.run("UPDATE auth_events SET address = NULL, ip = NULL, agent = NULL WHERE user_id = $1", user.id);
      await s.db.run("UPDATE support_tickets SET name = 'Deleted customer', contact = '' WHERE user_id = $1", user.id);
      // Orders and invoices stay as they are: tax law requires keeping them.
      await s.db.update("users", user.id, { email: null, phone: null, name: "Deleted customer", password_hash: await hashPassword(crypto.randomUUID()), status: "deleted", totp_secret: null, totp_enabled: false });
      await audit(s, undefined, "deleted at own request", "customer", user.id);
    });
  });

  routes.in("Addresses");
  const makeDefault = (userId: number, id: number) => s.db.run("UPDATE addresses SET is_default = (id = $2) WHERE user_id = $1", userId, id);
  routes.get("/users/addresses", { summary: "Your delivery addresses", access: "customer" }, async ({ user }) =>
    s.db.all(`SELECT ${ADDRESS} FROM addresses WHERE user_id = $1 ORDER BY is_default DESC, id`, user.id));
  routes.post("/users/addresses", { summary: "Add an address", access: "customer", status: 201, body: address }, async ({ user, body }) =>
    s.db.transaction(async () => {
      const { n } = (await s.db.get<{ n: number }>("SELECT count(*) AS n FROM addresses WHERE user_id = $1", user.id))!;
      if (n >= 20) throw new Problem(409, "You can keep up to 20 addresses.");
      const id = await s.db.insert("addresses", { user_id: user.id, ...body });
      if (body.is_default || n === 0) await makeDefault(user.id, id);
      return { id };
    }));
  routes.put("/users/addresses/:id", { summary: "Change an address", access: "customer", body: address }, async ({ user, body, id }) =>
    s.db.transaction(async () => {
      if (!(await s.db.get("SELECT 1 FROM addresses WHERE id = $1 AND user_id = $2", id, user.id))) throw new Problem(404, "Address not found.");
      await s.db.update("addresses", id, body);
      if (body.is_default) await makeDefault(user.id, id);
    }));
  routes.delete("/users/addresses/:id", { summary: "Remove an address", access: "customer" }, async ({ user, id }) => {
    if (!(await s.db.run("DELETE FROM addresses WHERE id = $1 AND user_id = $2", id, user.id))) throw new Problem(404, "Address not found.");
  });

  // ---- staff ----------------------------------------------------------------------------------------
  routes.in("Customers and staff");
  routes.get("/admin/customers", { summary: "Customers and staff", access: "customers", query: z.object({ ...paging, q: z.string().trim().max(100).default(""), staff: flag }) }, async ({ query }) =>
    toPage(await s.db.all(
      `SELECT u.id, u.name, u.email, u.phone, u.status, u.role_id AS role, r.name AS role_name, u.totp_enabled, u.created_at, count(*) OVER () AS full_count,
         (SELECT count(*) FROM orders o WHERE o.user_id = u.id AND paid_at IS NOT NULL) AS orders,
         (SELECT coalesce(sum(total), 0) FROM orders o WHERE o.user_id = u.id AND paid_at IS NOT NULL) AS spent
       FROM users u JOIN roles r ON r.id = u.role_id
       WHERE ($1 = '' OR strpos(lower(concat_ws(' ', u.name, u.email, u.phone)), lower($1)) > 0) AND (NOT $2::boolean OR r.staff)
       ORDER BY u.id DESC LIMIT $3 OFFSET $4`, query.q, query.staff ?? false, query.per_page, (query.page - 1) * query.per_page), query));
  routes.get("/admin/customers/:id/activity", { summary: "Sign-ins and account changes of one person", access: "customers" }, async ({ id }) =>
    s.db.all("SELECT event, ip, agent, at FROM auth_events WHERE user_id = $1 ORDER BY id DESC LIMIT 50", id));
  routes.put("/admin/customers/:id/status", { summary: "Suspend an account, or let it back in", access: "customers", body: z.strictObject({ status: z.enum(["active", "suspended"]), reason: text(300) }) }, async ({ user, id, body }) =>
    s.db.transaction(async () => {
      const other = await s.db.get<{ status: string; staff: boolean }>("SELECT u.status, r.staff FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1 FOR UPDATE OF u", id);
      if (!other || other.status === "deleted") throw new Problem(404, "Account not found.");
      if (id === user.id) throw new Problem(409, "You can't suspend yourself.");
      if (other.staff && !user.permissions.includes("staff")) throw new Problem(403, "Only someone who manages staff can do this.");
      await s.db.update("users", id, { status: body.status });
      if (body.status === "suspended") await endSessions(s, id);
      await audit(s, user, body.status === "suspended" ? "suspended" : "let back in", "customer", id, { reason: body.reason });
    }));
  routes.get("/admin/roles", { summary: "Roles and what they may do", access: "any_staff" }, async () =>
    s.db.all("SELECT r.id, r.name, r.staff, coalesce(jsonb_agg(p.permission_id ORDER BY p.permission_id) FILTER (WHERE p.permission_id IS NOT NULL), '[]') AS permissions FROM roles r LEFT JOIN role_permissions p ON p.role_id = r.id GROUP BY r.id ORDER BY r.name"));
  routes.get("/admin/permissions", { summary: "All permissions", access: "any_staff" }, async () => s.db.all("SELECT * FROM permissions ORDER BY id"));
  routes.put("/admin/roles/:role", { summary: "Choose what a role may do", access: "staff", body: z.strictObject({ permissions: z.array(z.string()).max(50) }) }, async ({ user, params, body }) => {
    if (["customer", "super_administrator"].includes(params.role!)) throw new Problem(409, "This role can't be changed.");
    await s.db.transaction(async () => {
      if (!(await s.db.get("SELECT 1 FROM roles WHERE id = $1 FOR UPDATE", params.role))) throw new Problem(404, "Role not found.");
      await s.db.run("DELETE FROM role_permissions WHERE role_id = $1", params.role);
      await s.db.run("INSERT INTO role_permissions SELECT $1, id FROM permissions WHERE id = ANY($2::text[])", params.role, `{${body.permissions.map((p) => JSON.stringify(p)).join()}}`);
      await audit(s, user, "changed permissions", "role", params.role!, { permissions: body.permissions });
    });
  });
  routes.put("/admin/customers/:id/role", { summary: "Give or take away a staff role", access: "staff", body: z.strictObject({ role: z.string().max(40) }) }, async ({ user, id, body }) => {
    if (id === user.id) throw new Problem(409, "You can't change your own role.");
    await s.db.transaction(async () => {
      const before = await s.db.get<{ role_id: string }>("SELECT role_id FROM users WHERE id = $1 AND status = 'active' FOR UPDATE", id);
      if (!before) throw new Problem(404, "Account not found.");
      if (!(await s.db.get("SELECT 1 FROM roles WHERE id = $1", body.role))) throw new Problem(400, "There is no such role.");
      await s.db.update("users", id, { role_id: body.role });
      await endSessions(s, id); // the new rights start with a new sign-in
      await audit(s, user, "changed role", "customer", id, { from: before.role_id, to: body.role });
    });
  });
}
