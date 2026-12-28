import { z } from "zod";
import { toCsv } from "../core/csv.ts";
import type { Routes } from "../core/http.ts";
import { Problem } from "../core/problem.ts";
import type { Shop } from "../shop.ts";

// Sales count on the day they were paid, refunds on the day they were sent back. Every report covers whole days in India.
const PERIOD = ">= $1::date AND";
const paid = `o.paid_at ${PERIOD} o.paid_at < $2::date + 1`;
interface Report {
  title: string;
  columns: Record<string, string>; // column: heading. Amounts have headings with ₹
  sql: string;
  dated?: false;
}
const REPORTS: Record<string, Report> = {
  "sales": {
    title: "Sales by day", columns: { day: "Day", orders: "Orders", sales: "Sales ₹", tax: "Of this GST ₹", refunds: "Refunds ₹", net: "Net ₹" },
    sql: `SELECT to_char(d, 'YYYY-MM-DD') AS day, coalesce(o.orders, 0)::int AS orders, coalesce(o.sales, 0)::bigint AS sales, coalesce(o.tax, 0)::bigint AS tax, coalesce(r.refunds, 0)::bigint AS refunds, (coalesce(o.sales, 0) - coalesce(r.refunds, 0))::bigint AS net
      FROM generate_series($1::date, $2::date, '1 day') d
      LEFT JOIN (SELECT o.paid_at::date AS day, count(*) AS orders, sum(total) AS sales, sum(tax) AS tax FROM orders o WHERE ${paid} GROUP BY 1) o ON o.day = d::date
      LEFT JOIN (SELECT processed_at::date AS day, sum(amount) AS refunds FROM refunds WHERE status = 'processed' AND processed_at ${PERIOD} processed_at < $2::date + 1 GROUP BY 1) r ON r.day = d::date ORDER BY d`,
  },
  "categories": {
    title: "Sales by category", columns: { category: "Category", pieces: "Pieces", orders: "Orders", sales: "Sales ₹" },
    sql: `SELECT i.category, sum(i.quantity)::int AS pieces, count(DISTINCT o.id)::int AS orders, sum(i.total)::bigint AS sales FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${paid} GROUP BY 1 ORDER BY sales DESC`,
  },
  "products": {
    title: "Sales by product", columns: { name: "Product", options: "Options", sku: "SKU", pieces: "Pieces", sales: "Sales ₹" },
    sql: `SELECT i.name, i.options, i.sku, sum(i.quantity)::int AS pieces, sum(i.total)::bigint AS sales FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${paid} GROUP BY 1, 2, 3 ORDER BY sales DESC LIMIT 5000`,
  },
  "orders": {
    title: "Orders", columns: { number: "Order", placed: "Placed", status: "Status", customer: "Customer", state: "State", subtotal: "Products ₹", discount: "Discount ₹", shipping: "Shipping ₹", total: "Total ₹" },
    sql: `SELECT o.number, to_char(o.placed_at, 'YYYY-MM-DD HH24:MI') AS placed, o.status, u.name AS customer, o.address->>'state' AS state, o.subtotal, o.discount, o.shipping, o.total FROM orders o JOIN users u ON u.id = o.user_id
      WHERE o.placed_at ${PERIOD} o.placed_at < $2::date + 1 ORDER BY o.id DESC LIMIT 50000`,
  },
  "inventory": {
    title: "Stock today", dated: false, columns: { name: "Product", options: "Options", sku: "SKU", on_hand: "In stock", reserved: "Kept for orders", available: "Free", low: "Low", value: "Value at sale price ₹" },
    sql: `SELECT p.name, (SELECT string_agg(key || ': ' || value, ', ') FROM jsonb_each_text(v.attributes)) AS options, v.sku, n.on_hand, n.reserved, n.on_hand - n.reserved AS available, CASE WHEN n.on_hand - n.reserved <= n.low_at THEN 'yes' ELSE '' END AS low, n.on_hand * v.price AS value
      FROM inventory n JOIN product_variants v ON v.id = n.variant_id JOIN products p ON p.id = v.product_id WHERE v.active ORDER BY p.name, v.position LIMIT 50000`,
  },
  "customers": {
    title: "Customers", columns: { name: "Customer", since: "Since", orders: "Orders", spent: "Spent ₹", last: "Last order" },
    sql: `SELECT u.name, to_char(u.created_at, 'YYYY-MM-DD') AS since, count(*)::int AS orders, sum(o.total)::bigint AS spent, to_char(max(o.paid_at), 'YYYY-MM-DD') AS last FROM users u JOIN orders o ON o.user_id = u.id WHERE ${paid} GROUP BY u.id ORDER BY spent DESC LIMIT 50000`,
  },
  "activity": {
    title: "Customer activity by day", columns: { day: "Day", registered: "New customers", signed_in: "Customers signed in", ordered: "Customers who ordered", reviews: "Reviews" },
    sql: `SELECT to_char(d, 'YYYY-MM-DD') AS day, (SELECT count(*)::int FROM users WHERE created_at >= d AND created_at < d + interval '1 day') AS registered,
        (SELECT count(DISTINCT user_id)::int FROM auth_events WHERE event = 'signed in' AND at >= d AND at < d + interval '1 day') AS signed_in,
        (SELECT count(DISTINCT user_id)::int FROM orders WHERE placed_at >= d AND placed_at < d + interval '1 day') AS ordered,
        (SELECT count(*)::int FROM reviews WHERE written_at >= d AND written_at < d + interval '1 day') AS reviews FROM generate_series($1::date, $2::date, '1 day') d ORDER BY d`,
  },
  "payments": {
    title: "Payments", columns: { at: "Time", order_number: "Order", gateway_payment_id: "Payment", method: "Method", status: "Status", amount: "Amount ₹", error: "Problem" },
    sql: `SELECT to_char(p.created_at, 'YYYY-MM-DD HH24:MI') AS at, o.number AS order_number, p.gateway_payment_id, p.method, p.status, p.amount, p.error FROM payments p JOIN orders o ON o.id = p.order_id WHERE p.created_at ${PERIOD} p.created_at < $2::date + 1 ORDER BY p.id DESC LIMIT 50000`,
  },
  "refunds": {
    title: "Refunds", columns: { at: "Requested", order_number: "Order", amount: "Amount ₹", reason: "Reason", status: "Status", requested_by: "By" },
    sql: `SELECT to_char(r.created_at, 'YYYY-MM-DD HH24:MI') AS at, o.number AS order_number, r.amount, r.reason, r.status, coalesce(u.name, 'System') AS requested_by FROM refunds r JOIN orders o ON o.id = r.order_id LEFT JOIN users u ON u.id = r.requested_by WHERE r.created_at ${PERIOD} r.created_at < $2::date + 1 ORDER BY r.id DESC LIMIT 50000`,
  },
};

export function reportRoutes(s: Shop, routes: Routes) {
  routes.in("Reports");
  routes.get("/admin/dashboard", { summary: "The state of the shop", access: "dashboard" }, async ({ user }) => {
    const money = user.permissions.includes("reports");
    const totals = await s.db.get(
      `SELECT count(*) FILTER (WHERE paid_at IS NOT NULL)::int AS orders, count(*) FILTER (WHERE status IN ('confirmed', 'packed'))::int AS to_send, count(*) FILTER (WHERE status = 'pending_payment')::int AS waiting_for_payment,
         count(*) FILTER (WHERE status = 'shipped')::int AS on_the_way, count(*) FILTER (WHERE status = 'delivered')::int AS completed,
         (SELECT count(*)::int FROM users WHERE role_id = 'customer' AND status <> 'deleted') AS customers, (SELECT count(*)::int FROM returns WHERE status IN ('requested', 'approved')) AS returns,
         (SELECT count(*)::int FROM support_tickets WHERE status = 'open') AS tickets, (SELECT count(*)::int FROM reviews WHERE status = 'waiting') AS reviews, (SELECT count(*)::int FROM refunds WHERE status = 'failed') AS failed_refunds FROM orders`);
    return {
      ...totals,
      ...(money && (await s.db.get("SELECT coalesce(sum(total) FILTER (WHERE paid_at IS NOT NULL), 0)::bigint AS sales, (SELECT coalesce(sum(amount), 0)::bigint FROM refunds WHERE status = 'processed') AS refunds FROM orders"))),
      low_stock: await s.db.all(
        `SELECT p.name, v.sku, v.attributes, n.on_hand - n.reserved AS available FROM inventory n JOIN product_variants v ON v.id = n.variant_id JOIN products p ON p.id = v.product_id
         WHERE v.active AND p.active AND n.on_hand - n.reserved <= n.low_at ORDER BY available, p.name LIMIT 10`),
      recent_payments: money ? await s.db.all("SELECT p.status, p.amount, p.method, p.created_at, o.id AS order_id, o.number FROM payments p JOIN orders o ON o.id = p.order_id ORDER BY p.id DESC LIMIT 8") : [],
      days: money ? await s.db.all(REPORTS.sales!.sql, ...(Object.values((await s.db.get("SELECT (now() - interval '29 days')::date::text AS a, now()::date::text AS b"))!))) : [],
    };
  });
  const query = z.object({ from: z.iso.date().optional(), to: z.iso.date().optional(), format: z.enum(["json", "csv"]).default("json") });
  routes.get("/admin/reports", { summary: "The reports there are", access: "reports" }, async () => Object.entries(REPORTS).map(([id, { title, dated }]) => ({ id, title, dated: dated !== false })));
  routes.get("/admin/reports/:report", { summary: "One report for a period, also as a spreadsheet", access: "reports", query }, async ({ params, query, res }) => {
    const report = Object.hasOwn(REPORTS, params.report!) ? REPORTS[params.report!]! : undefined;
    if (!report) throw new Problem(404, "There is no such report.");
    const { a, b, days } = (await s.db.get("SELECT coalesce($1::date, (now() - interval '29 days')::date)::text AS a, coalesce($2::date, now()::date)::text AS b, coalesce($2::date, now()::date) - coalesce($1::date, (now() - interval '29 days')::date) AS days", query.from ?? null, query.to ?? null))!;
    if (days < 0 || days > 1100) throw new Problem(400, "Choose a period of up to three years.");
    const rows = await s.db.all(report.sql, ...(report.dated === false ? [] : [a, b]));
    const columns = Object.entries(report.columns);
    if (query.format === "json") return { title: report.title, from: a, to: b, dated: report.dated !== false, columns: columns.map(([key, label]) => ({ key, label, money: label.includes("₹") })), rows };
    const csv = toCsv(columns.map(([, label]) => label), rows.map((r) => Object.fromEntries(columns.map(([key, label]) => [label, label.includes("₹") && r[key] !== null ? r[key] / 100 : r[key]]))));
    return void res.attachment(`${params.report}${report.dated === false ? "" : `-${a}-to-${b}`}.csv`).type("text/csv").send(csv);
  });
}
