import { z } from "zod";
import { enqueue } from "../core/jobs.ts";
import { type Routes, paging, toPage } from "../core/http.ts";
import type { Message } from "../integrations/messages.ts";
import type { Shop } from "../shop.ts";

/** Sends in the background, with retries. How long a request takes must not show who has an account. */
export const sendMessage = (s: Shop, message: Message) => enqueue(s, "message", message);

/** Tells a customer something, in the shop and by email or SMS. */
export async function notify(s: Shop, userId: number, subject: string, text: string, link = ""): Promise<void> {
  const user = await s.db.get<{ email: string | null; phone: string | null; status: string }>("SELECT email, phone, status FROM users WHERE id = $1", userId);
  if (!user || user.status === "deleted") return;
  await s.db.insert("notifications", { user_id: userId, subject, text, link });
  await sendMessage(s, { to: user.email ?? user.phone!, subject, text });
}

export function notificationRoutes(s: Shop, routes: Routes) {
  routes.in("Notifications");
  routes.get("/notifications", { summary: "Your notifications", access: "customer", query: z.object(paging) }, async ({ user, query }) =>
    toPage(await s.db.all(
      `SELECT id, subject, text, link, read_at, created_at, count(*) OVER () AS full_count FROM notifications
       WHERE user_id = $1 ORDER BY id DESC LIMIT $2 OFFSET $3`, user.id, query.per_page, (query.page - 1) * query.per_page), query));
  routes.post("/notifications/read", { summary: "Mark all as read", access: "customer" }, async ({ user }) =>
    void (await s.db.run("UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL", user.id)));
}
