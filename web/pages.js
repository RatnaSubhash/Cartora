import { api, date, el, field, form, input, me, notice, page, prose } from "./ui.js";

/** @param {string} kind @param {string} slug */
export async function article(kind, slug) {
  const a = await api("GET", `/content/${kind}/${slug}`);
  return el("article", { className: "narrow text" }, el("h1", {}, a.title), kind === "news" ? el("p", { className: "muted" }, date(a.updated_at)) : null, prose(a.body));
}
export async function news() {
  const list = await api("GET", "/content/news");
  return page("News", list.length ? el("div", { className: "news" }, list.map((/** @type {any} */ n) => el("article", {}, el("h2", {}, el("a", { href: `/news/${n.slug}` }, n.title)), el("p", { className: "muted" }, date(n.updated_at)), prose(n.body.split(/\n\s*\n/)[0])))) : el("p", {}, "No news yet."));
}
export async function faq() {
  const list = await api("GET", "/content/faq");
  return el("div", { className: "narrow text" }, el("h1", {}, "Questions and answers"), list.map((/** @type {any} */ q) => el("details", { className: "question" }, el("summary", {}, q.title), prose(q.body))), el("p", {}, "Something else? ", el("a", { href: "/contact" }, "Ask us"), "."));
}
export async function about() {
  const c = await api("GET", "/company");
  return el("div", { className: "narrow text" }, el("h1", {}, `About ${c.name}`), prose(c.about), companyCard(c));
}
/** @param {any} c */
const companyCard = (c) => el("dl", { className: "facts" }, [["Company", c.legal_name], ["GSTIN", c.gstin], ["Address", `${c.address}, ${c.state}`], ["Email", c.email], ["Phone", c.phone], ["Hours", c.hours], ["Grievance officer", [c.grievance_officer, c.grievance_contact].filter(Boolean).join(", ")]]
  .filter(([, v]) => v).map(([k, v]) => el("div", {}, el("dt", {}, k), el("dd", {}, v))));

/** @param {URLSearchParams} query */
export async function contact(query) {
  const c = await api("GET", "/company");
  const box = el("div");
  const order = Number(query.get("order")) || null;
  box.append(form("Send", async (d) => {
    const { id } = await api("POST", "/support/tickets", { subject: d.subject, text: d.text, order_id: order, ...(me.user ? {} : { name: d.name, contact: d.contact }) });
    box.replaceChildren(el("p", { className: "note" }, el("b", {}, "Thank you. "), me.user ? ["We answer in ", el("a", { href: `/support/${id}` }, "your questions"), " and by message."] : "We will answer to the address you left."));
    notice("Your question was sent.");
  }, me.user ? null : [field("Name", input("name", { autocomplete: "name", maxLength: 80 })), field("Email or mobile number", input("contact", { autocomplete: "email" }))],
  field("Subject", input("subject", { maxLength: 150, value: order ? `About order ${query.get("number") ?? ""}`.trim() : "" })), field("Your question", el("textarea", { name: "text", required: true, maxLength: 5000 }))));
  return el("div", { className: "wide checkout" }, el("div", {}, el("h1", {}, "Contact us"), box), el("aside", {}, el("h2", {}, c.name), companyCard(c)));
}

/** The API's documentation, drawn from the description that the server makes of itself. */
export async function apiDocs() {
  const doc = await api("GET", "/openapi.json");
  /** @type {Map<string, any[]>} */
  const groups = new Map();
  for (const [path, methods] of Object.entries(doc.paths)) for (const [method, op] of Object.entries(/** @type {Record<string, any>} */ (methods))) groups.set(op.tags[0], [...(groups.get(op.tags[0]) ?? []), { path, method, op }]);
  return page("API", el("p", {}, doc.info.description, " The full description is in the ", el("a", { href: "/api/v1/openapi.json", target: "_blank" }, "OpenAPI format"), "."),
    [...groups].map(([name, list]) => el("section", {}, el("h2", {}, name), list.map(({ path, method, op }) => {
      const body = op.requestBody?.content?.["application/json"]?.schema;
      return el("details", { className: "endpoint" }, el("summary", {}, el("b", {}, method.toUpperCase()), " ", el("code", {}, `/api/v1${path}`), " ", el("span", { className: "muted" }, op.summary)),
        el("p", {}, op.description), op.parameters.length ? el("p", {}, "Parameters: ", op.parameters.map((/** @type {any} */ p) => p.name).join(", ")) : null, body && Object.keys(body).length ? el("pre", {}, JSON.stringify(body, null, 2)) : null);
    }))));
}
