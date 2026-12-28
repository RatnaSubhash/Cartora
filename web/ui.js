// Small helpers shared by all pages.

/**
 * Builds an element. Text is always added as text and never as HTML, so nothing a person typed can run.
 * @param {string} tag @param {Record<string, any>} [props] @param {...any} children @returns {any}
 */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key.includes("-") || key === "role" || key === "for") node.setAttribute(key, value);
    else /** @type {any} */ (node)[key] = value;
  }
  node.append(.../** @type {any[]} */ (children).flat(9).filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

/** @param {string} id @returns {any} */
export const $ = (id) => document.getElementById(id);
/** @param {number} paise */
export const money = (paise) => `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: paise % 100 ? 2 : 0 })}`;
/** @param {string} time */
export const date = (time) => new Date(time).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
/** @param {string} time */
export const moment = (time) => new Date(time).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
/** @param {number} n @param {string} one @param {string} [more] */
export const plural = (n, one, more = `${one}s`) => `${n.toLocaleString("en-IN")} ${n === 1 ? one : more}`;
/** @param {string} text */
export const capital = (text) => (text[0] ?? "").toUpperCase() + text.slice(1);

/** @typedef {{ id: number, name: string, email: string | null, phone: string | null, role: string, role_name: string, staff: boolean, permissions: string[], totp_enabled: boolean, two_step: boolean }} User */
/** @type {{ user: User | null, demo: boolean, staff_two_step: boolean, unread: number }} */
export const me = { user: null, demo: false, staff_two_step: false, unread: 0 };
/** @param {string} permission */
export const may = (permission) => Boolean(me.user?.permissions.includes(permission));

/** @param {string} method @param {string} path @param {any} [body] @returns {Promise<any>} */
export async function api(method, path, body) {
  const file = body instanceof Blob;
  let response;
  try {
    response = await fetch(`/api/v1${path}`, {
      method,
      headers: { "X-Requested-With": "cartora", ...(file ? { "Content-Type": body.type || "text/csv" } : body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: file ? body : JSON.stringify(body) } : {}),
    });
  } catch {
    throw Object.assign(new Error("The shop can't be reached. Check your connection and try again."), { status: 0, code: "offline" });
  }
  const type = response.headers.get("Content-Type") ?? "";
  const data = type.includes("json") ? await response.json() : undefined;
  if (!response.ok) throw Object.assign(new Error(data?.error?.message ?? `The shop answered with ${response.status}.`), { status: response.status, code: data?.error?.code, field: data?.error?.field });
  return data;
}

/** @param {string} path */
export function go(path, replace = false) {
  history[replace ? "replaceState" : "pushState"](null, "", path);
  dispatchEvent(new PopStateEvent("popstate"));
}
export const reload = () => dispatchEvent(new PopStateEvent("popstate"));

/** @type {ReturnType<typeof setTimeout> | undefined} */
let timer;
/** @param {string} text */
export function notice(text) {
  $("notice").textContent = text;
  $("notice").classList.add("shown");
  clearTimeout(timer);
  timer = setTimeout(() => $("notice").classList.remove("shown"), 4000);
}

/** @param {string} name @param {Record<string, any>} [props] */
export const input = (name, props = {}) => el("input", { name, required: true, ...props });
/** @param {string} label @param {any} control @param {string} [hint] */
export function field(label, control, hint) {
  if (!hint) return el("label", { className: "field" }, el("span", {}, label), control);
  const id = `hint-${Math.random().toString(36).slice(2)}`;
  control.setAttribute("aria-describedby", id);
  return el("div", { className: "field" }, el("label", {}, el("span", {}, label), control), el("small", { id }, hint));
}
/** @param {string} name @param {[string | number, string][]} options @param {any} [value] @param {Record<string, any>} [props] */
export const select = (name, options, value = "", props = {}) => el("select", { name, ...props }, options.map(([v, label]) => el("option", { value: v, selected: String(v) === String(value ?? "") }, label)));
/** @param {string} name @param {string} label @param {boolean} [checked] */
export const checkbox = (name, label, checked = false) => el("label", { className: "check" }, el("input", { type: "checkbox", name, checked }), ` ${label}`);

/**
 * A form that shows what went wrong next to its button, and can't be sent twice at once.
 * @param {string} label @param {(data: Record<string, any>) => Promise<any>} send @param {...any} children
 */
export function form(label, send, ...children) {
  const error = el("p", { className: "error", role: "alert", hidden: true });
  const button = el("button", {}, label);
  const node = el("form", {
    /** @param {SubmitEvent} event */
    async onsubmit(event) {
      event.preventDefault();
      button.disabled = true;
      error.hidden = true;
      for (const x of node.querySelectorAll("[aria-invalid]")) x.removeAttribute("aria-invalid");
      try {
        await send(Object.fromEntries(new FormData(node)));
      } catch (e) {
        const { message, field } = /** @type {Error & { field?: string }} */ (e);
        error.textContent = message;
        error.hidden = false;
        const wrong = field && node.elements.namedItem(field);
        if (wrong instanceof HTMLElement) {
          wrong.setAttribute("aria-invalid", "true");
          wrong.focus();
        }
      } finally {
        button.disabled = false;
      }
    },
  }, children, error, button);
  return node;
}

/** Runs an action from a button and shows a problem as a notice. @param {() => Promise<any>} work */
export const attempt = (work) => async (/** @type {Event | undefined} */ event = undefined) => {
  const button = /** @type {HTMLButtonElement | undefined} */ (event?.currentTarget);
  if (button) button.disabled = true;
  try {
    await work();
  } catch (e) {
    notice(/** @type {Error} */ (e).message);
  } finally {
    if (button) button.disabled = false;
  }
};

/** Opens a window over the page. It is removed when it closes. @param {string} title @param {(close: () => void) => any} fill */
export function popup(title, fill, className = "") {
  const id = `title-${Math.random().toString(36).slice(2)}`;
  const dialog = el("dialog", { className: `editor ${className}`, "aria-labelledby": id, onclose: () => dialog.remove() });
  const close = () => dialog.close();
  dialog.append(el("div", { className: "bag-head" }, el("h2", { id }, title), el("button", { className: "plain", type: "button", "aria-label": "Close", onclick: close }, "✕")), ...[fill(close)].flat(9).filter(Boolean));
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

/** @param {number | null} stars @param {number} [count] */
export function stars(stars, count) {
  if (!stars) return null;
  const node = el("span", { className: "stars", role: "img", "aria-label": `${stars} out of 5` });
  node.style.setProperty("--part", `${stars * 20}%`);
  return el("span", { className: "rating" }, node, count === undefined ? null : ` ${stars} (${count})`);
}

/** Links to the other pages of a list. @param {{ total: number, page: number, per_page: number }} list @param {(page: number) => string} address */
export function pages({ total, page, per_page }, address) {
  const last = Math.max(1, Math.ceil(total / per_page));
  if (last === 1) return null;
  return el("nav", { className: "pages", "aria-label": "Pages" },
    page > 1 ? el("a", { href: address(page - 1) }, "← Previous") : el("span"), el("span", {}, `Page ${page} of ${last}`), page < last ? el("a", { href: address(page + 1) }, "Next →") : el("span"));
}

/** Text written by staff: blank lines make paragraphs, ## makes a heading, lines starting with - make a list. @param {string} text */
export const prose = (text) => text.split(/\n\s*\n/).map((part) => {
  const lines = part.trim().split("\n");
  if (part.startsWith("## ")) return el("h2", {}, part.slice(3));
  if (lines.every((l) => l.startsWith("- "))) return el("ul", {}, lines.map((l) => el("li", {}, l.slice(2))));
  return el("p", {}, lines.flatMap((l, i) => (i ? [el("br"), l] : [l])));
});

/** @param {string} title @param {...any} children */
export const page = (title, ...children) => el("div", { className: "wide" }, el("h1", {}, title), children);
/** @param {string | null} photo */
export const picture = (photo, alt = "") => el("img", { src: photo ? `/photos/${photo}` : "/icon.svg", alt, loading: "lazy" });
