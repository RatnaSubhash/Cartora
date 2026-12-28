import type { Request, Response } from "express";
import { z } from "zod";
import type { User } from "../modules/auth.ts";

export type Permission =
  | "dashboard" | "products" | "prices" | "inventory" | "orders" | "refunds" | "customers" | "support"
  | "content" | "reports" | "settings" | "staff" | "audit";
/** Who may use an address: anyone, people who are signed in, or staff with a permission. */
export type Access = "anyone" | "customer" | "any_staff" | Permission;

export interface Spec<B extends z.ZodType, Q extends z.ZodType> {
  summary: string;
  access: Access;
  body?: B;
  query?: Q;
  strict?: boolean; // allow only a few tries a minute: passwords and codes
  raw?: "image" | "csv" | "signed"; // the body is a file, or must be kept byte for byte to check its signature
  status?: number;
}
export interface Call<B, Q, U> {
  user: U;
  body: B;
  query: Q;
  id: number; // the :id in the address
  params: Record<string, string>;
  ip: string;
  req: Request;
  res: Response;
}
export interface Route extends Spec<z.ZodType, z.ZodType> {
  method: "get" | "post" | "put" | "delete";
  path: string;
  module: string;
  run(call: Call<any, any, any>): Promise<unknown>;
}

export class Routes {
  readonly all: Route[] = [];
  private module = "";
  in(module: string): this {
    this.module = module;
    return this;
  }
  private add(method: Route["method"]) {
    return <A extends Access, B extends z.ZodType = z.ZodUndefined, Q extends z.ZodType = z.ZodUndefined>(
      path: string,
      spec: Spec<B, Q> & { access: A },
      run: (call: Call<z.output<B>, z.output<Q>, A extends "anyone" ? User | undefined : User>) => Promise<unknown>,
    ) => void this.all.push({ method, path, module: this.module, ...spec, run } as unknown as Route);
  }
  readonly get = this.add("get");
  readonly post = this.add("post");
  readonly put = this.add("put");
  readonly delete = this.add("delete");
}

// Input rules used in several places.
export const text = (max: number) => z.string().trim().min(1, "Fill this in.").max(max);
export const paise = z.int().min(0).max(10_000_000_000);
export const pin = z.string().trim().regex(/^[1-9]\d{5}$/, "Enter a six-digit PIN code.");
export const phone = z.string().transform((v) => v.replace(/[\s()-]/g, "").replace(/^(\+91|91|0)(?=\d{10}$)/, ""))
  .pipe(z.string().regex(/^[6-9]\d{9}$/, "Enter a ten-digit Indian mobile number.")).transform((v) => `+91${v}`);
export const email = z.string().trim().toLowerCase().pipe(z.email("Enter an email address.").max(200));
/** An email address or a mobile number, whichever it looks like. */
export const contact = z.string().max(200).transform((value, ctx) => {
  const result = (value.includes("@") ? email : phone).safeParse(value);
  if (result.success) return result.data;
  ctx.addIssue({ code: "custom", message: "Enter an email address or a ten-digit Indian mobile number." });
  return z.NEVER;
});
export const flag = z.enum(["1", "true", "0", "false", ""]).transform((v) => v === "1" || v === "true").optional();
export const paging = { page: z.coerce.number().int().min(1).max(100_000).default(1), per_page: z.coerce.number().int().min(1).max(100).default(24) };

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  per_page: number;
}
/** Takes the total from a `count(*) OVER () AS full_count` column. */
export function toPage<T extends object>(rows: T[], { page, per_page }: { page: number; per_page: number }): Page<Omit<T, "full_count">> {
  const total = Number((rows[0] as { full_count?: number } | undefined)?.full_count ?? 0);
  return { items: rows.map(({ full_count: _, ...row }: any) => row), total, page, per_page };
}

/** Describes every address in the OpenAPI format. Made from the routes themselves, so it can't be out of date. */
export function openApi(routes: Route[], permissions: string[]) {
  const schema = (type: z.ZodType) => {
    const { $schema: _, ...rest } = z.toJSONSchema(type, { io: "input", unrepresentable: "any" });
    return rest;
  };
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of routes) {
    const names = [...r.path.matchAll(/:(\w+)/g)].map((m) => m[1]!);
    const query = r.query ? (schema(r.query) as { properties?: Record<string, object>; required?: string[] }) : {};
    const needs = permissions.includes(r.access) ? `Needs the permission “${r.access}”.` : { anyone: "Open to anyone.", customer: "Needs a signed-in user.", any_staff: "Needs a staff account." }[r.access as "anyone"];
    const answer = (description: string) => ({ description, content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } });
    (paths[r.path.replace(/:(\w+)/g, "{$1}")] ??= {})[r.method] = {
      tags: [r.module],
      summary: r.summary,
      description: needs,
      ...(r.access !== "anyone" && { security: [{ session: [] }] }),
      parameters: [
        ...names.map((name) => ({ name, in: "path", required: true, schema: { type: name === "id" ? "integer" : "string" } })),
        ...Object.entries(query.properties ?? {}).map(([name, s]) => ({ name, in: "query", required: false, schema: s })),
        ...(r.method === "get" || r.raw === "signed" ? [] : [{ name: "X-Requested-With", in: "header", required: true, schema: { type: "string", const: "cartora" } }]),
      ],
      ...(r.body && { requestBody: { required: true, content: { "application/json": { schema: schema(r.body) } } } }),
      ...(r.raw && { requestBody: { required: true, content: { [{ image: "image/*", csv: "text/csv", signed: "application/json" }[r.raw]]: { schema: {} } } } }),
      responses: {
        [r.status ?? "2XX"]: { description: r.status ? "Done" : "Done. 204 if there is nothing to return" },
        ...(r.body || r.query ? { 400: answer("The input is not valid") } : {}),
        ...(r.access === "anyone" ? {} : { 401: answer("Not signed in") }),
        ...(["anyone", "customer"].includes(r.access) ? {} : { 403: answer("Not allowed") }),
        429: answer("Too many requests"),
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Cartora API", version: "1.0.0", description: "Amounts are in paise and include GST. /api always means the newest version, which is /api/v1." },
    servers: [{ url: "/api/v1" }],
    paths,
    components: {
      securitySchemes: { session: { type: "apiKey", in: "cookie", name: "session" } },
      schemas: {
        Error: {
          type: "object", required: ["error"],
          properties: { error: { type: "object", required: ["code", "message"], properties: { code: { type: "string" }, message: { type: "string" }, field: { type: "string" } } } },
        },
      },
    },
  };
}
