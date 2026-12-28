import { addressFields, addressInput, addressText } from "./account.js";
import { bag, loadBag, totals, useCoupon } from "./bag.js";
import { $, api, el, field, form, go, me, money, notice, picture, popup, reload, select } from "./ui.js";

/** crypto.randomUUID() only exists on https pages and on this computer. */
export const newId = () => {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b, i) => (i === 6 ? (b & 15) | 64 : i === 8 ? (b & 63) | 128 : b).toString(16).padStart(2, "0")).join("");
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
};
/** The same number goes with every try, even after a reload, so a repeat after a lost connection can't order twice. */
function checkoutKey() {
  const key = sessionStorage.getItem("checkout") ?? newId();
  sessionStorage.setItem("checkout", key);
  return key;
}

export async function checkout() {
  await loadBag();
  if (!bag.items.length) return el("div", { className: "narrow" }, el("h1", {}, "Your bag is empty"), el("a", { className: "button", href: "/shop" }, "Browse the shop"));
  const addresses = await api("GET", "/users/addresses");
  let adding = !addresses.length;
  const summary = el("div");
  const draw = () => summary.replaceChildren(
    ...bag.items.map((i) => el("div", { className: "line" }, picture(i.photo), el("div", {}, i.name, el("p", { className: "muted" }, `${i.options ? `${i.options}. ` : ""}${i.quantity} × ${money(i.price)}`)))),
    bag.coupon ? el("p", {}, "Coupon ", el("b", {}, bag.coupon), " ", el("button", { className: "plain", onclick: () => void useCoupon(null).catch((e) => notice(e.message)) }, "Remove"))
      : form("Use coupon", (d) => useCoupon(d.code), field("Coupon", el("input", { name: "code", required: true, maxLength: 40, autocomplete: "off" }))),
    bag.coupon_problem ? el("p", { className: "error" }, bag.coupon_problem) : "", totals(bag));
  draw();
  const redraw = () => (summary.isConnected ? draw() : removeEventListener("bag", redraw));
  addEventListener("bag", redraw);

  const where = el("div");
  const drawAddress = () => where.replaceChildren(...(adding
    ? [...addressFields(me.user ? { recipient: me.user.name } : {}), addresses.length ? el("button", { className: "plain", type: "button", onclick: () => ((adding = false), drawAddress()) }, "Choose a saved address") : ""]
    : [...addresses.map((/** @type {any} */ a, /** @type {number} */ i) => el("label", { className: "choice" }, el("input", { type: "radio", name: "address", value: a.id, checked: i === 0 }), el("span", {}, el("b", {}, a.recipient), el("br"), addressText(a)))),
      el("button", { className: "plain", type: "button", onclick: () => ((adding = true), drawAddress()) }, "Use another address")]));
  drawAddress();
  return el("div", { className: "wide checkout" },
    el("div", {}, el("h1", {}, "Check out"), form("Order and pay", async (d) => {
      if (bag.unavailable.length) throw new Error("Remove the sold-out products from your bag first.");
      let address_id = Number(d.address);
      if (adding) {
        address_id = (await api("POST", "/users/addresses", addressInput(d))).id;
        addresses.push({ id: address_id, ...addressInput(d) });
        adding = false;
        drawAddress();
        where.querySelector(`input[value="${address_id}"]`).checked = true;
      }
      try {
        const { id } = await api("POST", "/orders", { idempotency_key: checkoutKey(), address_id, total: bag.total });
        sessionStorage.removeItem("checkout");
        await loadBag();
        go(`/orders/${id}?pay=1`, true);
      } catch (e) {
        if (/** @type {any} */ (e).status === 409 || /** @type {any} */ (e).code === "coupon") {
          sessionStorage.removeItem("checkout"); // refused, so the next try is a new order
          await loadBag(); // shows the new price or stock next to the message
        }
        throw e;
      }
    }, el("fieldset", { className: "addresses" }, el("legend", {}, "Where should it go?"), where), el("p", { className: "muted" }, "We keep the products for you while you pay."))),
    el("aside", {}, el("h2", {}, "Your order"), summary));
}

/** @param {any} start What the shop said when the payment was started. @returns {Promise<any>} */
const simulated = (start) => new Promise((done) => {
  let finished = false;
  const dialog = popup("Test payment", (close) => [
    el("p", { className: "note" }, "This stands in for Razorpay's payment page. No real money and no card details are involved."), el("p", {}, `Order ${start.number}: `, el("b", {}, money(start.amount))),
    form("Continue", async (d) => {
      const answer = await api("POST", "/demo/pay", { gateway_order_id: start.gateway_order_id, method: d.method, outcome: d.outcome });
      finished = true;
      close();
      done(answer);
    }, field("Pay with", select("method", [["upi", "UPI"], ["card", "Card"], ["netbanking", "Net banking"]])), field("What should happen", select("outcome", [["success", "The payment works"], ["failure", "The bank declines it"], ["pending", "The bank takes a few seconds"]]))),
  ]);
  dialog.addEventListener("close", () => finished || done(null));
});
/** @param {any} start @returns {Promise<any>} */
async function razorpay(start) {
  const w = /** @type {any} */ (window);
  if (!w.Razorpay) {
    await new Promise((done, fail) => document.head.append(el("script", { src: "https://checkout.razorpay.com/v1/checkout.js", onload: done, onerror: () => fail(new Error("The payment page could not be loaded. Check your connection.")) })));
  }
  return new Promise((done) => {
    new w.Razorpay({
      key: start.key_id, order_id: start.gateway_order_id, amount: start.amount, currency: start.currency, name: "Cartora", description: `Order ${start.number}`, theme: { color: "#a85528" },
      prefill: { name: start.customer.name, email: start.customer.email ?? "", contact: start.customer.contact }, modal: { ondismiss: () => done(null) },
      handler: (/** @type {any} */ r) => done({ gateway_order_id: r.razorpay_order_id, gateway_payment_id: r.razorpay_payment_id, signature: r.razorpay_signature }),
    }).open();
  });
}

/** Opens the payment page for an order, then waits until the shop knows the result. @param {number} id */
export async function pay(id) {
  const start = await api("POST", "/payments/create", { order_id: id });
  const answer = await (start.simulated ? simulated : razorpay)(start);
  if (!answer) return; // closed without paying
  if (answer.error) {
    notice(answer.error);
    return reload();
  }
  let { status } = await api("POST", "/payments/verify", { gateway_order_id: answer.gateway_order_id, gateway_payment_id: answer.gateway_payment_id, signature: answer.signature });
  if (status === "pending_payment") notice("The bank has not confirmed yet. This can take a moment.");
  for (let i = 0; i < 15 && status === "pending_payment" && location.pathname === `/orders/${id}`; i++) {
    await new Promise((done) => setTimeout(done, 1500));
    ({ status } = await api("GET", `/orders/${id}`));
  }
  if (status === "confirmed") notice("Thank you. Your payment has arrived.");
  if (location.pathname === `/orders/${id}`) $("page") && reload();
}
