import assert from "node:assert/strict";
import { test } from "node:test";
import { fromCsv, toCsv } from "../server/core/csv.ts";
import { Vault, checkPassword, checkTotp, hashPassword, totp } from "../server/core/crypto.ts";
import { bill } from "../server/modules/pricing.ts";
import { Settings, deliversTo } from "../server/modules/settings.ts";
import { splitTax, taxWithin } from "../server/modules/tax.ts";

const rules = Settings.parse({});
const line = (price: number, quantity = 1, tax_percent = 18) => ({ price, quantity, tax_percent });
const percent = (percent: number, max_discount: number | null = null) => ({ percent, amount: null, max_discount });

test("GST is taken out of the price, not added to it", () => {
  assert.equal(taxWithin(11_800, 18), 1800);
  const b = bill([line(118_000)], undefined, rules);
  assert.deepEqual([b.subtotal, b.shipping, b.total, b.tax], [118_000, 9_900, 127_900, 18_000 + 1510]);
});
test("shipping is free from the set amount, counted after the discount", () => {
  assert.equal(bill([line(1_500_000)], undefined, rules).shipping, 0);
  assert.equal(bill([line(1_499_999)], undefined, rules).shipping, 9_900);
  assert.equal(bill([line(1_500_000)], percent(10), rules).shipping, 9_900);
});
test("discounts keep to their own limit and to the shop's limit", () => {
  assert.equal(bill([line(100_000)], percent(20), rules).discount, 20_000);
  assert.equal(bill([line(100_000)], percent(20, 5_000), rules).discount, 5_000);
  assert.equal(bill([line(100_000)], { percent: null, amount: 90_000, max_discount: null }, rules).discount, 50_000);
});
test("whatever the amounts, the lines add up to the total", () => {
  for (let i = 0; i < 3000; i++) {
    const n = 1 + Math.floor(Math.random() * 6);
    const lines = Array.from({ length: n }, () => line(1000 + Math.floor(Math.random() * 1e6), 1 + Math.floor(Math.random() * 10), [0, 3, 5, 18, 40][i % 5]));
    const b = bill(lines, percent(1 + (i % 60)), rules);
    assert.equal(b.items.reduce((sum, x) => sum + x.discount, 0), b.discount);
    assert.equal(b.items.reduce((sum, x) => sum + x.total, 0) + b.shipping, b.total);
    assert.ok(b.items.every((x) => x.discount >= 0 && x.total > 0 && x.tax >= 0));
  }
});
test("tax is split within a state and whole between states", () => {
  assert.deepEqual(splitTax(101, "Karnataka", "Karnataka"), { igst: 0, cgst: 50, sgst: 51 });
  assert.deepEqual(splitTax(101, "Karnataka", "Kerala"), { igst: 101, cgst: 0, sgst: 0 });
});
test("delivery areas are PIN codes or their first digits", () => {
  assert.ok(deliversTo("560001", rules));
  const some = { ...rules, delivery_pins: ["56", "682001"] };
  assert.deepEqual(["560001", "682001", "682002"].map((p) => deliversTo(p, some)), [true, true, false]);
});
test("spreadsheets survive a round trip and can't carry formulas", () => {
  const rows = [{ a: 'He said "hi", twice', b: "two\nlines" }, { a: "=HYPERLINK(1)", b: "-5" }];
  const csv = toCsv(["a", "b"], rows);
  assert.match(csv, /'=HYPERLINK/);
  assert.deepEqual(fromCsv(csv), rows);
});
test("passwords, app codes and encrypted secrets", async () => {
  const hash = await hashPassword("a long password");
  assert.match(hash, /^argon2id\$/);
  assert.deepEqual([await checkPassword("a long password", hash), await checkPassword("A long password", hash)], [true, false]);
  // Example from RFC 6238
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  assert.equal(totp(secret, 1), "287082");
  assert.equal(checkTotp(secret, "287082", 0, 59_000), 1);
  assert.equal(checkTotp(secret, "287082", 1, 59_000), undefined, "a code works once");
  const vault = new Vault("key");
  assert.equal(vault.open(vault.lock("secret")), "secret");
  assert.throws(() => new Vault("other").open(vault.lock("secret")));
});
