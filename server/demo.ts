// An invented shop for `npm run demo`. Orders go through the real rules and the simulated gateway, then get earlier dates.
import { randomUUID } from "node:crypto";
import { hashPassword } from "./core/crypto.ts";
import { workOnce } from "./core/jobs.ts";
import { HANDLERS } from "./app.ts";
import { type User, byContact } from "./modules/auth.ts";
import { addToCart, cartLines } from "./modules/cart.ts";
import { ProductInput, saveProduct } from "./modules/catalogue.ts";
import { moveStock } from "./modules/inventory.ts";
import { cancelOrder, placeOrder } from "./modules/orders.ts";
import { bill } from "./modules/pricing.ts";
import { Settings, settings } from "./modules/settings.ts";
import type { Shop } from "./shop.ts";

type Variants = [options: Record<string, string>, stock: number, extra?: number][];
interface Example {
  photo: string; name: string; category: [string, string?]; price: number; was?: number; days: number; featured?: boolean; hsn: string; gst: number; text: string; specs: Record<string, string>; variants: Variants;
}
const sizes = (option: string, values: string[], stock: number[]): Variants => values.map((v, i) => [{ [option]: v }, stock[i]!]);
const EXAMPLES: Example[] = [
  { photo: "handbag", name: "Red Leather Handbag", category: ["Accessories", "Bags"], price: 24_999, was: 32_999, days: 200, featured: true, hsn: "4202", gst: 18, text: "A structured top-handle bag in smooth leather, with a turn-lock clasp and a removable shoulder strap.", specs: { Material: "Leather", Width: "28 cm", Closure: "Turn lock" }, variants: [[{ Colour: "Red" }, 8]] },
  { photo: "dress", name: "Scarlet Evening Dress", category: ["Clothing", "Dresses"], price: 37_999, days: 12, featured: true, hsn: "6204", gst: 18, text: "A sleeveless floor-length dress with a full, flowing skirt.", specs: { Material: "Viscose satin", Length: "Floor-length", Care: "Dry clean only" }, variants: sizes("Size", ["S", "M", "L"], [3, 5, 0]) },
  { photo: "strap-watch", name: "Classic Leather-Strap Watch", category: ["Watches"], price: 18_499, days: 90, featured: true, hsn: "9102", gst: 18, text: "A slim watch with a plain white dial, a rose-tone case and a taupe leather strap.", specs: { Case: "38 mm", Movement: "Quartz", "Water resistance": "30 m" }, variants: [[{ Colour: "Taupe" }, 12]] },
  { photo: "coat", name: "Belted Camel Coat", category: ["Clothing", "Coats"], price: 58_999, days: 9, featured: true, hsn: "6202", gst: 18, text: "A double-breasted wool coat with wide lapels and a tie belt.", specs: { Material: "80% wool, 20% polyamide", Lining: "Viscose" }, variants: sizes("Size", ["S", "M", "L"], [2, 4, 5]) },
  { photo: "sunglasses", name: "Black Square Sunglasses", category: ["Accessories", "Eyewear"], price: 9_499, was: 11_999, days: 160, featured: true, hsn: "9004", gst: 18, text: "A classic square frame with dark lenses.", specs: { Frame: "Acetate", Lenses: "Category 3" }, variants: [[{ Colour: "Black" }, 25]] },
  { photo: "oxfords", name: "Brown Leather Derbies", category: ["Shoes"], price: 28_999, days: 120, featured: true, hsn: "6403", gst: 18, text: "Lace-up shoes in polished brown leather with a stitched toe.", specs: { Upper: "Leather", Sole: "Leather with rubber heel" }, variants: sizes("Size", ["40", "41", "42", "43"], [4, 6, 6, 2]) },
  { photo: "pearls", name: "Pearl Necklace", category: ["Jewellery"], price: 49_999, was: 62_999, days: 140, featured: true, hsn: "7116", gst: 3, text: "A single strand of pearls with a jewelled clasp, in a presentation box.", specs: { Length: "45 cm", Pearls: "Freshwater, 7 mm" }, variants: [[{}, 4]] },
  { photo: "white-watch", name: "White Silicone Watch", category: ["Watches"], price: 12_999, days: 20, featured: true, hsn: "9102", gst: 18, text: "A round black display on a soft white strap.", specs: { Case: "42 mm", Strap: "Silicone" }, variants: [[{ Colour: "White" }, 14]] },
  { photo: "pampas", name: "Pampas Grass in Glass Vase", category: ["Home"], price: 5_499, days: 6, hsn: "0604", gst: 5, text: "Dried pampas grass in a clear floor vase. It needs no water.", specs: { Height: "90 cm" }, variants: [[{}, 15]] },
  { photo: "bedding", name: "Grey Linen Bedding", category: ["Home"], price: 20_999, was: 24_999, days: 180, hsn: "6302", gst: 5, text: "A duvet cover and two pillowcases in washed linen.", specs: { Material: "Linen", Care: "Wash at 40 °C" }, variants: [[{ Size: "Single" }, 6], [{ Size: "Double" }, 9, 4_000]] },
  { photo: "wallet", name: "Brown Leather Wallet", category: ["Accessories", "Bags"], price: 7_499, days: 210, hsn: "4202", gst: 18, text: "A bifold wallet in full-grain leather that darkens with use.", specs: { Cards: "8", Material: "Full-grain leather" }, variants: [[{ Colour: "Brown" }, 30]] },
  { photo: "ring", name: "Halo Diamond Ring", category: ["Jewellery"], price: 145_999, days: 100, hsn: "7113", gst: 3, text: "A round stone in a halo setting on a split band.", specs: { Metal: "18 ct white gold" }, variants: sizes("Size", ["12", "14"], [1, 2]) },
  { photo: "heels", name: "Floral Heels", category: ["Shoes"], price: 19_999, was: 23_999, days: 150, hsn: "6404", gst: 18, text: "Pointed high heels in a blue floral print.", specs: { Heel: "9 cm", Upper: "Printed satin" }, variants: sizes("Size", ["37", "38"], [0, 0]) },
  { photo: "tshirt", name: "Lucky Cat T-Shirt", category: ["Clothing", "Tops"], price: 1_999, days: 15, hsn: "6109", gst: 5, text: "A sand-coloured cotton T-shirt with a blue print.", specs: { Material: "Cotton", Care: "Wash at 30 °C" }, variants: sizes("Size", ["S", "M", "L", "XL"], [20, 30, 25, 10]) },
  { photo: "beauty", name: "Make-up Brush and Colour Set", category: ["Beauty"], price: 6_999, days: 25, hsn: "3304", gst: 18, text: "Brushes, bronzer, mascara and lip colour in rose tones.", specs: { Pieces: "9" }, variants: [[{}, 18]] },
];

const PAGES = [
  ["page", "privacy", "Privacy", "This is an example text for the demonstration shop. Have your own reviewed by a lawyer.\n\n## What we keep\n\nYour name, contact details, addresses and orders, so that we can deliver what you buy.\n\n## How long\n\nInvoices are kept as long as tax law requires. Everything else is removed when you delete your account."],
  ["page", "returns-policy", "Returns and refunds", "This is an example text for the demonstration shop.\n\nYou can ask for a return on the order's page within 7 days after delivery. We book the parcel, and refund you once the products are back."],
  ["page", "terms", "Terms of sale", "This is an example text for the demonstration shop. Have your own reviewed by a lawyer.\n\nPrices include GST. An order is confirmed once the payment has arrived."],
  ["news", "winter-arrivals", "Winter arrivals", "Coats, evening wear and linen are in. The belted camel coat comes in three sizes."],
  ["news", "new-watches", "Two new watches", "A quiet white one for every day, and a classic with a leather strap."],
  ["faq", "delivery-time", "How long does delivery take?", "Usually 3 to 6 working days. Your order page shows where the parcel is."],
  ["faq", "change-order", "Can I change or cancel an order?", "You can cancel it on its page until we have packed it. Your money goes back by itself."],
  ["faq", "payment", "How can I pay?", "By UPI, card or net banking. In this demonstration no real money is taken."],
  ["announcement", "free-shipping", "Free shipping from ₹15,000", ""],
];

export async function seed(s: Shop): Promise<void> {
  const { db } = s;
  await db.insert("company_details", {
    details: {
      name: "Cartora", legal_name: "Cartora Retail (example company)", about: "Cartora is an invented shop. It shows clothing, watches, jewellery and things for the home, chosen to last.\n\nEverything on this site is a demonstration: the products are not for sale, and no money is taken.",
      gstin: "", address: "12 Example Street, Bengaluru 560001", state: "Karnataka", email: "help@example.org", phone: "+91 00000 00000", hours: "Monday to Saturday, 10 am to 6 pm", grievance_officer: "Example Officer", grievance_contact: "grievance@example.org",
    },
  });
  await db.insert("settings", { settings: Settings.parse({}) });
  for (const [i, [kind, slug, title, body]] of PAGES.entries()) await db.insert("website_content", { kind, slug, title, body, position: i, published: true });

  // Nobody can sign in with this password. The demo has its own buttons for that.
  const password_hash = await hashPassword(randomUUID());
  const person = async (name: string, email: string, days: number, role_id = "customer", state = "Karnataka", city = "Bengaluru", pin = "560001") => {
    const id = await db.insert("users", { name, email, password_hash, role_id, created_at: new Date(Date.now() - days * 86_400_000) });
    const address = await db.insert("addresses", { user_id: id, recipient: name, phone: "+919000000000", line1: "12 Example Street", city, state, pin, is_default: true });
    return { user: { ...(await byContact(s, email)), permissions: [] } as unknown as User, address };
  };
  const owner = await person("Shop Owner", "owner@example.org", 220, "super_administrator");
  await person("Nikhil Shah", "stock@example.org", 200, "inventory_manager");
  await person("Farah Ali", "orders@example.org", 200, "order_manager");
  await person("Joel Dsouza", "support@example.org", 200, "support");
  const asha = await person("Asha Rao", "asha@example.org", 60);
  const imran = await person("Imran Khan", "imran@example.org", 50, "customer", "Maharashtra", "Pune", "411001");
  const leela = await person("Leela Nair", "leela@example.org", 45, "customer", "Kerala", "Kochi", "682001");

  const taxes = new Map((await db.all("SELECT id, percent FROM tax_rules")).map((t) => [Number(t.percent), t.id as number]));
  const categories = new Map<string, number>();
  const category = async (name: string, parent: number | null) => {
    const key = `${parent}/${name}`;
    if (!categories.has(key)) categories.set(key, await db.insert("categories", { name, parent_id: parent, position: categories.size }));
    return categories.get(key)!;
  };
  const first = new Map<string, number>(); // the first variant of each product that is in stock
  for (const p of EXAMPLES) {
    let place = await category(p.category[0], null);
    if (p.category[1]) place = await category(p.category[1], place);
    const id = await saveProduct(s, undefined, ProductInput.parse({
      name: p.name, category_id: place, description: p.text, specifications: Object.entries(p.specs).map(([name, value]) => ({ name, value })), hsn: p.hsn, tax_rule_id: taxes.get(p.gst), active: true, featured: p.featured ?? false,
      images: [{ photo: `${p.photo}.webp`, alt: p.name }],
      variants: p.variants.map(([attributes, stock, extra = 0]) => ({ sku: [p.photo, ...Object.values(attributes)].join("-").toUpperCase(), attributes, stock, price: (p.price + extra) * 100, list_price: p.was ? (p.was + extra) * 100 : null })),
    }));
    await db.run("UPDATE products SET created_at = now() - make_interval(days => $2) WHERE id = $1", id, p.days);
    first.set(p.photo, (await db.get<{ id: number }>("SELECT v.id FROM product_variants v JOIN inventory n ON n.variant_id = v.id WHERE v.product_id = $1 ORDER BY n.on_hand > 0 DESC, v.position LIMIT 1", id))!.id);
  }
  const day = 86_400_000;
  await db.insert("coupons", { code: "WELCOME10", percent: 10, max_discount: 300_000, starts_at: new Date(Date.now() - 90 * day), ends_at: new Date(Date.now() + 90 * day), per_customer: 5 });
  await db.insert("coupons", { code: "SPRING25", percent: 25, starts_at: new Date(Date.now() - 300 * day), ends_at: new Date(Date.now() - 200 * day) });

  const work = async () => {
    while (await workOnce(s, HANDLERS));
  };
  /** Orders, pays and moves an order along, then sets the clock back. */
  const order = async ({ user, address }: typeof asha, daysAgo: number, photos: string[], until: "pending" | "confirmed" | "shipped" | "delivered" | "cancelled") => {
    await addToCart(s, user.id, photos.map((p) => ({ variant_id: first.get(p)!, quantity: 1 })));
    const { total } = bill(await cartLines(s, user.id), undefined, await settings(s));
    const { id, number } = await placeOrder(s, user, { idempotency_key: randomUUID(), address_id: address, total });
    const gateway = await s.gateway.createOrder(total, number);
    await db.run("UPDATE orders SET gateway_order_id = $2 WHERE id = $1", id, gateway.id);
    if (until !== "pending") await s.demo!.simulator.pay(gateway.id, ["upi", "card", "netbanking"][id % 3]!, "success");
    await work();
    if (until === "cancelled") await cancelOrder(s, user, id, "Ordered the wrong size", false);
    if (until === "shipped" || until === "delivered") {
      const shipment = await db.insert("shipments", { order_id: id, direction: "out", provider: s.courier!.name, tracking_id: await s.courier!.book({} as never), status: until === "delivered" ? "delivered" : "in_transit" });
      for (const status of ["booked", "in_transit", ...(until === "delivered" ? ["out_for_delivery", "delivered"] : [])]) await db.insert("shipment_events", { shipment_id: shipment, status });
      await db.run("UPDATE orders SET status = $2, delivered_at = CASE WHEN $2 = 'delivered' THEN now() END WHERE id = $1", id, until);
      await db.insert("order_events", { order_id: id, event: "shipped" });
      if (until === "delivered") await db.insert("order_events", { order_id: id, event: "delivered" });
    }
    await work();
    if (until === "pending") return id;
    await db.run(`UPDATE orders SET placed_at = placed_at - make_interval(days => $2), paid_at = paid_at - make_interval(days => $2), delivered_at = delivered_at - make_interval(days => greatest(0, $2 - 4)) WHERE id = $1`, id, daysAgo);
    await db.run("UPDATE order_events SET at = at - make_interval(days => CASE WHEN event = 'delivered' THEN greatest(0, $2 - 4) WHEN event = 'shipped' THEN greatest(0, $2 - 1) ELSE $2 END) WHERE order_id = $1", id, daysAgo);
    await db.run("UPDATE payments SET created_at = created_at - make_interval(days => $2), captured_at = captured_at - make_interval(days => $2) WHERE order_id = $1", id, daysAgo);
    await db.run("UPDATE invoices SET issued_at = issued_at - make_interval(days => $2) WHERE order_id = $1", id, daysAgo);
    await db.run("UPDATE refunds SET created_at = created_at - make_interval(days => $2), processed_at = processed_at - make_interval(days => $2) WHERE order_id = $1", id, daysAgo);
    await db.run("UPDATE shipment_events SET at = at - make_interval(days => CASE status WHEN 'booked' THEN greatest(0, $2 - 1) WHEN 'in_transit' THEN greatest(0, $2 - 2) ELSE greatest(0, $2 - 4) END) WHERE shipment_id IN (SELECT id FROM shipments WHERE order_id = $1)", id, daysAgo);
    return id;
  };
  await order(imran, 28, ["handbag", "sunglasses"], "delivered");
  await order(leela, 25, ["sunglasses", "wallet"], "delivered");
  await order(asha, 22, ["bedding"], "delivered");
  await order(imran, 19, ["tshirt", "beauty"], "delivered");
  await order(leela, 16, ["strap-watch"], "delivered");
  await order(asha, 14, ["oxfords"], "cancelled");
  await order(leela, 12, ["pampas", "tshirt"], "delivered");
  await order(imran, 10, ["white-watch"], "delivered");
  await order(asha, 9, ["wallet", "tshirt"], "delivered");
  await order(leela, 6, ["dress"], "delivered");
  await order(asha, 3, ["strap-watch"], "shipped");
  await order(imran, 2, ["coat"], "confirmed");
  await order(leela, 1, ["pearls"], "confirmed");
  const back = await db.get<{ id: number; item: number }>("SELECT o.id, i.id AS item FROM orders o JOIN order_items i ON i.order_id = o.id WHERE i.name = 'Scarlet Evening Dress' AND o.status = 'delivered'");
  await db.insert("returns", { order_id: back!.id, reason: "The dress is a size too small.", items: [{ item: back!.item, quantity: 1 }] });
  await db.insert("order_events", { order_id: back!.id, event: "return requested", note: "The dress is a size too small." });

  const review = async (who: typeof asha, photo: string, stars: number, text: string, status = "published") =>
    db.insert("reviews", { product_id: (await db.get<{ product_id: number }>("SELECT product_id FROM product_variants WHERE id = $1", first.get(photo)!))!.product_id, user_id: who.user.id, stars, text, status });
  await review(imran, "handbag", 5, "Even better in person. The strap is a good length.");
  await review(imran, "sunglasses", 4, "Light and comfortable. The case is a bit bulky.");
  await review(leela, "sunglasses", 5, "Good value.");
  await review(leela, "wallet", 4, "Stiff for the first week, then lovely.");
  await review(asha, "bedding", 5, "Soft from the first wash.");
  await review(leela, "tshirt", 3, "Nice print, but it runs small.", "waiting");
  const ticket = await db.insert("support_tickets", { user_id: leela.user.id, name: "Leela Nair", contact: "leela@example.org", subject: "Can I get the pearl necklace gift-wrapped?" });
  await db.insert("ticket_messages", { ticket_id: ticket, user_id: leela.user.id, staff: false, text: "It is a present for my mother. Could you wrap it and leave out the price?" });
  await moveStock(s, { variant: first.get("tshirt")!, kind: "adjusted", on_hand: -1, user: owner.user, note: "Damaged in the store room" });
  await db.run("UPDATE notifications SET read_at = now()");
  s.demo!.messages.length = 0;
  await s.cache.clear("catalogue");
}
