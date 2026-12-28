import { z } from "zod";
import { type Routes, paise } from "../core/http.ts";
import type { Shop } from "../shop.ts";
import { audit } from "./audit.ts";

export const Settings = z.strictObject({
  shipping_fee: paise.default(9_900),
  free_shipping_from: paise.default(1_500_000),
  shipping_tax_percent: z.number().min(0).max(100).default(18),
  reservation_minutes: z.int().min(5).max(120).default(15),
  cancel_after_packing: z.boolean().default(false),
  return_days: z.int().min(0).max(90).default(7),
  max_discount_percent: z.int().min(0).max(90).default(50),
  review_moderation: z.boolean().default(true),
  delivery_pins: z.array(z.string().regex(/^[1-9]\d{0,5}$/, "Use PIN codes or their first digits.")).max(500).default([]), // empty: all of India
});
export type Settings = z.output<typeof Settings>;

export async function settings(s: Shop): Promise<Settings> {
  return Settings.parse((await s.db.get<{ settings: object }>("SELECT settings FROM settings"))?.settings ?? {});
}
export const deliversTo = (pin: string, { delivery_pins }: Settings) => delivery_pins.length === 0 || delivery_pins.some((p) => pin.startsWith(p));

export function settingsRoutes(s: Shop, routes: Routes) {
  routes.in("Settings");
  routes.get("/admin/settings", { summary: "Shipping, cancellation, return and discount rules", access: "any_staff" }, async () => settings(s));
  routes.put("/admin/settings", { summary: "Change the rules", access: "settings", body: Settings }, async ({ user, body }) =>
    s.db.transaction(async () => {
      const before = await settings(s);
      await s.db.run("INSERT INTO settings (settings) VALUES ($1) ON CONFLICT (id) DO UPDATE SET settings = $1", JSON.stringify(body));
      const changes = Object.fromEntries(Object.entries(body).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k as keyof Settings])));
      await audit(s, user, "changed", "settings", 1, changes);
    }));
}
