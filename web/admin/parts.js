import { el, form, field, go, input, pages, popup, reload } from "../ui.js";

/** A table of rows. @template T @param {string} caption @param {T[]} rows @param {[heading: string, cell: (row: T) => any, className?: string][]} columns */
export const table = (caption, rows, columns) => rows.length
  ? el("div", { className: "scroll" }, el("table", {}, el("caption", { className: "hidden-text" }, caption), el("thead", {}, el("tr", {}, columns.map(([h, , c]) => el("th", { scope: "col", className: c ?? "" }, h)))),
    el("tbody", {}, rows.map((row) => el("tr", {}, columns.map(([, cell, c]) => el("td", { className: c ?? "" }, cell(row) ?? "")))))))
  : el("p", {}, "Nothing here.");

/** A list whose filters and page are kept in the address. @param {URLSearchParams} query @param {string} path @param {any} list */
export const more = (query, path, list) => pages(list, (n) => { const q = new URLSearchParams(query); q.set("page", String(n)); return `${path}?${q}`; });
/** @param {URLSearchParams} query @param {string} path @param {string} key @param {string} value */
export function set(query, path, key, value) {
  const q = new URLSearchParams(query);
  if (value) q.set(key, value);
  else q.delete(key);
  q.delete("page");
  go(`${path}${q.size ? `?${q}` : ""}`);
}
/** @param {URLSearchParams} query @param {string} path @param {string} label */
export const finder = (query, path, label) => el("form", { className: "finder", role: "search", onsubmit: (/** @type {any} */ e) => (e.preventDefault(), set(query, path, "q", e.target.elements.q.value.trim())) }, el("input", { type: "search", name: "q", "aria-label": label, placeholder: label, value: query.get("q") ?? "" }));

/** A window with a form. @param {string} title @param {any[]} fields @param {(data: Record<string, any>) => Promise<any>} save */
export const editor = (title, fields, save, label = "Save") => popup(title, (close) => form(label, async (d) => {
  await save(d);
  close();
  reload();
}, fields));

/** Amounts are typed in rupees and sent in paise. @param {string} label @param {string} name @param {number | null | undefined} value */
export const amount = (label, name, value, required = true) => field(`${label} (₹)`, input(name, { type: "number", min: 0, step: "0.01", required, value: value === null || value === undefined ? "" : value / 100 }));
/** @param {string} value @returns {any} */
export const paise = (value) => (value === "" ? null : Math.round(Number(value) * 100));
/** @param {string} label @param {string} name @param {number | null | undefined} value @param {Record<string, any>} [props] */
export const whole = (label, name, value, props = {}) => field(label, input(name, { type: "number", min: 0, step: 1, value: value ?? "", ...props }));
/** @param {string} label @param {string} name @param {string} [value] @param {Record<string, any>} [props] */
export const line = (label, name, value = "", props = {}) => field(label, input(name, { value, maxLength: 200, ...props }));
/** @param {string} label @param {string} name @param {string} [value] @param {Record<string, any>} [props] @param {string} [hint] */
export const lines = (label, name, value = "", props = {}, hint = undefined) => field(label, el("textarea", { name, required: true, value, ...props }), hint);
/** Saves a file that the shop makes. @param {string} href @param {string} label */
export const download = (href, label) => el("a", { className: "button quiet", href: `/api/v1${href}`, download: "" }, label);
