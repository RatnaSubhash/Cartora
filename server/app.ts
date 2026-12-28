import { randomUUID } from "node:crypto";
import { join } from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { type Permission, type Route, Routes, openApi } from "./core/http.ts";
import type { Handler, Regular } from "./core/jobs.ts";
import { log, request } from "./core/log.ts";
import { Problem } from "./core/problem.ts";
import { PHOTO_NAME, folderStorage, photoType } from "./core/storage.ts";
import { auditRoutes } from "./modules/audit.ts";
import { type User, authRoutes, sessionToken, userBySession } from "./modules/auth.ts";
import { cartRoutes } from "./modules/cart.ts";
import { catalogueRoutes } from "./modules/catalogue.ts";
import { contentRoutes } from "./modules/content.ts";
import { inventoryRoutes } from "./modules/inventory.ts";
import { notificationRoutes } from "./modules/notifications.ts";
import { orderRoutes } from "./modules/orders.ts";
import { expireOrders, handleWebhook, paymentRoutes, reconcile, sendRefund } from "./modules/payments.ts";
import { reportRoutes } from "./modules/reports.ts";
import { settingsRoutes } from "./modules/settings.ts";
import { shippingRoutes } from "./modules/shipping.ts";
import { userRoutes } from "./modules/users.ts";
import type { Shop } from "./shop.ts";

const WEB = join(import.meta.dirname, "..", "web");
const examples = folderStorage(join(import.meta.dirname, "..", "catalogue")); // photos of the demo products

export const HANDLERS: Record<string, Handler> = { message: (s, message) => s.send(message), webhook: handleWebhook, refund: sendRefund };
export const REGULAR: Regular[] = [
  { name: "reconcile", seconds: 60, run: reconcile },
  { name: "expire orders", seconds: 20, run: expireOrders },
  {
    name: "clean up", seconds: 3600,
    run: async (s) => {
      await s.db.run("DELETE FROM sessions WHERE expires_at < now()");
      await s.db.run("DELETE FROM codes WHERE created_at < now() - interval '1 day'");
      await s.db.run("DELETE FROM auth_events WHERE at < now() - interval '1 year'");
      await s.db.run("DELETE FROM notifications WHERE created_at < now() - interval '1 year'");
      await s.db.run("DELETE FROM payment_webhooks WHERE processed_at < now() - interval '1 year'");
    },
  },
];

export function allRoutes(s: Shop): Route[] {
  const routes = new Routes();
  for (const add of [authRoutes, userRoutes, catalogueRoutes, contentRoutes, cartRoutes, orderRoutes, paymentRoutes, shippingRoutes, notificationRoutes, inventoryRoutes, reportRoutes, settingsRoutes, auditRoutes]) add(s, routes);
  return routes.all;
}

/** Is it alive, can it work, and how is it doing. */
function machineRoutes(app: express.Express, s: Shop) {
  app.get("/healthz", (_req, res) => void res.json({ ok: true }));
  app.get("/readyz", async (_req, res) => {
    const ready = await s.db.get("SELECT 1").then(() => true, () => false);
    res.status(ready ? 200 : 503).json({ ok: ready });
  });
  app.get("/metrics", async (req, res) => {
    if (!s.metricsToken || req.get("Authorization") !== `Bearer ${s.metricsToken}`) return void res.status(404).end();
    const state = (await s.db.get<{ waiting: number; failed: number; pending: number; backup: number }>(
      "SELECT (SELECT count(*) FROM jobs WHERE failed_at IS NULL AND run_at <= now()) AS waiting, (SELECT count(*) FROM jobs WHERE failed_at IS NOT NULL) AS failed, (SELECT count(*) FROM orders WHERE status = 'pending_payment') AS pending, (SELECT coalesce(extract(epoch FROM max(at)), 0) FROM backups) AS backup"))!;
    s.metrics.waiting.set(state.waiting);
    s.metrics.failed.set(state.failed);
    s.metrics.pending.set(state.pending);
    s.metrics.backup.set(Number(state.backup));
    res.type(s.metrics.registry.contentType).send(await s.metrics.registry.metrics());
  });
}
/** All a program needs that only does background work. */
export function createWorkerApp(s: Shop) {
  const app = express().disable("x-powered-by");
  machineRoutes(app, s);
  return app;
}

export function createApp(s: Shop) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", s.proxies);

  const checkout = "https://checkout.razorpay.com https://api.razorpay.com";
  const policy = s.gateway.simulated
    ? "default-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"
    : `default-src 'self'; script-src 'self' ${checkout}; frame-src ${checkout}; connect-src 'self' https://*.razorpay.com; img-src 'self' https://*.razorpay.com; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`;
  app.use((req, res, go) => {
    res.set({ "Content-Security-Policy": policy, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", ...(s.https && { "Strict-Transport-Security": "max-age=31536000" }) });
    const started = performance.now();
    const id = randomUUID();
    res.set("X-Request-Id", id);
    res.on("finish", () => {
      const seconds = (performance.now() - started) / 1000;
      const route = (res.locals.route as string | undefined) ?? "other";
      s.metrics.requests.observe({ method: req.method, route, status: res.statusCode }, seconds);
      if (route !== "other") request.run({ id, ip: req.ip ?? "" }, () => log.info("request", { method: req.method, route, status: res.statusCode, ms: Math.round(seconds * 1000) }));
    });
    request.run({ id, ip: req.ip ?? "" }, go);
  });

  machineRoutes(app, s);
  if (s.demo) app.use("/simulator/v1", s.demo.simulator.router());

  // ---- the API --------------------------------------------------------------------------------------
  const api = express.Router();
  const routes = allRoutes(s);
  const permissions = new Set<string>(["dashboard", "products", "prices", "inventory", "orders", "refunds", "customers", "support", "content", "reports", "settings", "staff", "audit"] satisfies Permission[]);
  const document = openApi(routes, [...permissions]);
  api.use((_req, res, go) => (res.set({ "Cache-Control": "no-store", "API-Version": "1" }), go()));
  api.get("/openapi.json", (_req, res) => void res.json(document));

  const limit = async (key: string, most: number) => {
    if ((await s.store.count(`limit:${key}:${Math.floor(Date.now() / 60_000)}`, 60)) > most) throw new Problem(429, "Too many requests. Wait a minute and try again.");
  };
  const parsers = { image: express.raw({ type: "image/*", limit: "5mb" }), csv: express.text({ type: "text/csv", limit: "10mb" }), signed: express.raw({ type: () => true, limit: "1mb" }), json: express.json({ limit: "256kb" }) };
  const allow = (route: Route, user: User | undefined) => {
    if (route.access === "anyone") return;
    if (!user) throw new Problem(401, "Please sign in.");
    if (route.access === "customer") return;
    if (!user.staff || (route.access !== "any_staff" && !user.permissions.includes(route.access as Permission))) throw new Problem(403, "Your account can't do this.");
    if (s.staffTwoStep && !user.two_step) throw new Problem(403, "Staff need two-step sign-in. Turn it on in your account.", "two_step_needed");
  };
  for (const route of routes) {
    api[route.method](
      route.path,
      async (req: Request, res: Response, go: NextFunction) => {
        res.locals.route = route.path;
        await limit(req.ip ?? "", route.raw === "signed" ? s.perMinute * 10 : s.perMinute);
        if (route.strict) await limit(`strict:${req.ip}`, Math.ceil(s.perMinute / 15));
        // Together with SameSite cookies: a page on another site can't send this header without permission.
        if (route.method !== "get" && route.raw !== "signed" && req.get("X-Requested-With") !== "cartora") throw new Problem(403, "Unexpected request.");
        const token = sessionToken(s, req);
        res.locals.user = token ? await userBySession(s, token) : undefined;
        allow(route, res.locals.user); // before the body is read, so strangers can't send large files
        go();
      },
      parsers[route.raw ?? "json"],
      async (req: Request, res: Response) => {
        const params = req.params as Record<string, string>;
        const result = await route.run({
          user: res.locals.user, req, res, params, ip: req.ip ?? "",
          id: "id" in params ? z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(params.id) : 0,
          body: route.body ? route.body.parse(req.body ?? {}) : req.body,
          query: route.query ? route.query.parse(req.query) : {},
        });
        if (res.headersSent) return;
        if (result === undefined) res.status(route.status ?? 204).end();
        else res.status(route.status ?? 200).json(result);
      },
    );
  }
  api.use(() => {
    throw new Problem(404, "There is no such address in the API.");
  });
  app.use("/api/v1", api);
  app.use("/api", api);

  // ---- pages and photos -----------------------------------------------------------------------------
  app.get("/photos/:name", async (req, res) => {
    const { name } = req.params;
    const photo = PHOTO_NAME.test(name) ? ((s.demo && (await examples.get(name))) ?? (await s.storage.get(name)) ?? (await examples.get(name))) : undefined;
    if (!photo) return void res.status(404).end();
    // The name is made from the content, so a CDN and browsers may keep it for good.
    res.set("Cache-Control", "public, max-age=31536000, immutable").type(photoType(name)).send(photo);
  });
  app.use(express.static(WEB, { redirect: false, setHeaders: (res, path) => void res.set("Cache-Control", /\.(woff2|webp)$/.test(path) ? "public, max-age=604800" : "no-cache") }));
  // Every other address is a page that the browser draws.
  app.get(/^\/[^.]*$/, (_req, res) => void res.set("Cache-Control", "no-cache").sendFile(join(WEB, "index.html")));

  app.use((error: unknown, _req: Request, res: Response, _go: NextFunction) => {
    const answer = (status: number, code: string, message: string, field?: string) => void res.status(status).json({ error: { code, message, ...(field && { field }) } });
    if (res.headersSent) return void res.destroy();
    if (error instanceof Problem) {
      if (error.status >= 500) log.warn("Outside service problem", { error });
      return answer(error.status, error.code, error.message);
    }
    if (error instanceof z.ZodError) {
      const { path, message } = error.issues[0]!;
      const field = path.filter((p) => typeof p === "string").at(-1) as string | undefined;
      const name = field?.replaceAll("_", " ");
      return answer(400, "invalid", name ? `${name[0]!.toUpperCase()}${name.slice(1)}: ${message}` : message, field);
    }
    const status = (error as { status?: number }).status;
    if (status === 413) return answer(413, "too_large", "That is too large. Photos can be up to 5 MB.");
    if (status && status < 500) return answer(status, "invalid", "The request could not be read.");
    log.error("Request failed", { error });
    const { code = "", message } = error as { code?: string; message: string };
    if (/^(ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|57P|08)/.test(code) || /timeout exceeded when trying to connect|Connection terminated/.test(message)) {
      return answer(503, "unavailable", "The shop is unavailable for a moment. Please try again shortly.");
    }
    answer(500, "internal", "Something went wrong in the shop. Nothing was changed.");
  });
  return app;
}
