import { taxWithin } from "./tax.ts";
import type { Settings } from "./settings.ts";

export interface Line {
  price: number;
  quantity: number;
  tax_percent: number;
}
export interface Discount {
  percent: number | null;
  amount: number | null;
  max_discount: number | null;
}

/**
 * Works out what an order costs, in paise. Prices include GST, so the tax is taken out of the amounts, not added to them.
 * A discount is spread over the lines, because GST and refunds are calculated for each line.
 */
export function bill<L extends Line>(lines: L[], coupon: Discount | undefined, rules: Settings) {
  const subtotal = lines.reduce((sum, l) => sum + l.price * l.quantity, 0);
  const limit = Math.floor((subtotal * rules.max_discount_percent) / 100);
  const wanted = coupon ? (coupon.amount ?? Math.floor((subtotal * coupon.percent!) / 100)) : 0;
  const discount = Math.min(wanted, coupon?.max_discount ?? Infinity, limit);

  let [left, rest] = [discount, subtotal];
  const items = lines.map((line) => {
    const full = line.price * line.quantity;
    const share = rest ? Math.round((left * full) / rest) : 0; // the last line takes what is left, so the sum is exact
    left -= share;
    rest -= full;
    const total = full - share;
    return { ...line, discount: share, total, tax: taxWithin(total, line.tax_percent) };
  });
  const goods = subtotal - discount;
  const shipping = lines.length === 0 || goods >= rules.free_shipping_from ? 0 : rules.shipping_fee;
  return {
    items, subtotal, discount, shipping, total: goods + shipping,
    tax: items.reduce((sum, i) => sum + i.tax, 0) + taxWithin(shipping, rules.shipping_tax_percent),
  };
}
