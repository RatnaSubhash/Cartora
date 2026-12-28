import { z } from "zod";
import { type Routes, contact, email, flag, paging, text, toPage } from "../core/http.ts";
import { Problem } from "../core/problem.ts";
import type { Shop } from "../shop.ts";
import { audit } from "./audit.ts";
import type { User } from "./auth.ts";
import { notify, sendMessage } from "./notifications.ts";
import { settings } from "./settings.ts";
import { STATES } from "./tax.ts";

export const Company = z.strictObject({
  name: text(80), legal_name: text(120), about: text(5000), gstin: z.string().trim().toUpperCase().regex(/^(\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d])?$/, "A GSTIN has 15 characters.").default(""),
  address: text(300), state: z.enum(STATES), email, phone: text(30), hours: z.string().trim().max(200).default(""),
  grievance_officer: z.string().trim().max(120).default(""), grievance_contact: z.string().trim().max(200).default(""),
});
export type Company = z.output<typeof Company>;
const UNSET: Company = { name: "Cartora", legal_name: "Not set", about: "Tell visitors about the company here.", gstin: "", address: "Not set", state: "Karnataka", email: "shop@example.org", phone: "Not set", hours: "", grievance_officer: "", grievance_contact: "" };
export async function companyDetails(s: Shop): Promise<Company> {
  return (await s.db.get<{ details: Company }>("SELECT details FROM company_details"))?.details ?? UNSET;
}

export function contentRoutes(s: Shop, routes: Routes) {
  const KIND = z.enum(["page", "news", "faq", "announcement"]);
  const content = z.strictObject({ kind: KIND, slug: z.string().trim().regex(/^[a-z0-9-]{1,60}$/, "Use small letters, digits and dashes."), title: text(200), body: z.string().trim().max(50_000).default(""), position: z.int().min(0).max(1000).default(0), published: z.boolean() });
  routes.in("Company and pages");
  routes.get("/company", { summary: "The company, its announcements and its pages", access: "anyone" }, async () =>
    s.cache.remember("content", "company", 300, async () => ({
      ...(await companyDetails(s)),
      announcements: await s.db.all("SELECT id, title, body FROM website_content WHERE kind = 'announcement' AND published ORDER BY position, id DESC"),
      pages: await s.db.all("SELECT slug, title FROM website_content WHERE kind = 'page' AND published ORDER BY position, title"),
    })));
  routes.get("/content/:kind", { summary: "News or questions and answers", access: "anyone" }, async ({ params }) =>
    s.cache.remember("content", `list:${KIND.parse(params.kind)}`, 300, () => s.db.all("SELECT slug, title, body, updated_at FROM website_content WHERE kind = $1 AND published ORDER BY position, id DESC LIMIT 200", params.kind)));
  routes.get("/content/:kind/:slug", { summary: "One page", access: "anyone" }, async ({ params }) => {
    const page = await s.db.get("SELECT slug, title, body, updated_at FROM website_content WHERE kind = $1 AND slug = $2 AND published", KIND.parse(params.kind), params.slug);
    if (!page) throw new Problem(404, "There is no such page.");
    return page;
  });
  routes.put("/admin/company", { summary: "Change the company's details", access: "content", body: Company }, async ({ user, body }) => {
    await s.db.transaction(async () => {
      await s.db.run("INSERT INTO company_details (details) VALUES ($1) ON CONFLICT (id) DO UPDATE SET details = $1", JSON.stringify(body));
      await audit(s, user, "changed", "company", 1);
    });
    await s.cache.clear("content");
  });
  routes.get("/admin/content", { summary: "All pages, news, answers and announcements", access: "content" }, async () => s.db.all("SELECT * FROM website_content ORDER BY kind, position, id DESC"));
  const save = async (user: User, body: z.output<typeof content>, id?: number) => {
    const saved = await s.db.transaction(async () => {
      if (await s.db.get("SELECT 1 FROM website_content WHERE kind = $1 AND slug = $2 AND id IS DISTINCT FROM $3::bigint", body.kind, body.slug, id ?? null)) throw new Problem(409, "Something with this address already exists.");
      if (id && !(await s.db.update("website_content", id, { ...body, updated_at: new Date() }))) throw new Problem(404, "Not found.");
      const saved = id ?? (await s.db.insert("website_content", body));
      await audit(s, user, id ? "changed" : "added", body.kind, saved, { title: body.title, published: body.published });
      return saved;
    });
    await s.cache.clear("content");
    return { id: saved };
  };
  routes.post("/admin/content", { summary: "Write something new", access: "content", body: content, status: 201 }, ({ user, body }) => save(user, body));
  routes.put("/admin/content/:id", { summary: "Change it", access: "content", body: content }, ({ user, body, id }) => save(user, body, id));

  // ---- reviews --------------------------------------------------------------------------------------
  routes.in("Reviews");
  const bought = (user: User, product: number) => s.db.get(
    "SELECT 1 FROM orders o JOIN order_items i ON i.order_id = o.id JOIN product_variants v ON v.id = i.variant_id WHERE o.user_id = $1 AND o.status = 'delivered' AND v.product_id = $2", user.id, product);
  routes.get("/products/:id/reviews", { summary: "Reviews of a product", access: "anyone", query: z.object(paging) }, async ({ user, id, query }) => ({
    ...toPage(await s.db.all(
      `SELECT r.id, r.stars, r.text, r.written_at, split_part(u.name, ' ', 1) AS name, count(*) OVER () AS full_count FROM reviews r JOIN users u ON u.id = r.user_id
       WHERE r.product_id = $1 AND r.status = 'published' ORDER BY r.id DESC LIMIT $2 OFFSET $3`, id, query.per_page, (query.page - 1) * query.per_page), query),
    may_review: user ? Boolean(await bought(user, id)) : false,
    mine: user ? ((await s.db.get("SELECT stars, text, status FROM reviews WHERE product_id = $1 AND user_id = $2", id, user.id)) ?? null) : null,
  }));
  routes.put("/products/:id/review", { summary: "Review a product you received. Writing again replaces it", access: "customer", body: z.strictObject({ stars: z.int().min(1).max(5), text: z.string().trim().max(2000) }) }, async ({ user, id, body }) => {
    if (!(await bought(user, id))) throw new Problem(403, "Only people who received this product can review it.");
    const status = (await settings(s)).review_moderation ? "waiting" : "published";
    await s.db.run("INSERT INTO reviews (product_id, user_id, stars, text, status) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (product_id, user_id) DO UPDATE SET stars = $3, text = $4, status = $5, written_at = now()", id, user.id, body.stars, body.text, status);
    await s.cache.clear("catalogue");
    return { status };
  });
  routes.get("/admin/reviews", { summary: "Reviews to check", access: "support", query: z.object({ ...paging, status: z.enum(["", "waiting", "published", "hidden"]).default("") }) }, async ({ query }) =>
    toPage(await s.db.all(
      `SELECT r.id, r.stars, r.text, r.status, r.written_at, u.name, p.name AS product, p.id AS product_id, count(*) OVER () AS full_count FROM reviews r JOIN users u ON u.id = r.user_id JOIN products p ON p.id = r.product_id
       WHERE $1 = '' OR r.status = $1 ORDER BY r.status = 'waiting' DESC, r.id DESC LIMIT $2 OFFSET $3`, query.status, query.per_page, (query.page - 1) * query.per_page), query));
  routes.put("/admin/reviews/:id", { summary: "Publish or hide a review", access: "support", body: z.strictObject({ status: z.enum(["published", "hidden"]) }) }, async ({ user, id, body }) => {
    await s.db.transaction(async () => {
      if (!(await s.db.update("reviews", id, body))) throw new Problem(404, "Review not found.");
      await audit(s, user, body.status, "review", id);
    });
    await s.cache.clear("catalogue");
  });

  // ---- support --------------------------------------------------------------------------------------
  routes.in("Support");
  const message = z.strictObject({ text: text(5000) });
  const messages = (id: number) => s.db.all("SELECT m.text, m.staff, m.at, CASE WHEN m.staff THEN 'Cartora' ELSE t.name END AS name FROM ticket_messages m JOIN support_tickets t ON t.id = m.ticket_id WHERE m.ticket_id = $1 ORDER BY m.id", id);
  routes.post("/support/tickets", {
    summary: "Ask us something. Visitors leave an address for the answer", access: "anyone", strict: true, status: 201,
    body: z.strictObject({ subject: text(150), text: text(5000), order_id: z.int().positive().nullable().default(null), name: text(80).optional(), contact: contact.optional() }),
  }, async ({ user, body }) => {
    const to = user ? (user.email ?? user.phone)! : body.contact;
    const name = user?.name ?? body.name;
    if (!to || !name) throw new Problem(400, "Leave your name and an email address or mobile number.");
    if (body.order_id && !(user && (await s.db.get("SELECT 1 FROM orders WHERE id = $1 AND user_id = $2", body.order_id, user.id)))) throw new Problem(404, "Order not found.");
    return s.db.transaction(async () => {
      const id = await s.db.insert("support_tickets", { user_id: user?.id ?? null, name, contact: to, subject: body.subject, order_id: body.order_id });
      await s.db.insert("ticket_messages", { ticket_id: id, user_id: user?.id ?? null, staff: false, text: body.text });
      return { id };
    });
  });
  routes.get("/support/tickets", { summary: "Your questions", access: "customer" }, async ({ user }) =>
    s.db.all("SELECT id, subject, status, created_at, updated_at FROM support_tickets WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 100", user.id));
  routes.get("/support/tickets/:id", { summary: "One question with its answers", access: "customer" }, async ({ user, id }) => {
    const ticket = await s.db.get("SELECT id, subject, status, order_id, created_at FROM support_tickets WHERE id = $1 AND user_id = $2", id, user.id);
    if (!ticket) throw new Problem(404, "Question not found.");
    return { ...ticket, messages: await messages(id) };
  });
  routes.post("/support/tickets/:id/messages", { summary: "Write again", access: "customer", body: message, status: 201 }, async ({ user, id, body }) =>
    s.db.transaction(async () => {
      if (!(await s.db.run("UPDATE support_tickets SET status = 'open', updated_at = now() WHERE id = $1 AND user_id = $2", id, user.id))) throw new Problem(404, "Question not found.");
      await s.db.insert("ticket_messages", { ticket_id: id, user_id: user.id, staff: false, text: body.text });
    }));
  routes.get("/admin/tickets", { summary: "Customers' questions", access: "support", query: z.object({ ...paging, open: flag }) }, async ({ query }) =>
    toPage(await s.db.all(
      `SELECT t.id, t.subject, t.name, t.contact, t.status, t.order_id, t.created_at, t.updated_at, count(*) OVER () AS full_count FROM support_tickets t WHERE NOT $1::boolean OR t.status = 'open'
       ORDER BY t.status = 'open' DESC, t.updated_at DESC LIMIT $2 OFFSET $3`, query.open ?? false, query.per_page, (query.page - 1) * query.per_page), query));
  routes.get("/admin/tickets/:id", { summary: "One question", access: "support" }, async ({ id }) => {
    const ticket = await s.db.get("SELECT * FROM support_tickets WHERE id = $1", id);
    if (!ticket) throw new Problem(404, "Question not found.");
    return { ...ticket, messages: await messages(id) };
  });
  routes.post("/admin/tickets/:id/answer", { summary: "Answer, and close if done", access: "support", status: 201, body: z.strictObject({ text: text(5000), close: z.boolean().default(false) }) }, async ({ user, id, body }) =>
    s.db.transaction(async () => {
      const ticket = await s.db.get<{ user_id: number | null; contact: string; subject: string }>("UPDATE support_tickets SET status = $2, updated_at = now() WHERE id = $1 RETURNING *", id, body.close ? "closed" : "answered");
      if (!ticket) throw new Problem(404, "Question not found.");
      await s.db.insert("ticket_messages", { ticket_id: id, user_id: user.id, staff: true, text: body.text });
      const subject = `Answer to “${ticket.subject}”`;
      if (ticket.user_id) await notify(s, ticket.user_id, subject, body.text, `/support/${id}`);
      else if (ticket.contact) await sendMessage(s, { to: ticket.contact, subject, text: body.text });
      await audit(s, user, "answered", "ticket", id);
    }));
}
