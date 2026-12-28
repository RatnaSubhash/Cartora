import { z } from "zod";
import { type Routes, paging, toPage } from "../core/http.ts";
import { request } from "../core/log.ts";
import type { Shop } from "../shop.ts";
import type { User } from "./auth.ts";

/** Records what staff did. Written in the same transaction as the change. */
export async function audit(s: Shop, user: User | undefined, action: string, entity: string, id: number | string, details: object = {}): Promise<void> {
  await s.db.insert("audit_logs", { user_id: user?.id ?? null, action, entity, entity_id: String(id), details, ip: request.getStore()?.ip ?? null });
}

export function auditRoutes(s: Shop, routes: Routes) {
  routes.in("Activity log").get("/admin/audit", {
    summary: "What staff changed, newest first", access: "audit",
    query: z.object({ ...paging, entity: z.string().max(40).optional() }),
  }, async ({ query }) =>
    toPage(await s.db.all(
      `SELECT a.id, a.action, a.entity, a.entity_id, a.details, a.ip, a.at, u.name AS user_name, count(*) OVER () AS full_count
       FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id WHERE $1::text IS NULL OR a.entity = $1
       ORDER BY a.id DESC LIMIT $2 OFFSET $3`, query.entity ?? null, query.per_page, (query.page - 1) * query.per_page), query));
}
